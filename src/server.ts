import { SlackAccessDenied, SlackScopeEvidenceError } from './access-policy.js';
/**
 * SlackMcplServer — main MCPL server orchestrator.
 *
 * Handles the JSON-RPC main loop: initialize handshake, method dispatch,
 * and forwarding Slack events to the connected host.
 *
 * Follows the pattern of discord-mcpl's DiscordMcplServer (which in turn
 * follows zero-k/game-manager/src/mcpl_server.rs); Slack domain logic
 * salvaged from zulip-mcp PR #8.
 */

import { listingTruncationNote, type PageTruncation } from './pagination.js';
import { isPolicyFileRef, policyFileNote, type PolicyFileRef } from './file-access.js';
import {
  McplConnection,
  textContent,
  method,
} from '@animalabs/mcpl-core';

import type {
  JsonRpcRequest,
  JsonRpcNotification,
  McplCapabilities,
  McplInitializeParams,
  McplInitializeResult,
  InitializeCapabilities,
  FeatureSetsUpdateParams,
  PushEventParams,
  ChannelsRegisterParams,
  ChannelsOpenParams,
  ChannelsOpenResult,
  ChannelsCloseParams,
  ChannelsCloseResult,
  ChannelsPublishParams,
  ChannelsPublishResult,
  ChannelsIncomingParams,
  ChannelsListResult,
  StateRollbackParams,
  StateRollbackResult,
  ChannelDescriptor,
  ContentBlock,
} from '@animalabs/mcpl-core';

import {
  ACK_TTL_MS,
  GaveUp,
  LONE_SURROGATE,
  SLACK_CLIENT_OPTIONS,
  STATUS_REFRESH_MS,
  assertRequestFits,
  fileLeftByUpload,
  failedAccessAdmission,
  leftOutNote,
  outsideCallTime,
  postLeftBy,
  refusedForGood,
  policyFailureSummary,
  slackRefusal,
  withCallTime,
  type SlackAdapter,
  type SlackMessageData,
  type SlackListing,
  type SlackWait,
} from './slack-adapter.js';
import { buildToolDefinitions, policySubscriptionTool, policyListingTool, validateDisabledTools } from './tools.js';
import { withToolClasses } from './tool-classes.js';
import { buildFeatureSets, buildServerCapabilities, featureSetForTool, MESSAGING_FEATURE_SET, HISTORY_FEATURE_SET, TYPING_FEATURE_SET, SUBSCRIPTIONS_FEATURE_SET } from './feature-sets.js';
import { ChannelManager, mcplChannelId, parseMcplChannelId, toDescriptor } from './channels.js';
import { StateTracker, type SentMessage, type UploadedFile } from './state.js';
import { CapabilityGrant } from './grant.js';
import { McplRpcError, capabilityDenied } from './errors.js';
import { toolHint } from './tool-guidance.js';
import { explainSlackError, isTransientSlackFailure } from './slack-errors.js';
import { channelShown, mimeShown, nameShown, quotedLabel, senderText, toolResultJson, urlShown } from './framing.js';
import { CHANNEL_IDS, NOTHING_RETURNED, PARENT_IDS, authorIdSource, readerIdSources, refuseUnknownArguments } from './history-read.js';
import {
  fetchAttachmentBytes,
  parseSlackAttachmentUrl,
  attachmentName,
  ATTACHMENT_URL_SOURCE,
  toFetchResult,
  type AttachmentRef,
} from './content.js';
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { createRequire } from 'node:module';
import { clock } from './clock.js';

// tsx runs from src/; the built executable runs from dist/src/. Read the
// release metadata from the package root in either layout, independent of cwd.
const require = createRequire(import.meta.url);
const { version: serverVersion } = require(
  existsSync(new URL('../package.json', import.meta.url)) ? '../package.json' : '../../package.json',
) as { version: string };

/** Registration gives up on a request to Slack, a page of the conversation
 *  list or the name of a DM's user, once this many tries of it in a row have
 *  been rate-limited or failed, with a wait before each try after the first,
 *  so a limit something else keeps using, or a failure that doesn't pass,
 *  holds each request for nine waits at most: each as long as Slack asks
 *  after a rate limit, or 30 s after a failure. */
const REGISTRATION_TRIES = 10;

/** The most bytes upload_file takes inline: the file's bytes, after base64 is
 *  decoded or text is encoded as UTF-8. */
const MAX_UPLOAD_BYTES = 5 * 1024 * 1024;
/** The length of the cap's canonical base64: four characters for every three
 *  bytes, padded, so canonical base64 any longer holds more than the cap. */
const MAX_UPLOAD_BASE64 = Math.ceil(MAX_UPLOAD_BYTES / 3) * 4;
/** files.delete's answers for a file that's already gone, or that this bot
 *  can't see any more: Slack's own words are "already been deleted" and "does
 *  not exist, or is not visible to the calling user". */
const FILE_GONE = ['file_deleted', 'file_not_found'];

// Diagnostic file logger — bypasses the host's stderr capture. Set
// SLACK_MCPL_DEBUG_LOG in the spawn env to a writable absolute path to
// enable; leave unset for no-op.
const _DEBUG_LOG_PATH = process.env.SLACK_MCPL_DEBUG_LOG;
function dbg(tag: string, info: Record<string, unknown> = {}): void {
  if (!_DEBUG_LOG_PATH) return;
  try {
    appendFileSync(
      _DEBUG_LOG_PATH,
      `${new Date().toISOString()} ${tag} ${JSON.stringify(info)}\n`,
    );
  } catch {
    // Logging is best-effort; never break the server because of it.
  }
}

/** Where the value of each argument a tool requires comes from, for a call that didn't give it. */
const ARGUMENT_SOURCES = {
  channelId: `${CHANNEL_IDS}.`,
  messageId:
    "Take it from the message: its id= (reply_message takes its thread= when it shows one, or its rootTs in " +
    "fetch_history and fetch_thread results), or from fetch_history's ids.",
  threadTs: `${PARENT_IDS}.`,
  userId: "find_user returns each person's userId.",
  emoji: 'Pass an emoji name, such as thumbsup.',
  url: ATTACHMENT_URL_SOURCE,
  fileId: 'Take the Slack file ID from an attachment reference.',
  query: "Pass part of a person's name.",
  content: "Pass the message's text.",
  filename: 'Pass the name the file is shown with in Slack, with its extension, such as positions.csv.',
} satisfies Record<string, string>;

/** The bracketed header in front of an incoming message, e.g.
 *  `[#support (acme) channelId=C1 thread=1718000000.000100 id=1718000000.000200] `.
 *  channelId is given every time, under the tools' argument name, so each
 *  message carries both halves of the address a reply to it takes: a DM is
 *  otherwise named only "DM", and the header that named a conversation may
 *  be many messages back, or folded away. */
export function locationHeader(loc: {
  conversation?: string;
  teamName?: string;
  channelId?: string;
  threadTs?: string;
  messageId: string;
}): string {
  const parts: string[] = [];
  if (loc.conversation) parts.push(loc.conversation);
  if (loc.teamName) parts.push(`(${nameShown(loc.teamName)})`);
  if (loc.channelId) parts.push(`channelId=${loc.channelId}`);
  if (loc.threadTs) parts.push(`thread=${loc.threadTs}`);
  parts.push(`id=${loc.messageId}`);
  return `[${parts.join(' ')}] `;
}

/** One backscroll line, e.g. `[2024-06-10T05:33:20.000Z thread=1718000000.000100 id=1718000000.000150] Ann: hi`.
 *  A thread reply names its parent, so the agent can reply into that thread. */
export function backscrollLine(m: {
  id: string;
  threadTs?: string;
  timestamp: Date;
  authorName: string;
  content: string;
  attachments: Array<PolicyFileRef | { name: string; channelId?: never }>;
  /** Explicit policy rendering; unrelated legacy metadata never selects it. */
  policyAttachments?: boolean;
  /** False when fetch_attachment is disabled; policy references then omit it. */
  attachmentToolEnabled?: boolean;
}): string {
  const att = m.attachments.length > 0 ? ` [attachments: ${m.attachments.map((a) => m.policyAttachments && isPolicyFileRef(a) ? policyFileNote(a, m.attachmentToolEnabled ?? true) : nameShown(a.name)).join(', ')}]` : '';
  const thread = m.threadTs ? ` thread=${m.threadTs}` : '';
  return `[${m.timestamp.toISOString()}${thread} id=${m.id}] ${nameShown(m.authorName)}${att}: ${senderText(m.content)}`;
}

/** Context fetched for addressed delivery before any accepted delivery in this conversation. */
export function backscrollBlock(
  messages: Parameters<typeof backscrollLine>[0][],
  where: { channelName?: string; isDM: boolean; isGroupDM?: boolean; truncated?: boolean; policyAttachments?: boolean; attachmentToolEnabled?: boolean; historyToolDisabled?: boolean },
  historyGranted: boolean = false,
): string {
  const attrs: string[] = [];
  if (where.channelName && !where.isDM) {
    const label = Array.from(where.channelName).slice(0, 100).join('');
    attrs.push(`channel=${quotedLabel(where.isGroupDM ? label : `#${label}`)}`);
  }
  if (where.isDM) attrs.push('dm="true"');
  if (where.isGroupDM) attrs.push('group_dm="true"');
  // Keep a contiguous newest window. An oversized body gets an in-position
  // placeholder rather than a silent gap; if even that cannot fit, summarize
  // the older prefix. Both forms count against the same hard byte budget.
  const maxBytes = 32_768;
  const historyAvailable = historyGranted === true && !where.historyToolDisabled;
  const unavailable = where.historyToolDisabled ? '; history unavailable through this server'
    : '; history unavailable: host has not selected feature set slack.history';
  const lines: string[] = [];
  const summary = (count: number, before?: string) =>
    `[${count} older backscroll ${count === 1 ? 'message' : 'messages'} not shown${historyAvailable ? '; try fetch_history' + (before ? ' latest=' + before : '; follow nextCursor until the omitted window is reached') : unavailable}]`;
  const opening = (count: number) => `<backscroll ${[...attrs, `count="${count}"`, ...(where.truncated ? ['truncated="true"'] : [])].join(' ')}>`;
  const ending = [
    ...(where.truncated ? ['Backscroll is incomplete; older messages may be missing.' +
      (historyAvailable ? ' Use fetch_history to inspect earlier history.' : '')] : []),
    '</backscroll>',
  ];
  const rendered = messages.map(m => where.policyAttachments ? backscrollLine({ ...m, policyAttachments: true, attachmentToolEnabled: where.attachmentToolEnabled }) : backscrollLine(m));
  const complete = [opening(messages.length), ...rendered, ...ending].join('\n');
  if (Buffer.byteLength(complete) <= maxBytes) return complete;
  let bytes = 0;
  let oldest = messages.length;
  for (let i = messages.length - 1; i >= 0; i--) {
    const message = messages[i];
    const line = rendered[i];
    const size = Buffer.byteLength(line);
    const reserved = Buffer.byteLength([opening(lines.length + 1), ...ending].join('\n')) +
      (i ? Buffer.byteLength(summary(i, message.id)) + 1 : 0);
    let shown = line;
    if (bytes + size + 1 + reserved > maxBytes) {
      shown = `[backscroll notice: message omitted (${size} bytes); timestamp=${message.timestamp.toISOString()}${message.threadTs ? ' thread=' + message.threadTs : ''} id=${message.id}; author=${quotedLabel(message.authorName)}${historyAvailable ? '; try fetch_history; follow nextCursor until this id is reached' : unavailable}]`;
    }
    const shownBytes = Buffer.byteLength(shown) + 1;
    if (bytes + shownBytes + reserved > maxBytes) break;
    lines.push(shown);
    bytes += shownBytes;
    oldest = i;
  }
  return [opening(lines.length),
    ...(oldest ? [summary(oldest, messages[oldest]?.id)] : []),
    ...lines.reverse(), ...ending].join('\n');
}

let backscrollLimit: number | undefined;

function readBackscrollLimit(): number {
  const raw = process.env.SLACK_BACKSCROLL_LIMIT?.trim();
  if (raw === undefined) return 50;
  if (/^\+?[0-9]+$/.test(raw)) {
    const n = Number(raw);
    if (Number.isInteger(n) && n > 0 && n <= 1000) return n;
  }
  console.error('[slack-mcpl] Invalid SLACK_BACKSCROLL_LIMIT: expected a decimal integer from 1 to 1000; using 50');
  return 50;
}

/** Policy diagnostics include the root needed to recover a thread reply. */
function deliveryLocation(msg: SlackMessageData, includeThread: boolean): string {
  const root = includeThread && msg.threadTs !== msg.id ? msg.threadTs : undefined;
  return `${msg.id} in ${msg.channelId}${root ? ` (thread ${root})` : ''}`;
}

/** Content-free policy summary of a host request's failure: the host, not
 *  Slack, refused or failed it. */
export function hostFailureSummary(err: unknown): string {
  const code = (err as { code?: unknown } | null)?.code;
  // The host's own message may echo delivered content, so only its code is kept.
  return `host request failed${typeof code === 'number' ? ` (code ${code})` : ''}; the host's reason is withheld from policy logs, ` +
    'and Slack will not replay the message: check the host\'s logs, then recover it with fetch_history or fetch_thread';
}

/** The note a foreground policy listing carries when it stopped before
 *  checking every candidate: the conversations it found are admitted and usable. */
export function admissionIncompleteNote(stop: SlackListing['admissionStop'], refresh = false): string {
  if (stop?.reason === 'call_deadline') {
    const deadline = "Incomplete: this call's 25-second deadline left no room to continue listing (candidate checks share " +
      'inbound admission pacing, at least 1.2 seconds apart); ';
    if (refresh) return deadline + 'more conversations may exist. A new refresh skips already registered IDs but does not resume this scan.';
    // No continuation: a scan larger than one call never reaches its tail.
    return deadline + 'conversations found so far are usable but more may exist. ' +
      'A new call starts over and stops near the same place, so conversations past it may never be listed or registered ' +
      'by calling again; if one you need is missing, ask whoever runs this host for its ID.';
  }
  const after = stop?.retryAfterSeconds !== undefined ? ` after ${Math.ceil(stop.retryAfterSeconds)} seconds` : ' later';
  return `Incomplete: the conversation scan was rate-limited; conversations found so far are usable but more may exist. Retry${after}; a new call starts over.`;
}

export class SlackMcplServer {
  private conn: McplConnection | null = null;
  private mcplEnabled = false;
  private grant: CapabilityGrant;
  private channelManager = new ChannelManager();
  /** A new registration supersedes work started under an earlier grant. */
  private registrationGeneration = 0;
  /** The generation of the newest registration, from its start until it
   *  ends; a registration it superseded may still be finishing after that. A
   *  refresh_channels answers at once while it's set. */
  private registering: number | undefined;
  private registrationIncomplete?: PageTruncation;
  private stateTracker = new StateTracker();
  /** Serial delivery within a conversation; different conversations stay independent. */
  private forwarding = new Map<string, Promise<void>>();
  /** Pending backscroll lookups for the connection being served. */
  private backscrollAborts = new Set<AbortController>();

  /** Conversations the agent has opted into for ambient (non-mention,
   *  non-DM) message delivery. Admitted mentions and DMs bypass subscriptions
   *  regardless — this only gates passive awareness of channel chatter.
   *  Persisted to `SLACK_SUBSCRIPTIONS_FILE` (a JSON array of conversation
   *  IDs) so the list survives restarts. */
  private subscribedChannels = new Set<string>();
  private subscriptionsLoaded = false;

  /** Per-conversation ts of the newest message this peer has taken. Its
   *  presence suppresses initial backscroll, including after ambient delivery.
   *  A new peer starts without these accepted-delivery watermarks. */
  private forwardedWatermark = new Map<string, string>();

  /** Conversations the agent has unsubscribed from with unsubscribe_channel
   *  in this process. A mention never auto-subscribes one of these again,
   *  whichever peer it reaches. */
  private unsubscribedByAgent = new Set<string>();

  /** Thread routing for host publishes: the thread_ts of the most recent
   *  incoming message this peer took per conversation. channels/publish carries no thread
   *  information, so "reply where the conversation is" is reconstructed
   *  here — a publish goes into the last incoming message's thread, or
   *  top-level when the conversation isn't threaded. */
  private lastIncomingThreadTs = new Map<string, string | undefined>();
  /** Latest accepted addressed thread, retained across typing stops until answered or aged out. */
  private lastIncomingRoot = new Map<string, { ts: string; at: number; lastStart?: number }>();

  /** The conversation this peer was last sent a message from, or the bot last
   *  posted in: an incoming message from any other conversation names its
   *  own in its location header. null before the first, and after a message
   *  the host didn't take, unless another conversation is current by then. */
  private lastChannelId: string | null = null;

  /** How many backscroll messages to fetch for an addressed delivery when no
   *  delivery in the conversation has yet been accepted. Read SLACK_BACKSCROLL_LIMIT
   *  once on first use, sharing the result across server instances. */
  private get backscrollLimit(): number {
    return backscrollLimit ??= readBackscrollLimit();
  }

  /** Conversations muted with unsubscribe_channel while every member channel
   *  counts as subscribed (`subscribeMemberChannels`). */
  private mutedChannels = new Set<string>();

  /** Conversations whose read-only note the agent has been given. */
  private readOnlyNoted = new Set<string>();

  /**
   * `subscribeMemberChannels`: Slack only delivers message events from
   * conversations the bot is a member of, so every delivered conversation
   * counts as subscribed: inviting the bot is the opt-in.
   */
  constructor(
    private slack: SlackAdapter,
    private opts: { subscribeMemberChannels?: boolean; disabledTools?: readonly string[] } = {},
  ) {
    validateDisabledTools(opts.disabledTools ?? [], 'disabledTools');
    // Caller-owned options must not change the operator policy after startup.
    this.opts = { ...opts, disabledTools: [...(opts.disabledTools ?? [])] };
    this.slack.toolEnabled = this.toolEnabled;
    this.grant = new CapabilityGrant(buildFeatureSets(slack.hasAccessPolicy, this.declarationDisabledTools(), !!slack.botMessages));
    // Once for the server's life: the adapter keeps every handler it's
    // given, and each forwards to whichever connection is being served, so
    // one per connection forwarded each message once per connection served.
    this.setupSlackForwarding();
  }

  /**
   * Serve a single connection. Blocks until the connection closes, and
   * resolves however it ends, a client that leaves before initialize
   * included: what ends a connection is that connection's business, not the
   * caller's. The Slack adapter should already be connected before calling
   * this.
   */
  async serve(conn: McplConnection): Promise<void> {
    if (this.conn) {
      conn.close();
      throw new Error('A client is already connected');
    }
    this.conn = conn;

    // Every connection starts from nothing (§5.3). Subscriptions and rollback
    // checkpoints belong to the server, but channel handles and delivery
    // context belong to the peer that established them.
    this.mcplEnabled = false;
    this.grant.reset();
    this.registrationIncomplete = undefined;
    this.channelManager = new ChannelManager();
    this.readOnlyNoted.clear();
    this.forwardedWatermark.clear();
    this.lastIncomingThreadTs.clear();
    this.lastIncomingRoot.clear();
    this.lastChannelId = null;
    this.forwarding.clear();

    // The connection emits 'error' for a line that isn't JSON, and for the
    // stream error that closes it, such as a client's reset. Unheard,
    // EventEmitter throws it where nothing here can catch it, and the process
    // exits. Logged instead, so a bad line costs only itself, and a failed
    // stream only its connection.
    conn.on('error', (err: unknown) => console.error('[slack-mcpl] Connection error:', err));

    // A call's time counts from when it reaches this server, not from when
    // this loop takes it up, so a call queued behind others answers in time
    // too. The connection's 'request' listeners hear each request as it's
    // read, before this loop takes it up from nextMessage() (mcpl-core's
    // routeIncoming).
    const arrivals = new WeakMap<JsonRpcRequest, number>();
    conn.on('request', (req: JsonRpcRequest) => arrivals.set(req, clock.now()));

    try {
      await this.handleInitialize();
      while (!conn.isClosed) {
        const msg = await conn.nextMessage();
        if (msg.type === 'request') {
          await withCallTime(arrivals.get(msg.request) ?? clock.now(), () => this.handleRequest(msg.request));
        } else {
          this.handleNotification(msg.notification);
        }
      }
    } catch (err) {
      // stderr, as every log line here: on the stdio transport, stdout is the
      // protocol channel.
      if ((err as Error).name === 'ConnectionClosedError') {
        console.error('[slack-mcpl] Client disconnected');
      } else {
        console.error('[slack-mcpl] Connection error:', err);
      }
    } finally {
      this.conn = null;
      for (const controller of this.backscrollAborts) controller.abort();
      this.backscrollAborts.clear();
      // A failed handshake ends here too: close the connection, so a TCP
      // client isn't left on a socket nobody serves.
      this.registrationIncomplete = undefined;
      conn.close();
      this.lastIncomingRoot.clear();
      void this.slack.resetThreadStatuses();
    }
  }

  // ── Initialize Handshake ──

  private async handleInitialize(): Promise<void> {
    const conn = this.conn!;

    // Wait for initialize request
    const msg = await conn.nextMessage();
    if (msg.type !== 'request' || msg.request.method !== 'initialize') {
      console.error('[slack-mcpl] Expected initialize request, got:', msg);
      conn.close();
      return;
    }

    const params = msg.request.params as McplInitializeParams | undefined;

    // Detect MCPL support
    const clientMcpl = params?.capabilities?.experimental?.mcpl;
    this.mcplEnabled = clientMcpl !== undefined;
    dbg('handleInitialize', {
      mcplEnabled: this.mcplEnabled,
      clientName: params?.clientInfo?.name,
    });

    // Output routing ("where does a plain-text reply go") is a HOST concern —
    // the host publishes text-only turns to the conversational locus via
    // channels/publish, so no contextHooks are declared here (same rationale
    // as discord-mcpl; see LOCUS-ROUTING-DESIGN.md).
    const serverCaps: McplCapabilities = buildServerCapabilities(this.slack.hasAccessPolicy, this.declarationDisabledTools(), !!this.slack.botMessages);

    const capabilities: InitializeCapabilities = {
      tools: {},
      ...(this.mcplEnabled && {
        experimental: { mcpl: serverCaps },
      }),
    };

    const result: McplInitializeResult = {
      protocolVersion: '2024-11-05',
      capabilities,
      serverInfo: { name: 'slack-mcpl', version: serverVersion },
    };

    conn.sendResponse(msg.request.id, result);

    // Wait for initialized notification
    const initedMsg = await conn.nextMessage();
    if (initedMsg.type === 'notification' && initedMsg.notification.method === 'notifications/initialized') {
      console.error('[slack-mcpl] Client initialized' + (this.mcplEnabled ? ' (MCPL mode)' : ' (MCP mode)'));
    }

    // No default grant here (§5.3): until the host's featureSets/update
    // Request is answered, every capability-dependent behavior — channel
    // registration, push events, privileged inbound methods — stays
    // unavailable. Plain MCP tool calls are unaffected; see callTool below.
  }

  private toolEnabled = (name: string): boolean => !this.opts.disabledTools?.includes(name);

  private declarationDisabledTools(): readonly string[] {
    return this.slack.dmsWritable ? this.opts.disabledTools ?? []
      : [...(this.opts.disabledTools ?? []), 'send_dm'];
  }

  /** The tools tools/list offers: send_dm only where a DM can be written, and
   *  refresh_channels only where MCPL was negotiated, since a plain MCP
   *  connection has no host to register conversations with. Neither changes
   *  during a connection, as a grant can. */
  private offeredTools() {
    const policy = this.slack.hasAccessPolicy;
    const botDelivery = !!this.slack.botMessages;
    return buildToolDefinitions(botDelivery).map(t => policySubscriptionTool(policyListingTool(t, policy), policy && !botDelivery)).filter((t) =>
      (t.name !== 'send_dm' || this.slack.dmsWritable) && (t.name !== 'refresh_channels' || this.mcplEnabled)
      && this.toolEnabled(t.name)).map((t) =>
        t.name === 'fetch_attachment' && this.slack.hasAccessPolicy ? {
          ...t,
          description: 'Fetch a Slack-hosted file through a freshly verified admitted conversation. Pass channelId and fileId from an attachment reference, not a URL. Returns bytes inline: images as image blocks, text-ish files decoded, other binary as base64. Max 5 MiB.',
          inputSchema: { type: 'object' as const, properties: {
            channelId: { type: 'string', description: 'Conversation ID from the attachment reference' },
            fileId: { type: 'string', description: 'Slack file ID from the attachment reference' },
          }, required: ['channelId', 'fileId'] },
        } : t);
  }

  private requireMcpl(): void {
    if (!this.mcplEnabled) {
      throw new McplRpcError(-32601, 'MCPL is not negotiated on this connection');
    }
  }

  private applyFeatureSetsUpdate(params: FeatureSetsUpdateParams, form: 'request' | 'notification') {
    const wasTyping = this.grant.isFeatureSetActive(TYPING_FEATURE_SET);
    try {
      return this.grant.apply(params, form);
    } finally {
      // Reductions (including a malformed policy's fail-closed grant) retire
      // queued starts and clear owned statuses, without forgetting refusals.
      if (wasTyping && !this.grant.isFeatureSetActive(TYPING_FEATURE_SET)) {
        void outsideCallTime(() => this.slack.clearThreadStatuses());
      }
    }
  }

  // ── Request Dispatch ──

  private async handleRequest(req: JsonRpcRequest): Promise<void> {
    const conn = this.conn!;
    const params = (req.params ?? {}) as Record<string, unknown>;
    // What a channels/publish posted to, as handlePublish chose it, so that
    // Slack's refusal is explained for the conversation and thread it used.
    const published: Record<string, unknown> = {};

    try {
      switch (req.method) {
        case 'tools/list': {
          // MCPL RFC-008: each tool carries its class in _meta['mcpl/class'].
          conn.sendResponse(req.id, { tools: withToolClasses(this.offeredTools()) });
          break;
        }

        case 'tools/call': {
          const result = await this.handleToolCall(
            params.name as string,
            (params.arguments ?? {}) as Record<string, unknown>,
          );
          conn.sendResponse(req.id, result);
          break;
        }

        case method.FEATURE_SETS_UPDATE: {
          // §6.7: featureSets/update is a Request carrying the effective
          // grant, and its response is a degradation receipt — what this
          // server WILL DO under the grant it was given. Testimony about
          // consequences, never a claim of entitlement. Only this form can
          // establish a ready state (§5.3).
          this.requireMcpl();
          const couldRegister = this.grant.has('channels.register');
          const receipt = this.applyFeatureSetsUpdate(params as unknown as FeatureSetsUpdateParams, 'request');
          conn.sendResponse(req.id, receipt);
          if (!this.grant.has('channels.register')) this.registrationIncomplete = undefined;
          // channels/register needs the channels.register capability. Register
          // when the grant first allows it, and again if a later policy turns
          // it from denied to granted. The receipt above is sent first.
          if (!couldRegister && this.grant.has('channels.register')) {
            // A registration that throws past its own catches is logged here,
            // so it doesn't end the process.
            void outsideCallTime(() => this.registerSlackChannels())
              .catch((err) => console.error('[slack-mcpl] Channel registration failed:', this.slack.hasAccessPolicy ? policyFailureSummary(err) : err));
          }
          break;
        }

        case method.CHANNELS_LIST: {
          this.requireMcpl();
          if (!this.grant.has('channels.register')) throw capabilityDenied('channels.register');
          const result: ChannelsListResult = {
            channels: this.channelManager.getAll(),
          };
          conn.sendResponse(req.id, result);
          break;
        }

        case method.CHANNELS_OPEN: {
          this.requireMcpl();
          if (!this.grant.has('channels.lifecycle')) throw capabilityDenied('channels.lifecycle');
          const openP = params as unknown as ChannelsOpenParams;
          const result = this.handleChannelOpen(openP);
          conn.sendResponse(req.id, result);
          break;
        }

        case method.CHANNELS_CLOSE: {
          this.requireMcpl();
          if (!this.grant.has('channels.lifecycle')) throw capabilityDenied('channels.lifecycle');
          const closeP = params as unknown as ChannelsCloseParams;
          const closed = this.channelManager.close(closeP.channelId);
          const result: ChannelsCloseResult = { closed };
          conn.sendResponse(req.id, result);
          break;
        }

        case method.CHANNELS_PUBLISH: {
          this.requireMcpl();
          if (!this.grant.has('channels.publish')) throw capabilityDenied('channels.publish');
          const pubP = params as unknown as ChannelsPublishParams;
          const result = await this.handlePublish(pubP, published);
          conn.sendResponse(req.id, result);
          break;
        }

        case method.STATE_ROLLBACK: {
          this.requireMcpl();
          const rollbackP = params as unknown as StateRollbackParams;
          const result = await this.handleRollback(rollbackP);
          conn.sendResponse(req.id, result);
          break;
        }

        case 'context/afterInference': {
          // Removed in MCPL 0.5 (replaced by inference/lifecycle) and not
          // declared in capabilities; answered as a harmless no-op in case
          // an older host still calls it.
          conn.sendResponse(req.id, { featureSet: MESSAGING_FEATURE_SET });
          break;
        }

        default:
          conn.sendError(req.id, -32601, `Method not found: ${req.method}`);
      }
    } catch (err) {
      if (err instanceof McplRpcError) {
        conn.sendError(req.id, err.code, err.message, err.data);
        return;
      }
      // Report with full context — tool name, truncated args, stack — so
      // transient failures (Slack 5xx, rate limits, missing scopes) are
      // traceable from the host side.
      const e = err as Error;
      const isToolsCall = req.method === 'tools/call';
      const toolName = isToolsCall ? (params.name as string | undefined) : undefined;
      const toolArgs = isToolsCall
        ? (params.arguments as Record<string, unknown> | undefined)
        : undefined;
      console.error(
        `[slack-mcpl] handleRequest error: method=${req.method}`,
        toolName ? `tool=${toolName}` : '',
        e.stack ?? e.message,
      );
      dbg('handleRequest:error', {
        method: req.method,
        tool: toolName,
        args: toolArgs
          ? Object.fromEntries(
              Object.entries(toolArgs).map(([k, v]) => [
                k,
                typeof v === 'string' && v.length > 120 ? v.slice(0, 120) + '…' : v,
              ]),
            )
          : undefined,
        error: e.message,
        stack: e.stack?.split('\n').slice(0, 8).join('\n'),
      });
      // channels/publish is the request whose Slack refusal reaches the host
      // (state/rollback deletes best-effort and reports a count), so it's
      // explained as a tool's is. It names the conversation by its Slack id,
      // without the host's slack: prefix, since the tools the explanation
      // points to take that id.
      const sent = req.method === method.CHANNELS_PUBLISH
        ? explainSlackError(err, { tool: 'channels/publish', args: published, toolEnabled: this.toolEnabled })
        : e.message;
      conn.sendError(req.id, -32603, sent);
    }
  }

  // ── Notification Dispatch ──

  private handleNotification(notif: JsonRpcNotification): void {
    try {
      this.dispatchNotification(notif);
    } catch (err) {
      // A notification can never be answered; a failing one is logged, never fatal.
      console.error(`[slack-mcpl] notification ${notif.method} failed:`, (err as Error).message);
    }
  }

  private dispatchNotification(notif: JsonRpcNotification): void {
    switch (notif.method) {
      case method.FEATURE_SETS_UPDATE: {
        // §6.7 Notification form: descriptive metadata only. Grant-bearing
        // updates (including the §5.3 initial policy) arrive as a Request.
        if (this.mcplEnabled) {
          this.applyFeatureSetsUpdate(notif.params as unknown as FeatureSetsUpdateParams, 'notification');
        }
        break;
      }

      // channels.streaming is not declared, so a host should not send these. If
      // one does, ignore them: the reply arrives once, through channels/publish.
      case method.CHANNELS_OUTGOING_CHUNK:
      case method.CHANNELS_OUTGOING_COMPLETE:
        break;

      case method.CHANNELS_TYPING:
      case 'notifications/typing': {
        if (!this.mcplEnabled) break;
        const p = (notif.params ?? {}) as { channelId?: unknown; op?: unknown };
        if (typeof p.channelId !== 'string') break;
        const id = parseMcplChannelId(p.channelId)?.conversationId ?? p.channelId;
        if (p.op === 'stop') {
          const root = this.lastIncomingRoot.get(id);
          if (root) root.lastStart = undefined;
          void this.slack.setThreadStatus(id, undefined);
          break;
        }
        if (!this.grant.isFeatureSetActive(TYPING_FEATURE_SET)) break;
        let root = this.lastIncomingRoot.get(id);
        const now = clock.now();
        // Only a new run is age-capped; regular host refreshes must not clear
        // a long-running turn. A stop or a refresh-interval gap ends a run.
        const opensRun = root?.lastStart === undefined || now - root.lastStart > STATUS_REFRESH_MS;
        if (root && opensRun && now - root.at >= ACK_TTL_MS) {
          this.lastIncomingRoot.delete(id);
          root = undefined;
        }
        if (root) root.lastStart = now;
        void this.slack.setThreadStatus(id, root?.ts);
        break;
      }

      default:
        // Ignore unknown notifications
        break;
    }
  }

  // ── Tool Call Handling ──

  private async handleToolCall(
    name: string,
    args: Record<string, unknown>,
  ): Promise<{ content: ContentBlock[]; isError?: boolean; state?: unknown }> {
    // §14.1/§6.2: in MCPL mode the tool surface itself is gated on the
    // `tools` capability — thrown, not returned, since a missing capability
    // is a protocol-level denial (§5.4), unlike a feature set that is merely
    // temporarily disabled (below). Plain MCP clients (mcplEnabled false)
    // are not subject to a grant — there is none to consult.
    if (this.mcplEnabled && !this.grant.has('tools')) {
      throw capabilityDenied('tools');
    }

    if (!this.toolEnabled(name)) {
      return { content: [textContent(`Tool '${name}' is disabled by operator configuration, so nothing ran. Calling again won't change that; whoever runs this host decides which tools are available.`)], isError: true };
    }

    // Check feature set permission
    const fs = featureSetForTool(name);
    if (fs && this.mcplEnabled && !this.grant.isFeatureSetActive(fs)) {
      return {
        content: [
          textContent(
            `${name} is turned off on this host: the host's policy hasn't enabled its feature set, ${fs}, so nothing ` +
              "ran, and calling again won't change that until the host enables it.",
          ),
        ],
        isError: true,
      };
    }

    try {
      const result = await this.executeToolCall(name, args);

      // fetch_attachment returns native content blocks (images) via _content
      if (result && typeof result === 'object' && '_content' in (result as Record<string, unknown>)) {
        return { content: (result as { _content: ContentBlock[] })._content };
      }

      const content = [textContent(typeof result === 'string' ? result : toolResultJson(result))];
      // Track checkpoints for rollback-enabled tools. The result names the new
      // checkpoint and its parent, the checkpoint before it (MCPL §8.2), so a
      // rollback to the parent deletes what this call posted or uploaded, a
      // process's first call included.
      if (fs === MESSAGING_FEATURE_SET) {
        this.stateTracker.createCheckpoint();
        return { content, state: this.stateTracker.getCheckpointState() };
      }

      return { content };
    } catch (err) {
      return {
        content: [textContent(explainSlackError(err, { tool: name, args, toolEnabled: this.toolEnabled }))],
        isError: true,
      };
    }
  }

  /** Runs a post. One that fails in a way that may have posted it, or whose
   *  answer named no message, is recorded without an id (postLeftBy), so a
   *  rollback says it may remain. A post Slack names is recorded by its
   *  caller, under the conversation the call gave, or for send_dm the DM it
   *  opened. */
  private async posting<T>(content: string, send: () => Promise<T>): Promise<T> {
    try {
      return await send();
    } catch (err) {
      const left = postLeftBy(err);
      if (left) this.stateTracker.recordUnnamed(left.channelId, content, left.threadTs);
      throw err;
    }
  }

  private async executeToolCall(
    name: string,
    args: Record<string, unknown>,
  ): Promise<unknown> {
    switch (name) {
      case 'send_message': {
        const channelId = this.requireString(name, args, 'channelId');
        const content = this.requireString(name, args, 'content');
        const result = await this.posting(content, () => this.slack.sendMessage(channelId, content));
        this.stateTracker.recordSent(result.messageId, channelId, content);
        this.markOutbound(channelId);
        return { messageId: result.messageId, ...this.recipient(channelId) };
      }

      case 'reply_message': {
        const channelId = this.requireString(name, args, 'channelId');
        const content = this.requireString(name, args, 'content');
        const threadTs = this.requireString(name, args, 'messageId');
        const result = await this.posting(content, () => this.slack.sendMessage(channelId, content, { threadTs }));
        this.stateTracker.recordSent(result.messageId, channelId, content);
        this.markOutbound(channelId);
        return { messageId: result.messageId, threadTs, ...this.recipient(channelId) };
      }

      case 'upload_file': {
        const channelId = this.requireString(name, args, 'channelId');
        const filename = this.requireString(name, args, 'filename');
        // An argument given as JSON null is not given, and an optional one
        // given as an empty string names nothing, so it isn't given either.
        // An optional one given as anything but a string is refused, rather
        // than dropped: a messageId given as a number, say, and dropped would
        // put the file in the conversation, not its thread.
        const given = (k: string) => args[k] !== undefined && args[k] !== null;
        // Each of upload_file's own refusals opens as its other failures do.
        const refuse = (text: string) => new Error(`Nothing was uploaded: ${text}`);
        const optional = (k: string): string | undefined => {
          if (!given(k) || args[k] === '') return undefined;
          if (typeof args[k] !== 'string') throw refuse(`${k} must be a string`);
          return args[k] as string;
        };
        if (given('content') === given('contentBase64')) throw refuse('pass exactly one of content or contentBase64');
        const key = given('content') ? 'content' : 'contentBase64';
        const input = args[key];
        if (typeof input !== 'string') throw refuse(`${key} must be a string`);
        if (input.length === 0) throw refuse(`${key} is empty: give the file's content, at least one byte`);
        // UTF-8 can't hold a lone surrogate: Buffer.from would write U+FFFD in
        // its place, so the file or its name would differ from what was given,
        // and the client can't encode one into its request to Slack.
        const loneSurrogate = (k: string, v: string | undefined, remedy: string) => {
          if (v !== undefined && LONE_SURROGATE.test(v)) {
            throw refuse(`${k} holds a lone UTF-16 surrogate, which UTF-8 can't encode: ${remedy}`);
          }
        };
        loneSurrogate('filename', filename, 'remove it from the name');
        const tooLarge = (size: string) => refuse(
          `inline file too large: ${size}, past this server's inline limit of ${MAX_UPLOAD_BYTES} bytes, so upload_file ` +
            'can\'t send it. A smaller file can go, such as this one split into parts.',
        );
        let data: Buffer;
        if (key === 'content') {
          loneSurrogate('content', input, 'remove it, or pass the file\'s bytes as contentBase64');
          // Measured before the bytes are made, so content past the cap isn't
          // copied (R1-1).
          const length = Buffer.byteLength(input, 'utf8');
          if (length > MAX_UPLOAD_BYTES) throw tooLarge(`${length} bytes`);
          data = Buffer.from(input, 'utf8');
        } else {
          // Longer than the cap's canonical base64, it's refused before it's
          // decoded and encoded again (R1-1).
          if (input.length > MAX_UPLOAD_BASE64) {
            throw refuse(
              `inline file too large: contentBase64 is ${input.length} characters, and canonical base64 longer than ` +
                `${MAX_UPLOAD_BASE64} characters holds more than this server's inline limit of ${MAX_UPLOAD_BYTES} bytes, ` +
                'so upload_file can\'t send it. A smaller file can go, such as this one split into parts.',
            );
          }
          // Buffer.from skips what isn't base64 and reads a data URI's prefix
          // as bytes, so only base64 that it writes back the same is taken:
          // canonical RFC 4648, with padding and zero unused bits.
          data = Buffer.from(input, 'base64');
          if (data.toString('base64') !== input) {
            throw refuse('contentBase64 must be canonical RFC 4648 base64 with padding, on one line: no line breaks, spaces or data URI');
          }
        }
        if (data.byteLength > MAX_UPLOAD_BYTES) throw tooLarge(`${data.byteLength} bytes`);
        const comment = optional('comment');
        const title = optional('title');
        loneSurrogate('comment', comment, 'remove it from the comment');
        loneSurrogate('title', title, 'remove it from the title');
        let result: { fileId: string; shareTs?: string };
        try {
          result = await this.slack.uploadFile(channelId, { filename, data, title, comment, threadTs: optional('messageId') });
        } catch (err) {
          // An upload that failed after its first step leaves its file for
          // rollback, and its comment only if Slack may have shared the file
          // with it.
          const left = fileLeftByUpload(err);
          if (left) this.stateTracker.recordUploaded(left.fileId, channelId, { threadTs: optional('messageId'), comment: comment !== undefined && left.mayHaveShared });
          throw err;
        }
        this.markOutbound(channelId);
        this.stateTracker.recordUploaded(result.fileId, channelId, { threadTs: optional('messageId'), shareTs: result.shareTs, comment: comment !== undefined });
        return { fileId: result.fileId, ...this.recipient(channelId) };
      }

      case 'send_dm': {
        const userId = this.requireString(name, args, 'userId');
        const content = this.requireString(name, args, 'content');
        const result = await this.posting(content, () => this.slack.sendDM(userId, content));
        this.stateTracker.recordSent(result.messageId, result.channelId, content);
        this.markOutbound(result.channelId);
        return { messageId: result.messageId, channelId: result.channelId, ...this.recipient(result.channelId) };
      }

      case 'add_reaction': {
        const channelId = this.requireString(name, args, 'channelId');
        const messageId = this.requireString(name, args, 'messageId');
        const emoji = this.requireString(name, args, 'emoji');
        try {
          await this.slack.addReaction(channelId, messageId, emoji);
        } catch (err) {
          // The reaction the call asks for is there, which is its intent.
          if (!failedAccessAdmission(err) && slackRefusal(err) === 'already_reacted') {
            return `Nothing changed: message ${messageId} already has this bot's ${emoji} reaction.`;
          }
          throw err;
        }
        return 'Reaction added';
      }

      case 'edit_message':
        await this.slack.editMessage(
          this.requireString(name, args, 'channelId'),
          this.requireString(name, args, 'messageId'),
          this.requireString(name, args, 'content'),
        );
        return 'Message edited';

      case 'delete_message': {
        const channelId = this.requireString(name, args, 'channelId');
        const messageId = this.requireString(name, args, 'messageId');
        // Gone from Slack, deleted now or already, so no rollback tries to
        // delete it again. Any other failure keeps it recorded, for a
        // rollback to try.
        try {
          await this.slack.deleteMessage(channelId, messageId);
        } catch (err) {
          if (!failedAccessAdmission(err) && !(err instanceof SlackAccessDenied) && slackRefusal(err) === 'message_not_found') this.stateTracker.forgetSent(channelId, messageId);
          throw err;
        }
        this.stateTracker.forgetSent(channelId, messageId);
        return 'Message deleted';
      }

      case 'list_channels': {
        const { conversations, leftOut, admissionFailures, admissionStop, truncation } = await this.slack.listConversations(args.includeNonMember === true);
        const listed = conversations.map((c) => ({
          id: c.id,
          kind: c.kind,
          name: c.kind === 'dm' ? `DM: @${c.name}` : this.slack.hasAccessPolicy && c.policyGroupDm ? `Group DM: ${nameShown(c.name)}` : c.name,
          ...(c.topic ? { topic: c.topic } : {}),
          ...(c.kind === 'channel' || c.kind === 'private_channel' ? { isMember: c.isMember } : {}),
          writable: this.slack.canWrite(c.id),
        }));
        // A listing that left out types the token can't read says which
        // beside the list, so an agent asked about its DMs can tell "none"
        // from "the token can't read them"; one that left none out answers
        // with the list alone. Types the host has turned off aren't listed
        // or noted, as the tool's description says.
        if (leftOut.length === 0 && !admissionFailures && !truncation) return listed;
        return { _content: [textContent(toolResultJson(listed)),
          ...(leftOut.length ? [textContent(leftOutNote(leftOut))] : []),
          ...(truncation ? [textContent(listingTruncationNote(truncation))] : []),
          ...(admissionFailures ? [textContent(admissionIncompleteNote(admissionStop))] : [])] };
      }

      case 'refresh_channels':
        return await this.refreshChannels();

      // A read's argument names are checked first, so a slip for one it
      // requires, such as channelID, is named as one.
      case 'fetch_history': {
        refuseUnknownArguments(args, 'history');
        const channelId = this.requireString(name, args, 'channelId', NOTHING_RETURNED);
        return await this.slack.readHistory(channelId, args);
      }

      case 'fetch_thread': {
        refuseUnknownArguments(args, 'thread');
        const channelId = this.requireString(name, args, 'channelId', NOTHING_RETURNED);
        const threadTs = this.requireString(name, args, 'threadTs', NOTHING_RETURNED);
        return await this.slack.readThread(channelId, threadTs, args);
      }

      case 'find_user': {
        const query = this.requireString(name, args, 'query');
        const result = await this.slack.findUsersBounded(query);
        const matches = Array.isArray(result) ? result : result.matches;
        const incomplete = Array.isArray(result) ? {} : {
          truncated: true, stopReason: result.reason,
          note: (matches.length === 0 ? 'No matching users were found in the portion scanned; the directory search is incomplete. ' : 'The directory search is incomplete. ') +
            (result.reason === 'match_limit' ? `Stopped at ${result.limit} matches. Try a narrower query.`
              : `Stopped after ${result.pages} Slack pages. Ask the operator to review the pagination limit; a narrower query still starts at the same directory prefix and may miss unseen users.`),
        };
        if (matches.length === 0) {
          return {
            found: false,
            ...incomplete,
            note:
              (Array.isArray(result) ? `No users matched "${query}". ` : `${incomplete.note} For "${query}", `) +
              'find_user matches part of a username, real name or display name, ' +
              'ignoring case, and leaves out bots and deactivated accounts.' +
              (Array.isArray(result) ? ' Try a shorter part or another spelling.' : ''),
          };
        }
        return {
          found: true,
          users: matches.map((u) => ({
            userId: u.userId,
            username: u.username,
            realName: u.realName,
            displayName: u.displayName,
            mentionSyntax: `<@${u.userId}>`,
          })),
          ...incomplete,
        };
      }

      case 'fetch_attachment': {
        // The bot token goes only to files.slack.com, never to workspace hosts:
        // legacy parsing checks the supplied URL; policy resolves it from fresh
        // file evidence and refuses redirects. Legacy fetch strips cross-origin auth.
        const policy = this.slack.hasAccessPolicy;
        let url: URL;
        if (policy) {
          if ('url' in args) throw new Error('Nothing was fetched: use channelId and fileId from the attachment reference, not a URL');
          for (const key of ['channelId', 'fileId']) {
            if (typeof args[key] !== 'string' || !args[key]) throw new Error(`Nothing was fetched: ${key} must be a nonempty string from the attachment reference (received ${args[key] === null ? 'null' : args[key] === '' ? 'an empty string' : typeof args[key]})`);
          }
          const channelId = args.channelId as string;
          const fileId = args.fileId as string;
          url = await this.slack.resolveFileDownload(channelId, fileId);
        } else {
          url = parseSlackAttachmentUrl(this.requireString(name, args, 'url'));
        }
        const botToken = process.env.SLACK_BOT_TOKEN || '';
        const headers: Record<string, string> = botToken
          ? { Authorization: `Bearer ${botToken}` }
          : {};
        // fetch() refuses a header holding such a character with a message that
        // quotes the header, token and all.
        try {
          new Headers(headers);
        } catch {
          throw new Error(
            "Nothing was fetched: this server's bot token holds a character a request header can't carry, such as a " +
              "line break, so fetch_attachment can't send it. Calling again won't change that until whoever runs " +
              'this host fixes the token.',
          );
        }
        const fileName = attachmentName(url);
        // The download is a request this call makes, so it keeps the start rule
        // the client's requests keep, with the client's timeout as its whole
        // time: a stalled file host costs that timeout, not what's left of the
        // call.
        assertRequestFits('The download from files.slack.com', SLACK_CLIENT_OPTIONS.timeout);
        return toFetchResult(await fetchAttachmentBytes(url.toString(), fileName, {
          ...(policy ? { redirect: 'error' as const } : {}),
          headers,
          signal: AbortSignal.timeout(SLACK_CLIENT_OPTIONS.timeout),
        }));
      }

      case 'subscribe_channel': {
        this.ensureSubscriptionsLoaded();
        const channelId = this.requireString(name, args, 'channelId');
        return this.subscribe(channelId)
          ? this.opts.subscribeMemberChannels
            ? (this.slack.botMessages ? `Unmuted conversation ${channelId}: its admitted ambient messages are eligible for delivery again. Delivery requires active slack.messaging, and the host can still reject messages.` : this.slack.hasAccessPolicy ? `Unmuted conversation ${channelId}: its ambient messages are eligible again, subject to access admission and successful delivery.` : `Unmuted conversation ${channelId}: its ambient messages arrive again.`)
            : (this.slack.botMessages ? `Subscribed to conversation ${channelId}: its admitted ambient messages are eligible for delivery. Delivery requires active slack.messaging, and the host can still reject messages.` : `Subscribed to ambient messages from conversation ${channelId}.`)
          : this.opts.subscribeMemberChannels
            ? `Conversation ${channelId} is not muted.`
            : `Already subscribed to conversation ${channelId}.`;
      }

      case 'unsubscribe_channel': {
        this.ensureSubscriptionsLoaded();
        const channelId = this.requireString(name, args, 'channelId');
        this.unsubscribedByAgent.add(channelId);
        return this.unsubscribe(channelId)
          ? this.opts.subscribeMemberChannels
            ? (this.slack.botMessages ? `Muted ambient messages in conversation ${channelId} ${this.toolEnabled('subscribe_channel') ? 'until you subscribe_channel it again' : (this.subscriptionsFile() ? 'until the operator changes the subscription (restart may restore delivery if saving failed)' : 'until the operator changes the subscription or this server restarts')}. Admitted mentions and DMs from there still bypass ambient subscriptions.` : `Muted ambient messages in conversation ${channelId} ${this.toolEnabled('subscribe_channel') ? 'until you subscribe_channel it again' : (this.subscriptionsFile() ? 'until the operator changes the subscription (restart may restore delivery if saving failed)' : 'until the operator changes the subscription or this server restarts')}. ${this.slack.hasAccessPolicy ? 'Admitted mentions and DMs remain eligible; delivery can still fail.' : 'Mentions and DMs from there will still arrive.'}`)
            : (this.slack.botMessages ? `Unsubscribed from ambient messages in conversation ${channelId}. Admitted mentions and DMs from there still bypass ambient subscriptions.` : `Unsubscribed from ambient messages in conversation ${channelId}. ${this.slack.hasAccessPolicy ? 'Admitted mentions and DMs remain eligible; delivery can still fail.' : 'Mentions and DMs from there will still arrive.'}`)
          : this.opts.subscribeMemberChannels
            ? `Conversation ${channelId} is already muted.`
            : `Conversation ${channelId} was not subscribed.`;
      }

      case 'list_subscriptions': {
        this.ensureSubscriptionsLoaded();
        if (this.opts.subscribeMemberChannels) {
          return {
            mode: 'member-channels',
            muted: [...this.mutedChannels].sort(),
            note:
              (this.slack.botMessages ? 'Admitted ambient messages are eligible for delivery from every conversation the bot is a member of, except the muted ones. Delivery requires active slack.messaging, and the host can still reject messages. ' : this.slack.hasAccessPolicy ? 'Ambient messages from unmuted member conversations are eligible, subject to access admission and successful delivery. ' : 'Ambient messages arrive from every conversation the bot is a member of, except the muted ones. ') +
              (this.slack.botMessages ? 'Mentions and DMs bypass subscriptions, subject to admission controls.' : this.slack.hasAccessPolicy ? 'Mentions and DMs bypass subscription filtering after access admission; delivery can still fail.' : 'Mentions and DMs always come through.'),
          };
        }
        return {
          channels: [...this.subscribedChannels].sort(),
          count: this.subscribedChannels.size,
          note:
            this.subscribedChannels.size === 0
              ? (this.slack.botMessages ? 'No ambient subscriptions. Mentions and DMs bypass subscriptions, subject to admission controls.' : this.slack.hasAccessPolicy ? 'No ambient subscriptions. Admitted mentions and DMs remain eligible; delivery can still fail.' : 'No ambient subscriptions. Mentions and DMs are always delivered.')
              : (this.slack.botMessages ? 'Admitted ambient messages from these conversations are eligible for delivery. Delivery requires active slack.messaging, and the host can still reject messages. Mentions and DMs bypass subscriptions, subject to admission controls.' : this.slack.hasAccessPolicy ? 'These ambient subscriptions and all mentions/DMs remain subject to access admission and successful delivery.' : 'Ambient messages from these conversations are delivered. Mentions and DMs always come through regardless.'),
        };
      }

      default:
        throw new Error(
          `There's no tool named "${name}" here, so nothing ran. This server's tools are: ` +
            `${this.offeredTools().map((t) => t.name).join(', ') || 'none'}.`,
        );
    }
  }

  private argumentSource(tool: string, key: keyof typeof ARGUMENT_SOURCES): string {
    if (key === 'channelId') return toolHint(ARGUMENT_SOURCES[key], this.toolEnabled, 'Copy channelId= from an incoming message.');
    if (key === 'userId') return toolHint(ARGUMENT_SOURCES[key], this.toolEnabled, 'Copy a uid: from a mention.' + authorIdSource(this.toolEnabled));
    // reply_message's messageId names a thread parent; the other tools' names the message itself.
    if (key === 'messageId') {
      const readers = readerIdSources(this.toolEnabled, tool === 'reply_message');
      return toolHint(ARGUMENT_SOURCES.messageId, this.toolEnabled, tool === 'reply_message'
        ? `Copy a reply's thread=, or a message's own id= when it shows no thread=${readers}.`
        : `Copy the message's own id= from where it arrived, or its messageId from the sending tool's result when that result has one${readers}.`);
    }
    if (key === 'threadTs') {
      return toolHint(ARGUMENT_SOURCES.threadTs, this.toolEnabled, `Copy a reply's thread=, or a message's own id= when it shows no thread=${readerIdSources(this.toolEnabled, true)}.`);
    }
    return ARGUMENT_SOURCES[key];
  }

  /** A string argument a tool requires, refused when it's missing or empty.
   *  The refusal opens with `notDone`; the reads pass their own lead, since
   *  every failure of a read opens with it once the read runs. */
  private requireString(
    tool: string,
    args: Record<string, unknown>,
    key: keyof typeof ARGUMENT_SOURCES,
    notDone = 'Nothing was done',
  ): string {
    const v = args[key];
    if (typeof v !== 'string' || v.length === 0) {
      const passed =
        v === undefined ? 'left it out'
        : v === '' ? 'passed an empty string'
        : v === null ? 'passed null'
        : Array.isArray(v) ? 'passed an array'
        : typeof v === 'object' ? 'passed an object'
        : `passed a ${typeof v}`;
      throw new Error(`${notDone}: ${key} must be a non-empty string, and this call ${passed}. ${this.argumentSource(tool, key)}`);
    }
    return v;
  }

  /** Who a write went to, as `to`: the conversation's label in this server's
   *  channel registry, a name the agent didn't supply, so one that sent to
   *  the wrong conversation sees it in the same turn. A conversation the
   *  registry doesn't hold, and every one for a plain MCP client, has no
   *  label, and all `to` could say is the id the agent passed, so it's left
   *  undefined, which the answer's JSON leaves out. */
  private recipient(channelId: string): { to?: string } {
    return { to: this.channelManager.get(mcplChannelId(channelId))?.label };
  }

  /** Record that the bot just sent to a conversation, for location headers. */
  private markOutbound(channelId: string): void {
    this.lastIncomingRoot.delete(channelId);
    void outsideCallTime(() => this.slack.setThreadStatus(channelId, undefined));
    this.lastChannelId = channelId;
  }

  // ── Subscription persistence ──

  /** Path to the JSON file backing ambient subscriptions.
   *  When unset, subscriptions are in-memory only (lost on restart). */
  private subscriptionsFile(): string | undefined {
    const p = process.env.SLACK_SUBSCRIPTIONS_FILE;
    return p && p.length > 0 ? p : undefined;
  }

  /** Lazy-load subscriptions from disk on first access. Idempotent. */
  private ensureSubscriptionsLoaded(): void {
    if (this.subscriptionsLoaded) return;
    this.subscriptionsLoaded = true;
    const path = this.subscriptionsFile();
    if (!path || !existsSync(path)) return;
    try {
      const parsed = JSON.parse(readFileSync(path, 'utf-8'));
      // A plain array is the subscribed list; an object also carries the muted one.
      const lists = Array.isArray(parsed) ? { subscribed: parsed, muted: [] } : (parsed ?? {});
      const into = (ids: unknown, set: Set<string>) => {
        if (!Array.isArray(ids)) return;
        for (const id of ids) if (typeof id === 'string' && id.length > 0) set.add(id);
      };
      into(lists.subscribed, this.subscribedChannels);
      into(lists.muted, this.mutedChannels);
      dbg('subscriptions:loaded', { count: this.subscribedChannels.size, path });
    } catch (err) {
      // Corrupt or unreadable file: start with empty set; don't fail boot.
      console.error('[slack-mcpl] Failed to load subscriptions:', (err as Error).message);
    }
  }

  private saveSubscriptions(): void {
    const path = this.subscriptionsFile();
    if (!path) return; // in-memory mode
    try {
      mkdirSync(dirname(path), { recursive: true });
      const subscribed = [...this.subscribedChannels].sort();
      const muted = [...this.mutedChannels].sort();
      writeFileSync(path, JSON.stringify(muted.length > 0 ? { subscribed, muted } : subscribed, null, 2) + '\n');
    } catch (err) {
      console.error('[slack-mcpl] Failed to save subscriptions:', (err as Error).message);
    }
  }

  private isChannelSubscribed(channelId: string): boolean {
    this.ensureSubscriptionsLoaded();
    if (this.opts.subscribeMemberChannels) return !this.mutedChannels.has(channelId);
    return this.subscribedChannels.has(channelId);
  }

  /** Returns true when this changed anything. With `subscribeMemberChannels`
   *  a conversation is subscribed unless muted, so subscribing unmutes. */
  private subscribe(channelId: string): boolean {
    const was = this.isChannelSubscribed(channelId);
    if (this.opts.subscribeMemberChannels) this.mutedChannels.delete(channelId);
    else this.subscribedChannels.add(channelId);
    if (!was) this.saveSubscriptions();
    return !was;
  }

  private unsubscribe(channelId: string): boolean {
    const was = this.isChannelSubscribed(channelId);
    if (this.opts.subscribeMemberChannels) this.mutedChannels.add(channelId);
    else this.subscribedChannels.delete(channelId);
    if (was) this.saveSubscriptions();
    return was;
  }

  // ── Channel Operations ──

  private async registerSlackChannels(): Promise<void> {
    const conn = this.conn;
    if (!conn || !this.mcplEnabled) return;
    if (!this.grant.has('channels.register')) {
      console.error('[slack-mcpl] channels.register not granted; skipping channel registration');
      return;
    }

    const generation = ++this.registrationGeneration;
    const isCurrent = () => (!this.slack.hasAccessPolicy || !this.slack.isStopping) && this.conn === conn && !conn.isClosed &&
      this.registrationGeneration === generation && this.grant.has('channels.register');
    // Until it ends, however it ends, a refresh_channels answers at once.
    // A registration that ends clears only its own record, not a later
    // one's.
    this.registering = generation;
    this.registrationIncomplete = undefined;
    try {
      await this.listAndRegister(conn, isCurrent);
    } finally {
      if (this.registering === generation) this.registering = undefined;
    }
  }

  private async listAndRegister(conn: McplConnection, isCurrent: () => boolean): Promise<void> {
    let descriptors: ChannelDescriptor[] = [];
    try {
      // This listing runs in the background (a refresh_channels meanwhile
      // answers at once), so a request Slack rate-limits is waited out, as
      // Slack asks, and one that fails in a way that can pass is asked again
      // after a wait, and the listing goes on from there.
      const waitOut = (wait: SlackWait, inARow: number) => this.waitToAskAgain(wait, inARow, isCurrent);
      const listing = this.slack.hasAccessPolicy
        ? await this.slack.listConversations(false, waitOut, isCurrent)
        : await this.slack.listConversations(false, waitOut);
      const { conversations: convs, admissionFailures, truncation } = listing;
      if (!isCurrent()) return;
      if (admissionFailures) console.error(`[slack-mcpl] Conversation registration incomplete: ${admissionFailures} candidate(s) skipped after failed admission; enumerated ${convs.length} eligible conversations. ` +
        `Transient failures may clear on retry: ask the connected agent to refresh channels or reconnect the host to rerun registration. ` +
        `Lasting access refusals require you to restore the Slack grant or membership, or check the configured policy, before trying again.`);
      this.registrationIncomplete = truncation;
      if (truncation) console.error(`[slack-mcpl] Conversation registration incomplete: enumeration reached ${truncation.pages} pages; ` +
        `additional conversations may be missing. Review the adapter pagination.conversations option (or SLACK_CONVERSATION_PAGE_LIMIT for the executable), restart after changing it, then refresh_channels where available; repeating the same limit may omit the same conversations. Enumerated ${convs.length} eligible conversations; host acceptance is separate.`);
      descriptors = convs.map((c) => toDescriptor(c, this.slack.teamName, this.slack.canWrite(c.id)));
    } catch (err) {
      // One superseded meanwhile stops without a word; the newer one reports.
      if (isCurrent()) {
        const why = err instanceof GaveUp
          ? `${err.message}, so registration stopped; ${toolHint('refresh_channels can announce the conversations later', this.toolEnabled, 'reconnect the host to retry registration')}`
          : this.slack.hasAccessPolicy ? `${policyFailureSummary(err).replace(/\.$/, '')}; registration stopped, and ${toolHint('refresh_channels can retry it', this.toolEnabled, 'reconnecting the host can retry it')}` : (err as Error).message;
        console.error('[slack-mcpl] Failed to enumerate conversations:', why);
      }
      return;
    }
    dbg('registerSlackChannels', { count: descriptors.length });
    if (descriptors.length === 0) return;
    // A revoke/re-grant can start a newer listing while Slack answers this one.
    if (!isCurrent()) return;

    const regParams: ChannelsRegisterParams = { channels: descriptors };
    let answer: unknown;
    try {
      answer = await conn.sendRequest(method.CHANNELS_REGISTER, regParams);
    } catch (err) {
      console.error('[slack-mcpl] Failed to register channels:', (err as Error).message);
      return;
    }
    if (!isCurrent()) return;
    this.applyRegistrationAnswer(descriptors, answer);
  }

  /** Registration's wait before asking Slack again for a request it was
   *  rate-limited on, or that failed in a way that can pass, after which the
   *  listing asks again. Each wait is logged. It gives up instead once the
   *  request has been tried REGISTRATION_TRIES times in a row. A registration
   *  that is no longer current stops listing, rather than wait or give up, or
   *  once its wait ends. */
  private async waitToAskAgain(wait: SlackWait, inARow: number, isCurrent: () => boolean): Promise<void> {
    const superseded = () => new Error('A newer registration superseded this one');
    // One superseded during its listing would otherwise wait for nothing.
    // Checked before the give-up, which a DM's name survives: a superseded
    // listing that gave up on a name would go on listing.
    if (!isCurrent()) throw superseded();
    if (inARow >= (wait.attempts ?? REGISTRATION_TRIES)) {
      throw new GaveUp(`Slack rate-limited or failed the same request ${inARow} times in a row`);
    }
    const what = wait.why === 'limited' ? `Slack rate-limited ${wait.method}` : `${wait.method} failed`;
    if (!this.slack.botMessages) {
      console.error(`[slack-mcpl] ${what} (try ${inARow} of ${wait.attempts ?? REGISTRATION_TRIES}); registration asks again in ${wait.seconds} s`);
      await clock.sleep(wait.seconds * 1000, { unref: true });
      if (!isCurrent()) throw superseded();
      return;
    }
    // Node clamps overflowing timer delays to 1 ms. Preserve Slack's wait
    // in safe chunks, checking for supersession before starting another.
    if (!Number.isFinite(wait.seconds * 1000)) {
      throw new GaveUp('Slack supplied a non-finite registration wait');
    }
    let remaining = Math.max(0, Math.ceil(wait.seconds * 1000));
    console.error(`[slack-mcpl] ${what} (try ${inARow} of ${wait.attempts ?? REGISTRATION_TRIES}); registration asks again in ${remaining / 1000} s`);
    while (remaining > 0) {
      const chunk = Math.min(remaining, 2 ** 31 - 1);
      await clock.sleep(chunk, { unref: true });
      if (!isCurrent()) throw superseded();
      remaining -= chunk;
    }
  }

  /**
   * Apply the host's channels/register answer (§14.5) to each descriptor it
   * itemizes. `accepted: true` makes a descriptor known. `accepted: false`
   * forgets it and closes it if it was open. An omitted or malformed entry
   * counts as unanswered: its descriptor stays as it was, and an unknown
   * one remains available for refresh_channels to announce again.
   */
  private applyRegistrationAnswer(sent: ChannelDescriptor[], answer: unknown): void {
    const results = (answer as { results?: unknown } | null | undefined)?.results;
    if (!Array.isArray(results)) {
      console.error('[slack-mcpl] The host answered channels/register without itemized results, so no channel was accepted');
      return;
    }
    const answered = new Map<string, { accepted: boolean; reason?: unknown }>();
    for (const r of results) {
      const { id, accepted, reason } = (r ?? {}) as { id?: unknown; accepted?: unknown; reason?: unknown };
      if (typeof id === 'string' && typeof accepted === 'boolean') answered.set(id, { accepted, reason });
    }
    const refused: string[] = [];
    const unanswered: string[] = [];
    for (const d of sent) {
      const a = answered.get(d.id);
      if (!a) {
        unanswered.push(d.id);
      } else if (a.accepted) {
        this.channelManager.register(d);
      } else {
        this.channelManager.unregister(d.id);
        refused.push(typeof a.reason === 'string' && a.reason ? `${d.id} (${a.reason})` : d.id);
      }
    }
    // One line per answer, so an operator can see why a conversation never registered.
    if (refused.length > 0 || unanswered.length > 0) {
      console.error(
        `[slack-mcpl] Of ${sent.length} channels sent to channels/register, the host refused ${refused.length}` +
          (refused.length > 0 ? `: ${refused.join(', ')}` : '') +
          `; it left ${unanswered.length} unanswered` +
          (unanswered.length > 0 ? `: ${unanswered.join(', ')}` : ''),
      );
    }
  }

  /** Register the given descriptors and emit a single `channels/changed`
   *  notification for the ones that weren't already known. Idempotent:
   *  re-registering a known channel refreshes its descriptor but does NOT
   *  re-announce it. Returns the descriptors that were newly added. */
  private registerAndNotifyNew(descriptors: ChannelDescriptor[]): ChannelDescriptor[] {
    const added: ChannelDescriptor[] = [];
    for (const d of descriptors) {
      if (!this.channelManager.get(d.id)) added.push(d);
      this.channelManager.register(d);
    }
    if (added.length > 0 && this.conn && this.mcplEnabled) {
      this.conn.sendNotification(method.CHANNELS_CHANGED, { added });
    }
    return added;
  }

  /** Re-scan eligible conversations within the configured page budget, of the kinds the
   *  token can read, and register any the host doesn't yet know about — the
   *  agent-facing catch-all for "I was invited to a channel but don't see it". */
  private async refreshChannels(): Promise<{
    visible: number;
    added: Array<{ id: string; label: string }>;
    note: string;
  }> {
    // Without MCPL there's no host to announce to, and without the grant
    // nothing can be announced, so the call fails before Slack is asked, as a
    // tool whose feature set the host hasn't enabled does. tools/list leaves
    // it out on a plain MCP connection; this answers a call that comes anyway.
    // Nothing is recorded either: a channel marked known now would never be
    // announced after the grant widens. serve() handles one request at a time,
    // so the grant can't change before this call returns.
    if (!this.mcplEnabled) {
      throw new Error(
        "Nothing was announced: this connection is plain MCP, without MCPL's channels, so there's no host to " +
          "register conversations with, and calling again won't change that.",
      );
    }
    if (!this.grant.has('channels.register')) {
      throw new Error(
        "Nothing was announced to the host: its policy hasn't granted this server channels.register, so it can't " +
          "register conversations with the host, and calling again won't change that until the host grants it.",
      );
    }
    const conn = this.conn;
    // A refresh doesn't list while the latest registration is running and can
    // still register, so that registration's host answer, if it still applies,
    // is applied before this listing instead of racing it; a channel that
    // answer refuses is unknown again, so a refresh after it announces it.
    // Waiting for registration can take longer than the host waits for this
    // call, so a refresh meanwhile answers at once. A registration on record
    // here is the current one: past the two refusals above, this
    // connection's grant holds channels.register, the grant starts over with
    // each connection, and each change of the grant to hold channels.register
    // starts a registration that takes the record over.
    if (this.registering !== undefined) {
      throw new Error(
        "Nothing was announced to the host: this server is still registering the workspace's conversations. " +
          'Registration announces what it finds, unless it stops early. Once it has ended, refresh_channels lists ' +
          "again and announces anything registration didn't, such as a conversation created since it began; until " +
          'then it answers like this.' + (this.slack.hasAccessPolicy
            ? ' A refresh scans within the same page limit and candidate checks, so a conversation registration could not reach may also be missed by it.' : ''),
      );
    }
    const gone = () => this.conn !== conn || !!conn?.isClosed;
    const { conversations: convs, leftOut: typesLeftOut, truncation, admissionFailures, admissionStop, skippedKnown = 0 } = await (this.slack.hasAccessPolicy
      ? this.slack.listConversations(false, undefined, () => !gone(), id => !!this.channelManager.get(mcplChannelId(id)))
      : this.slack.listConversations());
    const visible = convs.length + skippedKnown;
    const knownNote = skippedKnown ? ` The visible count includes ${skippedKnown} already registered ID(s) seen in this scan; their access was not rechecked.` : '';
    const incomplete = truncation ? { truncated: true, stopReason: truncation.reason } : admissionFailures ? { truncated: true, stopReason: admissionStop?.reason ?? 'admission_failed' } : {};
    const incompleteNote = (truncation ? ` ${listingTruncationNote(truncation)} The visible count covers only this scan, not the whole workspace.` : '')
      + (admissionFailures ? ` ${admissionIncompleteNote(admissionStop, true)}` : '');
    // The host keeps the label a conversation is first announced with, and a
    // refresh never announces a known one again, so a new DM whose user's name
    // this server couldn't get from Slack just now waits for a later refresh
    // rather than go out labelled with the user's id. One the host already
    // knows stays as it is.
    const unnamed = convs.filter((c) => c.nameWait && !this.channelManager.get(mcplChannelId(c.id)));
    const descriptors = convs
      .filter((c) => !c.nameWait)
      .map((c) => toDescriptor(c, this.slack.teamName, this.slack.canWrite(c.id)));
    // As registration does after its listing: a listing begun for a peer that
    // has since gone neither writes the registry nor announces.
    if (gone()) {
      return {
        visible,
        added: [],
        ...incomplete,
        note: "The host's connection closed while Slack was listing conversations; nothing was announced." + incompleteNote + knownNote,
      };
    }
    const added = this.registerAndNotifyNew(descriptors);
    // Only a scan that completed clears an earlier page-limit record; an admission-stopped one did not.
    if (!truncation && !admissionFailures) this.registrationIncomplete = undefined;
    const wait = this.slack.botMessages
      ? Math.ceil(Math.max(0, ...unnamed.map((c) => c.nameWait?.seconds ?? 0)))
      : Math.max(1, ...unnamed.map((c) => c.nameWait?.seconds ?? 0));
    const unnamedIds = unnamed.map((c) => `${mcplChannelId(c.id)} (user ${c.userId})`).join(', ');
    const leftOut = unnamed.length === 0 ? '' :
      ` Left out ${unnamed.length} DM(s) whose user's name this server couldn't get from Slack just now, since ` +
        `the host keeps the label a conversation is first announced with: ${unnamedIds}. Call refresh_channels ` +
        `again ${!this.slack.botMessages || wait > 0 ? `in about ${wait} second${wait === 1 ? '' : 's'}` : 'now'} to announce them by name. ` +
        (Array.isArray(this.slack.botMessages)
          ? 'Until Slack verifies these users, this server drops their messages unless their IDs are on the bot-delivery allow-list.'
          : 'This server still sends their messages to the host meanwhile.');
    return {
      visible,
      added: added.map((d) => ({ id: d.id, label: d.label })),
      ...incomplete,
      ...(this.registrationIncomplete ? { registration: { enumerationIncomplete: true, ...this.registrationIncomplete } } : {}),
      note:
        (added.length > 0
          ? `Registered ${added.length} newly-visible conversation(s).`
          : unnamed.length > 0 || admissionFailures
            ? 'No conversation was registered.'
            : truncation ? 'No additional conversations were registered from this incomplete scan.'
            : 'No new conversations: the host already has every one this listing found.') + leftOut +
        (typesLeftOut.length > 0 ? ` ${leftOutNote(typesLeftOut)}` : '') + incompleteNote + knownNote,
    };
  }

  private handleChannelOpen(params: ChannelsOpenParams): ChannelsOpenResult {
    // A non-empty exact id (which mcpl-core prefers) or any address field
    // names something. Open the named channel or fail; even an address we
    // cannot resolve must not open an unrelated conversation instead.
    const addr = params.address as { channelId?: string } | undefined;
    const named = params.channelId
      || (params.type === 'slack' && addr?.channelId ? mcplChannelId(addr.channelId) : undefined);
    if (named || Object.keys(addr ?? {}).length > 0) {
      const desc = named ? this.channelManager.open(named) : undefined;
      if (desc) {
        return { channel: desc };
      }
      if (!named) {
        throw new Error(
          'No matching channel found: this server opens a channel by its id, such as slack:C0123ABCD, or by an ' +
            `address of type slack with a channelId, and this request gave neither, so nothing was opened. ` +
            this.howChannelsRegister(),
        );
      }
      if (!parseMcplChannelId(named)) {
        throw new Error(
          `No matching channel found: "${named}" isn't one of this server's channel ids, which look like ` +
            'slack:C0123ABCD, so nothing was opened.',
        );
      }
      throw new Error(
        `No matching channel found: ${named} isn't a channel this server has registered with this host, so ` +
          `nothing was opened. ${this.howChannelsRegister()}`,
      );
    }

    // A request that names no channel opens the first registered channel of its type
    for (const desc of this.channelManager.getAll()) {
      if (desc.type === params.type) {
        this.channelManager.open(desc.id);
        return { channel: desc };
      }
    }

    throw new Error(
      `No matching channel found: no channel of type ${params.type} is registered, and the request named none, so ` +
        `nothing was opened. This server's channels are of type slack. ${this.howChannelsRegister()}`,
    );
  }

  /** For a channels/open that found nothing registered: how this server's
   *  conversations come to be registered with the host, or that they can't. */
  private howChannelsRegister(): string {
    if (!this.grant.has('channels.register')) {
      return "This host hasn't granted this server channels.register, so this server can't register conversations with it.";
    }
    if (!this.toolEnabled('refresh_channels')) {
      return this.registering !== undefined
        ? 'The operator has disabled manual refresh. Wait for automatic registration; if it fails or does not find the conversation, reconnect the host to list again.'
        : 'The operator has disabled manual refresh. Reconnect the host to list conversations again; if registration failed, ask the operator to check Slack access first.';
    }
    if (this.slack.hasAccessPolicy) return 'refresh_channels registers only conversations admitted by this host’s access policy and Slack scopes, within its listing bounds; a deny-all policy registers none. Open one by the id it announces.';
    return `refresh_channels registers the conversations this bot is in${(this.slack.hasAccessPolicy ? this.slack.listsChannelsOnly : this.slack.dmsDisabled) ? ', channels only while direct messages are turned off' : ''}; open one by the id it announces.`;
  }

  /** `published` gets the conversation and thread the post goes to, before
   *  Slack is asked, for explaining a refusal: an incoming message can move
   *  the conversation's thread while the post is under way. */
  private async handlePublish(
    params: ChannelsPublishParams,
    published: Record<string, unknown>,
  ): Promise<ChannelsPublishResult> {
    const parsed = parseMcplChannelId(params.channelId);
    if (!parsed) {
      throw new Error(
        `Nothing was posted: "${params.channelId}" isn't one of this server's channel ids, which look like ` +
          'slack:C0123ABCD.',
      );
    }

    // Extract text from content blocks
    const text = params.content
      .filter((b): b is { type: 'text'; text: string } => b.type === 'text')
      .map((b) => b.text)
      .join('\n');

    if (!text) {
      dbg('handlePublish:skip', { channelId: params.channelId, reason: 'empty-text' });
      return { delivered: false, messageId: undefined };
    }

    // Reply in the thread of the last incoming message the host took from
    // this conversation; top-level when it wasn't threaded.
    const threadTs = this.lastIncomingThreadTs.get(parsed.conversationId);
    Object.assign(published, { channelId: parsed.conversationId, threadTs });
    const result = await this.posting(text, () => this.slack.sendMessage(
      parsed.conversationId,
      text,
      threadTs ? { threadTs } : {},
    ));
    this.stateTracker.recordSent(result.messageId, parsed.conversationId, text);
    this.markOutbound(parsed.conversationId);
    dbg('handlePublish:sent', { channelId: params.channelId, messageId: result.messageId, threadTs });

    return { delivered: true, messageId: result.messageId };
  }

  // ── Rollback ──

  private async handleRollback(params: StateRollbackParams): Promise<StateRollbackResult> {
    if (params.featureSet !== MESSAGING_FEATURE_SET) {
      return {
        checkpoint: params.checkpoint,
        success: false,
        reason: `Feature set '${params.featureSet}' does not support rollback`,
      };
    }

    // This server's rule, not the spec's: rollback deletes the bot's messages
    // and uploaded files, a slack.messaging write, so it runs only while
    // slack.messaging is active on the connection asking. §5.3 keeps it
    // inactive until that connection's initial policy. A refusal leaves the
    // checkpoint in place.
    if (!this.grant.isFeatureSetActive(MESSAGING_FEATURE_SET)) {
      return {
        checkpoint: params.checkpoint,
        success: false,
        reason: `Feature set '${MESSAGING_FEATURE_SET}' is not active on this connection`,
      };
    }

    const toDelete = this.stateTracker.rollback(params.checkpoint);
    if (toDelete === null) {
      return {
        checkpoint: params.checkpoint,
        success: false,
        reason: 'Checkpoint not found',
      };
    }

    // Best-effort delete of sent messages and uploaded files, each counted in
    // its own kind: an upload is its file, then the message that shared it,
    // when Slack's answer named one, and neither delete skips the other. An
    // answer that says the item is already gone counts it as deleted. A post
    // this server can't name counts as a message no delete can reach.
    const sent = { message: 0, file: 0 };
    const deleted = { message: 0, file: 0 };
    let confirmedFileDeletes = 0;
    const admissionCauses: string[] = [];
    /** Each item a delete didn't confirm gone, or that no delete could name,
     *  by kind, id (where known) and conversation, and whether Slack refused
     *  its delete for good. */
    const left: Array<{ kind: 'message' | 'file'; named: string; forGood: boolean; unnamed?: boolean }> = [];
    const attempt = async (
      kind: 'message' | 'file', id: string, channelId: string, gone: string[], remove: () => Promise<void>, sharedFile?: string,
    ) => {
      sent[kind]++;
      try {
        await remove();
        if (kind === 'file') confirmedFileDeletes++;
        deleted[kind]++;
      } catch (err) {
        if (err instanceof SlackAccessDenied || err instanceof SlackScopeEvidenceError || failedAccessAdmission(err)) {
          // "Cleanup was not attempted" is the outcome; the explanation keeps only cause and remedy.
          const why = (explainSlackError(err, { tool: kind === 'file' ? 'delete_file' : 'delete_message', args: { channelId, messageId: id, fileId: id }, toolEnabled: this.toolEnabled }) ?? (err instanceof Error ? err.message : String(err)))
            .replace(/^Nothing was deleted:\s*/, '');
          admissionCauses.push(`Cleanup was not attempted for ${kind} ${id} in ${channelId}: ${why.charAt(0).toUpperCase()}${why.slice(1)}`);
        }
        const refusal = slackRefusal(err);
        if (!failedAccessAdmission(err) && !(err instanceof SlackAccessDenied) && refusal !== undefined && gone.includes(refusal)) {
          deleted[kind]++;
          return;
        }
        // Best-effort otherwise: Slack refused the delete for good; or it was
        // rate-limited, out of this call's time, or failed in a way that
        // leaves it unknown, on the way or by Slack's own failure, and the
        // item may remain. Either way the tracker has dropped it with the
        // branch, so no later rollback tries it again: the reason names it,
        // for the agent, and stderr says why, for an operator.
        const shared = sharedFile ? `, which shared file ${sharedFile}` : '';
        left.push({ kind, named: `${kind} ${id} in ${channelId}${shared}`, forGood: !(err instanceof SlackAccessDenied) && !failedAccessAdmission(err) && refusedForGood(err) });
        console.error(
          `[slack-mcpl] Rollback couldn't delete ${kind} ${id}${shared && `${shared},`} in ${channelId}: ` +
            `${this.slack.hasAccessPolicy ? policyFailureSummary(err) : (err as Error)?.message ?? String(err)}`,
        );
      }
    };
    for (const item of toDelete) {
      if (item.kind === 'file') {
        await attempt('file', item.fileId, item.channelId, FILE_GONE, () => this.slack.deleteFile(item.channelId, item.fileId));
        this.slack.forgetUpload?.(item.fileId);
        const { shareTs } = item;
        if (shareTs) {
          await attempt('message', shareTs, item.channelId, ['message_not_found'],
            () => this.slack.deleteMessage(item.channelId, shareTs), item.fileId);
        }
      } else if (item.messageId === undefined) {
        // A post this server can't name (state.ts): the reason says where it
        // may be, for the agent, and stderr says so, for an operator.
        sent.message++;
        const where = `${item.threadTs ? ` in the thread under message ${item.threadTs}` : ''} in ${item.channelId}`;
        left.push({ kind: 'message', named: `a message${where} whose id this server doesn't know`, forGood: false, unnamed: true });
        console.error(
          `[slack-mcpl] Rollback couldn't delete a message${where}: Slack's answer to the post named none, or the post's ` +
            'outcome is unknown',
        );
      } else {
        const { messageId } = item;
        await attempt('message', messageId, item.channelId, ['message_not_found'],
          () => this.slack.deleteMessage(item.channelId, messageId));
      }
    }

    // What was deleted of each kind, and each item left, when something
    // wasn't; and an upload's comment that may be left, when Slack may have
    // shared the file with it and this server doesn't know the message that
    // did. A known sharing message that's left is named with the rest.
    const counts = (['message', 'file'] as const)
      .filter((kind) => sent[kind] > 0)
      .map((kind) => `${deleted[kind]}/${sent[kind]} ${kind}s`)
      .join(' and ');
    // chat.delete, with a bot token, takes "only messages posted by that bot";
    // whether Slack counts a file's sharing message as one isn't known, hence
    // "may".
    const commentsLeft = toDelete.filter((item): item is UploadedFile => item.kind === 'file' && item.comment && !item.shareTs);
    const ids = "which fetch_history shows, or fetch_thread if the file went into a thread";
    // What the agent can do about an item left, since no rollback tries it
    // again: one whose delete can pass can be deleted by its id, and one
    // Slack refused for good can't be, however often it's asked. A post this
    // server can't name can be deleted by its id, which fetch_history shows,
    // or fetch_thread for a reply. With any of those tools disabled by the
    // operator, a person has to check Slack instead.
    const canDelete = this.toolEnabled('delete_message');
    const canFind = canDelete && this.toolEnabled('fetch_history') && this.toolEnabled('fetch_thread');
    const noticeOnly = 'this server cannot identify it, so do not delete messages based on this notice';
    // Each post separately, with where it went and when this server recorded
    // it. That is the time of the record, not of the send, and two posts can
    // share both, so this does not identify a post either.
    const unnamedChecks = (posts: SentMessage[]): string => {
      const where = (post: SentMessage) =>
        `in ${post.channelId} ${post.threadTs ? `in thread ${post.threadTs}` : 'among top-level messages'}, recorded by this server at ${post.timestamp}`;
      return posts.length === 1
        ? `someone with access must manually check Slack for the possible post ${where(posts[0])}; ${noticeOnly}`
        : `someone with access must manually check Slack for each possible post: ${posts.map(where).join('; ')}; this server cannot identify them, so do not delete messages based on this notice`;
    };
    const mayRemain = left.filter((item) => !item.forGood);
    const refused = left.filter((item) => item.forGood);
    const named = (items: typeof left) => items.map((item) => item.named).join('; ');
    const namedMessageLeft = mayRemain.some((item) => item.kind === 'message' && !item.unnamed);
    const unnamedLeft = mayRemain.some((item) => item.unnamed);
    const remedy = [
      ...(namedMessageLeft ? [(admissionCauses.length ? 'Once the reported cause is resolved (wait before retrying rate limits or temporary failures), ' : '') +
        (canDelete ? 'delete_message can try a message among them again, by its id'
          : 'someone with access can try deleting a message among them again in Slack, by its id')] : []),
      ...(unnamedLeft
        ? [!canFind
          ? unnamedChecks(toDelete.filter((item): item is SentMessage => item.kind === 'message' && item.messageId === undefined))
          : namedMessageLeft
            ? "fetch_history shows the id of one this server doesn't know (fetch_thread, for one in a thread)"
            : 'delete_message can delete one by its id, which fetch_history shows (fetch_thread, for one in a thread)']
        : []),
      ...(mayRemain.some((item) => item.kind === 'file')
        ? ["no tool here deletes a file, and whoever runs this host can delete it with Slack's files.delete, by its id"]
        : []),
    ].join(', and ');
    const notes = [
      ...admissionCauses,
      ...(this.slack.hasAccessPolicy && confirmedFileDeletes > 0
        ? ['A file deletion removes the file from every conversation it is shared in']
        : []),
      ...(left.length > 0
        ? [[
            `Rolled back (${counts} deleted)`,
            ...(mayRemain.length > 0 ? [`May remain: ${named(mayRemain)}. No rollback tries these again: ${remedy}`] : []),
            ...(refused.length > 0 ? [`Slack refused to delete these, and calling again won't change that: ${named(refused)}`] : []),
          ].join('. ')]
        : []),
      ...(!canFind
        ? commentsLeft.map(file =>
          `The comment of uploaded file ${file.fileId} may remain in conversation ${file.channelId}: ` +
          "this server doesn't know the message that shared the file, so no rollback can delete it. " +
          'Someone with access must manually check Slack for the possible post' +
          (file.threadTs ? ` in thread ${file.threadTs}` : ' among top-level messages') + `; ${noticeOnly}`)
        : commentsLeft.length === 1
          ? [`The comment of uploaded file ${commentsLeft[0].fileId} may remain in conversation ${commentsLeft[0].channelId}: ` +
            "this server doesn't know the message that shared the file, so no rollback can delete it. delete_message " +
            `may, by that message's id, ${ids}`]
          : commentsLeft.length > 1
            ? [`The comments of uploaded files ${commentsLeft.map((f) => `${f.fileId} in ${f.channelId}`).join(', ')} may remain: ` +
              "this server doesn't know the messages that shared them, so no rollback can delete them. delete_message " +
              `may, by those messages' ids, ${ids}`]
            : []),
    ];
    return {
      checkpoint: params.checkpoint,
      success: true,
      reason: notes.length > 0 ? notes.map(note => this.slack.hasAccessPolicy ? note.replace(/\.+$/, '') : note).join('. ') : undefined,
    };
  }

  // ── Slack Event Forwarding ──

  private setupSlackForwarding(): void {
    // Optional for embedded legacy adapters; the real adapter applies this only
    // with explicit policy. Delivery still rechecks subscriptions at its turn.
    if (this.slack.hasAccessPolicy) this.slack.setAmbientMessageFilter?.(id => this.isChannelSubscribed(id));
    this.slack.onMessage((msg) => {
      const conn = this.conn;
      if (!conn || !this.mcplEnabled || !this.grant.isFeatureSetActive(MESSAGING_FEATURE_SET)) {
        if ((msg.mentionsBot || msg.isDM) && (!conn || this.mcplEnabled)) {
          const why = conn ? 'slack.messaging is not active' : 'no peer is connected';
          console.error(`[slack-mcpl] Dropped addressed message ${deliveryLocation(msg, this.slack.hasAccessPolicy)} before delivery: ${why}`);
        }
        return;
      }
      if (msg.mentionsBot || msg.isDM) void this.slack.acknowledge(msg.channelId, msg.id);
      const previous = this.forwarding.get(msg.channelId) ?? Promise.resolve();
      const pending = previous.then(() => this.handleSlackMessage(msg, conn)).catch((err) => {
        if (this.slack.hasAccessPolicy && (msg.mentionsBot || msg.isDM)) void this.slack.clearAck(msg.channelId, msg.id);
        if (this.slack.hasAccessPolicy) console.error(`[slack-mcpl] Error forwarding Slack message ${deliveryLocation(msg, true)}:`, policyFailureSummary(err));
        else console.error('[slack-mcpl] Error forwarding Slack message:', err);
      });
      this.forwarding.set(msg.channelId, pending);
      void pending.then(() => {
        if (this.forwarding.get(msg.channelId) === pending) this.forwarding.delete(msg.channelId);
      });
      if (this.slack.hasAccessPolicy) return pending;
    });
  }

  /** Render attachment refs as a text block the agent can act on. Slack
   *  serves url_private behind bot auth, so bytes are fetched on demand via
   *  fetch_attachment when enabled rather than inlined here; otherwise the note marks content unavailable. */
  private attachmentNote(attachments: AttachmentRef[]): string {
    const lines = attachments.map((a) =>
      this.slack.hasAccessPolicy && isPolicyFileRef(a) ? `- ${policyFileNote(a, this.toolEnabled('fetch_attachment'))}` : `- ${nameShown(a.name)} (${mimeShown(a.mimeType ?? '')})${a.isImage ? ' — image' : ''}, ${this.toolEnabled('fetch_attachment') ? 'fetchable via fetch_attachment' : 'attachment URL (content unavailable through this server)'}: ${urlShown(a.path ?? '')}`,
    );
    return `[attachments: ${attachments.length}]\n${lines.join('\n')}`;
  }

  /** Bound the wait for optional context or mandatory final admission. Late
   * results are ignored; an in-flight Slack request may finish. Expired final
   * admission drops delivery. */
  private async deliveryLookup<T>(lookup: Promise<T>, what: string, fallback = 'delivering without it', onGiveUp?: () => void): Promise<T> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    let gaveUp = false;
    try {
      return await Promise.race([
        lookup.catch((err: unknown) => {
          const aborted = (err as Error | undefined)?.name === 'AbortError';
          if (!gaveUp && !(aborted && (onGiveUp || !this.slack.hasAccessPolicy))) {
            console.error(`[slack-mcpl] Couldn't get ${what} (${this.slack.hasAccessPolicy ? policyFailureSummary(err) : (err as Error).message}); ${fallback}`);
          }
          throw err;
        }),
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => {
            gaveUp = true;
            onGiveUp?.();
            console.error(`[slack-mcpl] Gave up on ${what} after 5 s; ${fallback}`);
            reject(new Error(`Gave up on ${what} after 5 s`));
          }, 5000);
        }),
      ]);
    } finally {
      clearTimeout(timer);
    }
  }

  /** The conversation's metadata for a message's note, backscroll and header;
   *  null when Slack can't say, or doesn't within the bound. */
  private lookUpMeta(msg: SlackMessageData) {
    return this.deliveryLookup(this.slack.getConversationMeta(msg.channelId), `the name of conversation ${msg.channelId}`)
      .catch(() => null);
  }

  private async handleSlackMessage(msg: SlackMessageData, conn: McplConnection): Promise<void> {
    const isCurrent = () => (!this.slack.hasAccessPolicy || !this.slack.isStopping) && this.conn === conn && !conn.isClosed && this.mcplEnabled &&
      this.grant.isFeatureSetActive(MESSAGING_FEATURE_SET);
    dbg('handleSlackMessage:enter', {
      msgId: msg.id,
      channelId: msg.channelId,
      authorId: msg.authorId,
      mentionsBot: msg.mentionsBot,
      isDM: msg.isDM,
      current: isCurrent(),
      mcplEnabled: this.mcplEnabled,
    });
    // Admitted direct address (mention or DM) bypasses subscriptions. Ambient
    // messages only flow from subscribed conversations — otherwise every
    // visible channel would pour unbounded noise into context. The wake
    // decision is the host's, via the chat:* tags below.
    const isAddressed = msg.mentionsBot || msg.isDM;
    const releaseAck = () => {
      if (isAddressed) void this.slack.clearAck(msg.channelId, msg.id);
    };
    // Queued work belongs to the peer that received it. When that peer has
    // left, or slack.messaging isn't active, before the message reaches it,
    // the message is dropped; an addressed one says so once on stderr.
    const abandon = () => {
      const stopping = this.slack.hasAccessPolicy && this.slack.isStopping;
      if (!isAddressed && !stopping) return;
      const why = stopping ? 'adapter stopping' : this.conn === conn && !conn.isClosed ? 'slack.messaging is not active' : 'its peer disconnected';
      const recovery = stopping ? '. Slack will not replay it; after restart, recover it in Slack or ask the connected agent to read it back.' : '';
      console.error(`[slack-mcpl] Dropped ${isAddressed ? 'addressed' : 'ambient'} message ${deliveryLocation(msg, this.slack.hasAccessPolicy)} before delivery: ${why}${recovery}`);
      releaseAck();
    };
    // §6.7: a disabled slack.messaging stops its traffic at once — incoming
    // and push alike. False before the initial policy exchange too (§5.3):
    // fail closed until the host's featureSets/update Request is answered.
    if (!isCurrent()) return abandon();

    if (!isAddressed && !this.isChannelSubscribed(msg.channelId)) {
      dbg('handleSlackMessage:drop', { reason: 'ambient-not-subscribed', channelId: msg.channelId });
      return;
    }

    // Fetch context for addressed delivery before any accepted delivery in
    // this conversation for this peer. A rejected delivery can fetch again;
    // an accepted ambient delivery suppresses later initial backscroll.
    // Auto-subscription and the watermark commit only in taken() below.
    if (!this.slack.hasAccessPolicy) this.ensureSubscriptionsLoaded();
    let isFirstInteraction = !this.forwardedWatermark.has(msg.channelId);
    // Legacy optional context shares one metadata lookup. Policy mode uses
    // the final admission result below instead of another name request.
    let meta: Awaited<ReturnType<typeof this.slack.getConversationMeta>> | undefined;
    let backscroll: Awaited<ReturnType<typeof this.slack.fetchHistory>>['messages'] = [];
    let backscrollTruncated = false;
    if (isFirstInteraction && isAddressed) {
      const backscrollAbort = new AbortController();
      this.backscrollAborts.add(backscrollAbort);
      try {
        const res = await this.deliveryLookup(this.slack.fetchHistory(msg.channelId, {
          limit: this.backscrollLimit,
          signal: backscrollAbort.signal,
          latest: msg.id, // never include the triggering message itself
        }), `the backscroll for message ${msg.id} in ${msg.channelId}`,
          this.slack.hasAccessPolicy ? 'omitting optional backscroll; final delivery admission still applies' : undefined,
          () => backscrollAbort.abort());
        backscrollTruncated = res.stopReason === 'page_limit';
        // Always exclude our own user ID. Exclude our bot ID only with
        // bot delivery opted in; unset preserves legacy user-less own posts.
        backscroll = res.messages.filter((m) => m.authorId !== this.slack.botUserId &&
          (!this.slack.botMessages || !this.slack.botId || m.authorBotId !== this.slack.botId));
      } catch (err) {
        // Optional content failure is not itself a delivery failure. Its
        // lasting refusal is ordered evidence at the client boundary, so a
        // transient final check still meets it unless newer evidence won.
        dbg('backscroll:fetch-failed', { channelId: msg.channelId, error: this.slack.hasAccessPolicy ? policyFailureSummary(err) : (err as Error).message });
      } finally {
        this.backscrollAborts.delete(backscrollAbort);
      }
      if (!isCurrent()) return abandon();
      if (!this.slack.hasAccessPolicy && !msg.isDM) {
        meta = await this.lookUpMeta(msg);
        if (!isCurrent()) return abandon();
      }
    }

    let contextChanged: boolean;
    // Policy delivery uses one bounded fresh admission, also supplying the
    // channel label. Transient failure keeps the original event admission;
    // all other failures drop the message.
    if (this.slack.hasAccessPolicy) {
      try {
        meta = await this.deliveryLookup(this.slack.getConversationMeta(msg.channelId, true),
          `delivery admission for message ${msg.id} in ${msg.channelId}`,
          'retaining original admission only for classified transient Slack failures');
        if (meta === undefined || (meta === null && !msg.isDM)) throw new TypeError('Final admission returned no result');
      } catch (err) {
        try {
          this.slack.assertKnownDeliveryAdmission(msg.channelId);
        } catch (veto) { err = veto; }
        if (!isTransientSlackFailure(err)) {
          const root = msg.threadTs && msg.threadTs !== msg.id ? msg.threadTs : undefined;
          console.error(`[slack-mcpl] Dropped message ${deliveryLocation(msg, true)}: delivery admission failed: ` +
            `${policyFailureSummary(err)}. Slack will not replay it; once access allows, recover it with ${root ? `fetch_thread for thread ${root}` : 'fetch_history'}.`);
          releaseAck();
          return;
        }
        console.error(`[slack-mcpl] Delivery admission unavailable for message ${msg.id} in ${msg.channelId}; using original admission`);
      }
      if (!isCurrent()) return abandon();
      contextChanged = this.lastChannelId !== msg.channelId;
    } else {
      // Preserve legacy header snapshot timing across its optional lookup.
      contextChanged = this.lastChannelId !== msg.channelId;
      if (contextChanged && meta === undefined && !msg.isDM) {
        meta = await this.lookUpMeta(msg);
        if (!isCurrent()) return abandon();
      }
    }
    // Read policy delivery-visible state only after final admission settles.
    if (this.slack.hasAccessPolicy) {
      this.ensureSubscriptionsLoaded();
      if (!isAddressed && !this.isChannelSubscribed(msg.channelId)) return;
      isFirstInteraction = !this.forwardedWatermark.has(msg.channelId);
    }

    // Nothing is awaited from here to the send, so what is decided here is
    // what the host is told. An unsubscribe_channel handled by now withholds
    // the note; one handled during the send still stops the subscribe in
    // taken(). In member mode every conversation is subscribed unless muted,
    // and a mention must not undo a mute. Admitted DMs bypass subscriptions, so no
    // subscription note for them — just the backscroll.
    // Disabling either subscription-mutating tool also prevents new mention
    // subscriptions; existing subscriptions and member-channel delivery remain
    // unchanged.
    const autoSubscribe = this.toolEnabled('subscribe_channel') && this.toolEnabled('unsubscribe_channel') &&
      isFirstInteraction && isAddressed && !msg.isDM && !this.opts.subscribeMemberChannels &&
      !this.unsubscribedByAgent.has(msg.channelId) && !this.isChannelSubscribed(msg.channelId);
    const blocks: string[] = [];
    if (autoSubscribe) {
      const where = meta?.name
        ? (this.slack.hasAccessPolicy && meta.policyGroupDm ? `Group DM: ${nameShown(meta.name)}` : channelShown(meta.name))
        : `conversation ${msg.channelId}`;
      blocks.push(
        this.slack.botMessages ? (
          `<system>Auto-subscription to ${where} requested because you were mentioned. Subscription takes effect only after host acceptance. ` +
            `Once subscribed, admitted ambient (non-mention) messages from this conversation are eligible for delivery until you unsubscribe. Delivery requires active slack.messaging, and the host can still reject messages. ` +
            `Admitted mentions and DMs bypass ambient subscriptions. ` +
            (this.grant.has('tools') && this.grant.isFeatureSetActive(SUBSCRIPTIONS_FEATURE_SET)
              ? `To stop ambient delivery from here: unsubscribe_channel("${msg.channelId}").`
              : 'Subscription tools are unavailable under the current host grant. Ask the host to enable slack.subscriptions and tools to stop ambient delivery; retrying without a grant change will not help.') + '</system>'
        ) : (
          (this.slack.hasAccessPolicy ? `<system>Accepting this message will subscribe you to ${where} because you were mentioned (unless muted before acceptance). ` : `<system>Auto-subscribed to ${where} because you were mentioned. `) +
            (this.slack.hasAccessPolicy ? 'Ambient (non-mention) messages from this conversation are eligible for your context, subject to access admission and successful delivery. ' : 'Ambient (non-mention) messages from this conversation will now arrive in your context. ') +
            (this.slack.hasAccessPolicy ? 'Mentions and DMs bypass subscriptions after access admission; delivery can still fail. ' : 'Mentions and DMs always come through regardless of subscriptions. ') +
            `To stop ambient delivery from here: unsubscribe_channel("${msg.channelId}").</system>`
        ),
      );
    }
    if (backscroll.length > 0 || backscrollTruncated) {
      blocks.push(backscrollBlock(backscroll, {
        channelName: meta?.name, isDM: msg.isDM, isGroupDM: this.slack.hasAccessPolicy && meta?.policyGroupDm,
        truncated: backscrollTruncated, policyAttachments: this.slack.hasAccessPolicy,
        attachmentToolEnabled: this.toolEnabled('fetch_attachment'), historyToolDisabled: !this.toolEnabled('fetch_history'),
      }, this.grant.isFeatureSetActive(HISTORY_FEATURE_SET)));
    }
    // Told with the first message the agent gets from here, addressed or not.
    // Counted as told only once the host has taken that message.
    const noteReadOnly = !this.slack.canWrite(msg.channelId) && !this.readOnlyNoted.has(msg.channelId);
    if (noteReadOnly) {
      blocks.push(
        `<system>You cannot write to conversation ${msg.channelId}: it is not on the write allow-list. ` +
          `You can read it; do not try to reply there.</system>`,
      );
    }
    const prefixBlock = blocks.map((b) => `${b}\n`).join('');

    const channelMcplId = mcplChannelId(msg.channelId);
    const channelIsOpen = this.channelManager.isOpen(channelMcplId);
    // A conversation whose name Slack didn't give is named by its ID.
    const conversation = !contextChanged ? undefined : msg.isDM ? 'DM'
      : this.slack.hasAccessPolicy && meta?.policyGroupDm ? `Group DM: ${nameShown(meta.name || msg.channelId)}`
      : meta?.name ? channelShown(meta.name) : msg.channelId;
    const location = locationHeader({
      conversation,
      teamName: contextChanged ? this.slack.teamName : undefined,
      channelId: msg.channelId,
      threadTs: msg.threadTs,
      messageId: msg.id,
    });
    // The context is recorded as the message goes out, so the next message
    // is compared with what this peer was sent last.
    this.lastChannelId = msg.channelId;
    const sourceLabel = this.slack.botMessages && msg.isBot ? '[Slack source: bot]\n' : '';
    const renderedContent = `${prefixBlock}${location}${sourceLabel}${nameShown(msg.authorName)}: ${senderText(msg.cleanContent)}`;

    const contentBlocks: ContentBlock[] = [textContent(renderedContent)];
    if (msg.attachments.length > 0) {
      contentBlocks.push(textContent(this.attachmentNote(msg.attachments)));
    }

    // MCPL RFC-001 event tags — reserved chat:* core, umbrellas included.
    // The host's wake gate routes on these, including opted-in bot messages.
    const eventTags: string[] = (() => {
      const t = new Set<string>();
      if (msg.mentionsBot) t.add('chat:mention');
      if (msg.isDM) { t.add('chat:dm'); t.add('chat:private'); }
      t.add(isAddressed ? 'chat:addressed' : 'chat:ambient');
      t.add(this.slack.botMessages && msg.isBot ? 'chat:from-bot' : 'chat:from-human');
      if (msg.threadTs) t.add('chat:thread');
      for (const a of msg.attachments) {
        t.add(a.isImage ? 'chat:has-image' : 'chat:has-file');
      }
      return [...t];
    })();

    const botIdentity = !this.slack.botMessages || msg.isBot === undefined ? {} : {
      isBot: msg.isBot,
      ...(msg.authorBotId ? { authorBotId: msg.authorBotId } : {}),
    };
    const metadata = {
      ...botIdentity,
      mentionIds: msg.mentionIds,
      mentioned: msg.mentionsBot,
      isMention: msg.mentionsBot,
      isDM: msg.isDM,
      thread_ts: msg.threadTs,
      channel_type: msg.channelType,
      team: msg.teamId,
      rawContent: msg.rawContent ?? msg.content,
      botUserId: this.slack.botUserId ?? undefined,
      ...(msg.attachments.length > 0 ? { attachments: msg.attachments } : {}),
    };

    // The reaction says "received". If the host does not take the message,
    // take the reaction off and commit nothing: the next message from here is
    // still a first interaction, and, if this message's context still stands,
    // the next header names its conversation. Once the host takes the
    // auto-subscribe note, subscribe unless the agent unsubscribed during the
    // send. Record per-peer context only for the connection that took it.
    const notTaken = () => {
      releaseAck();
      if (this.conn === conn && this.lastChannelId === msg.channelId) this.lastChannelId = null;
    };
    const taken = () => {
      if (autoSubscribe && !this.unsubscribedByAgent.has(msg.channelId)) this.subscribe(msg.channelId);
      // Acceptance records what this peer received, even if its grant changed.
      if (this.conn !== conn) return;
      this.lastIncomingThreadTs.set(msg.channelId, msg.threadTs);
      if (isAddressed) {
        if (msg.threadTs) this.lastIncomingRoot.set(msg.channelId, { ts: msg.threadTs, at: clock.now() });
        else this.lastIncomingRoot.delete(msg.channelId);
      }
      this.forwardedWatermark.set(msg.channelId, msg.id);
      if (noteReadOnly) this.readOnlyNoted.add(msg.channelId);
    };

    // If this channel is open, use channels/incoming; otherwise push/event
    if (channelIsOpen) {
      const incomingParams: ChannelsIncomingParams = {
        messages: [{
          channelId: channelMcplId,
          messageId: msg.id,
          threadId: msg.threadTs,
          author: { id: msg.authorId, name: msg.authorName },
          timestamp: msg.timestamp.toISOString(),
          content: contentBlocks,
          metadata,
          tags: eventTags,
        }],
      };

      let res: { results?: Array<{ accepted?: boolean }> } | undefined;
      try {
        res = await conn.sendRequest(method.CHANNELS_INCOMING, incomingParams) as typeof res;
        dbg('handleSlackMessage:sent', { method: 'channels/incoming', channelMcplId });
      } catch (err) {
        console.error(`[slack-mcpl] channels/incoming failed for message ${deliveryLocation(msg, this.slack.hasAccessPolicy)}:`, this.slack.hasAccessPolicy ? hostFailureSummary(err) : (err as Error).message);
        notTaken();
        return;
      }
      if (res?.results?.[0]?.accepted === false) notTaken();
      else taken();
    } else {
      const pushParams: PushEventParams = {
        featureSet: MESSAGING_FEATURE_SET,
        eventId: `slack_msg_${msg.channelId}_${msg.id}`,
        timestamp: msg.timestamp.toISOString(),
        origin: {
          source: 'slack',
          ...botIdentity,
          messageId: msg.id,
          channelId: msg.channelId,
          // The MCPL channel ID, so a host can route and type to a channel it
          // has not opened (zulip-mcp sends the same field).
          mcplChannelId: channelMcplId,
          threadTs: msg.threadTs,
          authorId: msg.authorId,
          authorName: msg.authorName,
          isMention: msg.mentionsBot,
          isDM: msg.isDM,
          team: msg.teamId,
        } as Record<string, unknown>,
        tags: eventTags, // MCPL RFC-001 — the host routes/gates on these
        payload: {
          content: contentBlocks,
        },
      };

      let res: { accepted?: boolean } | undefined;
      try {
        res = await conn.sendRequest(method.PUSH_EVENT, pushParams) as typeof res;
        dbg('handleSlackMessage:sent', { method: 'push/event', channelMcplId });
      } catch (err) {
        console.error(`[slack-mcpl] push/event failed for message ${deliveryLocation(msg, this.slack.hasAccessPolicy)}:`, this.slack.hasAccessPolicy ? hostFailureSummary(err) : (err as Error).message);
        notTaken();
        return;
      }
      if (res?.accepted === false) notTaken();
      else taken();
    }
  }
}
