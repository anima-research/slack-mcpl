/**
 * Shared test harness: the real `SlackMcplServer` over an in-memory stream pair
 * with a fake Slack, driven the way an MCPL host would drive it.
 */

import http from 'node:http';
import { PassThrough } from 'node:stream';
import { McplConnection, method, type JsonRpcRequest } from '@animalabs/mcpl-core';
import { SlackAdapter, type SlackSocketLike, type SlackWebLike } from '../src/slack-adapter.js';
import { SlackMcplServer } from '../src/server.js';

/** The full capability set slack-mcpl's manifest declares (§6.2 paths). */
export const FULL_GRANT = [
  'tools',
  'channels.register',
  'channels.lifecycle',
  'channels.publish',
  'channels.incoming',
  'pushEvents',
];

interface FakeSocket extends SlackSocketLike {
  /** Simulate an incoming Socket Mode message event, then wait 20 ms: long
   *  enough for a delivery that waits on nothing, not for one held behind a
   *  lookup. */
  emitMessage(event: Record<string, unknown>): Promise<void>;
}

function fakeSocket(): FakeSocket {
  let handler: ((args: { event: any; ack: () => Promise<void> }) => void) | null = null;
  return {
    on(evt, h) {
      if (evt === 'message') handler = h as any;
    },
    async start() {},
    async disconnect() {},
    async emitMessage(event) {
      if (!handler) throw new Error('no message handler registered');
      handler({ event, ack: async () => {} });
      // The adapter prepares the event and delivers it on its conversation's
      // chain, which nothing here awaits; give that 20 ms before the caller
      // asserts.
      await new Promise((r) => setTimeout(r, 20));
    },
  };
}

/** What an upload URL was sent: the request's method and headers, and its
 *  bytes. */
export interface UploadPost {
  method: string | undefined;
  headers: http.IncomingHttpHeaders;
  bytes: Buffer;
}

/** A local endpoint that takes an upload's bytes, as the upload URL Slack
 *  gives does, for the fake Web API's uploads. It's started on first use and
 *  doesn't hold the process open. `bytes` holds what each file's URL was sent,
 *  by file ID, and `posts` the whole request. */
let byteEndpoint: Promise<{ url: string; bytes: Map<string, Buffer>; posts: Map<string, UploadPost> }> | undefined;
export function uploadEndpoint(): Promise<{ url: string; bytes: Map<string, Buffer>; posts: Map<string, UploadPost> }> {
  byteEndpoint ??= new Promise((resolve) => {
    const bytes = new Map<string, Buffer>();
    const posts = new Map<string, UploadPost>();
    const server = http.createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (chunk: Buffer) => chunks.push(chunk));
      req.on('end', () => {
        const body = Buffer.concat(chunks);
        const id = (req.url ?? '').split('/').pop() ?? '';
        bytes.set(id, body);
        posts.set(id, { method: req.method, headers: req.headers, bytes: body });
        res.writeHead(200, { 'content-type': 'text/plain' });
        res.end(`OK - ${body.length}`);
      });
    });
    server.listen(0, '127.0.0.1', () => {
      server.unref();
      resolve({ url: `http://127.0.0.1:${(server.address() as { port: number }).port}/upload`, bytes, posts });
    });
  });
  return byteEndpoint;
}

/** A `slackApiUrl` whose every answer is an HTTP 200 whose body isn't JSON,
 *  by default a proxy's page, which the client reads as a refusal whose code
 *  is the body itself. It closes when the test ends. */
export async function nonJsonSlackApiUrl(
  t: { after(fn: () => void): void },
  body = '<html>Bad gateway</html>',
): Promise<string> {
  const page = http.createServer((req, res) => {
    req.resume();
    req.on('end', () => { res.writeHead(200, { 'content-type': 'text/html' }); res.end(body); });
  });
  await new Promise<void>((resolve) => page.listen(0, '127.0.0.1', () => resolve()));
  t.after(() => { page.closeAllConnections(); page.close(); });
  return `http://127.0.0.1:${(page.address() as { port: number }).port}/api/`;
}

function fakeWeb(
  posts: unknown[], reactions: string[], uploads: unknown[], deletedMessages: unknown[], deletedFiles: string[], uploadsBegun: unknown[],
  reads: string[], statuses: string[], historyCalls: HistoryCall[],
  dms: Array<{ id: string; user: string }> = [],
  displayNames: Record<string, string> = {},
  channelName = 'general',
  historyMessages: Array<Record<string, unknown>> = [],
): SlackWebLike {
  let started = 0;
  return {
    assistant: { threads: { async setStatus({ channel_id, thread_ts, status }) {
      statuses.push(`${channel_id}:${thread_ts}:${status}`);
      return {};
    } } },
    auth: {
      async test() {
        return {};
      },
    },
    conversations: {
      async list() {
        return {
          channels: [
            { id: 'C1', name: channelName, is_member: true, is_im: false, is_mpim: false },
            ...dms.map((dm) => ({ id: dm.id, user: dm.user, is_im: true, is_mpim: false })),
          ],
        };
      },
      async info({ channel }) {
        return { channel: { id: channel, name: channelName, is_member: true, is_im: false, is_mpim: false } };
      },
      async open() {
        return { channel: { id: 'D1' } };
      },
      async history({ channel, limit, cursor, latest, oldest, inclusive }) {
        historyCalls.push({ channel, limit, latest });
        reads.push(`history:${channel}`);
        // Page as Slack does, so a read that under-asks or stops early shows.
        const all = historyMessages.filter((m) =>
          (!m.thread_ts || m.thread_ts === m.ts) &&
          (!latest || (inclusive ? Number(m.ts) <= Number(latest) : Number(m.ts) < Number(latest))) &&
          (!oldest || (inclusive ? Number(m.ts) >= Number(oldest) : Number(m.ts) > Number(oldest)))
        ).sort((a, b) => Number(b.ts) - Number(a.ts));
        const start = Number(cursor) || 0;
        const end = start + (typeof limit === 'number' ? limit : 100);
        return { messages: all.slice(start, end), ...(end < all.length ? { has_more: true, response_metadata: { next_cursor: String(end) } } : {}) };
      },
      async replies({ channel, ts }) {
        reads.push(`replies:${channel}:${ts}`);
        return { messages: historyMessages.filter((m) => m.ts === ts || m.thread_ts === ts) };
      },
    },
    chat: {
      async postMessage(args) {
        posts.push(args);
        return { ts: `100.${posts.length}` };
      },
      async update() {
        return {};
      },
      async delete(args) {
        deletedMessages.push(args);
        return {};
      },
    },
    reactions: {
      async add({ channel, timestamp, name }) {
        reactions.push(`add:${channel}:${timestamp}:${name}`);
        return {};
      },
      async remove({ channel, timestamp, name }) {
        reactions.push(`remove:${channel}:${timestamp}:${name}`);
        return {};
      },
    },
    files: {
      async getUploadURLExternal(args) {
        uploadsBegun.push(args);
        const { url } = await uploadEndpoint();
        const id = `F${++started}`;
        return { upload_url: `${url}/${id}`, file_id: id };
      },
      // Each upload is shared by a message of its own, 900.<n>. One titled
      // "refused" is refused, as Slack refuses to share where the bot isn't,
      // and one titled "unconfirmed" is answered without its file.
      async completeUploadExternal(args) {
        const [{ id, title }] = args.files as Array<{ id: string; title: string }>;
        if (title === 'refused') {
          throw Object.assign(new Error('An API error occurred: not_in_channel'), {
            code: 'slack_webapi_platform_error', data: { ok: false, error: 'not_in_channel' },
          });
        }
        if (title === 'unconfirmed') return { files: [] };
        uploads.push(args);
        return { files: [{ id, shares: { public: { [args.channel_id as string]: [{ ts: `900.${uploads.length}` }] } } }] };
      },
      async delete({ file }: { file: string }) {
        deletedFiles.push(file);
        return {};
      },
    },
    users: {
      async info({ user }) {
        return { user: { profile: { display_name: displayNames[user] ?? user }, real_name: user, name: user } };
      },
      async list() {
        return { members: [] };
      },
    },
  };
}

export interface HistoryCall {
  channel: unknown;
  limit: unknown;
  latest: unknown;
}

export interface HarnessOptions {
  sendChannels?: string[];
  disableDms?: boolean;
  ackReaction?: string;
  subscribeMemberChannels?: boolean;
  backscrollLimit?: number;
  /** Server class to build; freshServerModule() gives one whose
   *  SLACK_BACKSCROLL_LIMIT fallback has not been read in this process. */
  Server?: typeof SlackMcplServer;
  /** What the host answers to push/event (default true). */
  pushAccepted?: boolean;
  /** DMs conversations.list returns besides C1. */
  dms?: Array<{ id: string; user: string }>;
  /** Display names users.info gives, by user ID; any other user's is its ID. */
  displayNames?: Record<string, string>;
  /** The name conversations.info and conversations.list give C1 (default general). */
  channelName?: string;
  /** Messages, as Slack gives them: conversations.history gives those that aren't replies, conversations.replies a thread's root and its replies (default none). */
  historyMessages?: Array<Record<string, unknown>>;
  /** The bot token's scopes, as auth.test would report them (default unknown). */
  scopes?: string[];
}

export interface Harness {
  server: SlackMcplServer;
  socket: FakeSocket;
  host: McplConnection;
  hostSaw: JsonRpcRequest[];
  /** chat.postMessage calls that reached Slack. */
  posts: unknown[];
  /** reactions.add / reactions.remove calls, as `add:<channel>:<ts>:<name>`. */
  reactions: string[];
  /** conversations.history / conversations.replies calls, as
   *  `history:<channel>` and `replies:<channel>:<ts>`. */
  reads: string[];
  /** assistant.threads.setStatus calls: channel:thread:status. */
  statuses: string[];
  /** Exact conversations.history arguments received by Slack. */
  historyCalls: HistoryCall[];
  /** files.completeUploadExternal's calls, each a shared upload. */
  uploads: unknown[];
  /** files.getUploadURLExternal's calls, each an upload's first step. */
  uploadsBegun: unknown[];
  deletedMessages: unknown[];
  deletedFiles: string[];
  served: Promise<void>;
  close(): Promise<void>;
}

/** A Slack adapter over a fake Socket Mode client and a fake Web API. */
export function fakeSlack(opts: HarnessOptions = {}) {
  const socket = fakeSocket();
  const posts: unknown[] = [];
  const reactions: string[] = [];
  const reads: string[] = [];
  const statuses: string[] = [];
  const historyCalls: HistoryCall[] = [];
  const uploads: unknown[] = [];
  const uploadsBegun: unknown[] = [];
  const deletedMessages: unknown[] = [];
  const deletedFiles: string[] = [];
  const slack = new SlackAdapter(
    fakeWeb(posts, reactions, uploads, deletedMessages, deletedFiles, uploadsBegun, reads, statuses, historyCalls, opts.dms, opts.displayNames, opts.channelName, opts.historyMessages), socket, 'UBOT', 'acme',
    undefined, opts.sendChannels, opts.disableDms, opts.ackReaction, opts.scopes,
  );
  return { slack, socket, posts, reactions, reads, statuses, historyCalls, uploads, uploadsBegun, deletedMessages, deletedFiles };
}

/** Answer the server's requests on `host` as an MCPL host would; returns the
 *  requests it saw. */
export function answerAsHost(host: McplConnection, opts: HarnessOptions = {}): JsonRpcRequest[] {
  const hostSaw: JsonRpcRequest[] = [];
  host.on('request', (req) => {
    hostSaw.push(req);
    switch (req.method) {
      case method.CHANNELS_REGISTER: {
        const p = req.params as { channels: { id: string }[] };
        host.sendResponse(req.id, { results: p.channels.map((c) => ({ id: c.id, accepted: true })) });
        break;
      }
      case method.CHANNELS_INCOMING: {
        const p = req.params as { messages: { messageId: string }[] };
        host.sendResponse(req.id, { results: p.messages.map((m) => ({ messageId: m.messageId, accepted: true })) });
        break;
      }
      case method.PUSH_EVENT:
        host.sendResponse(req.id, { accepted: opts.pushAccepted ?? true });
        break;
      default:
        host.sendError(req.id, -32601, `unexpected ${req.method}`);
    }
  });
  return hostSaw;
}

/** A host connected to `server` over an in-memory stream pair, the server
 *  serving it. */
export function connectHost(server: SlackMcplServer, opts: HarnessOptions = {}) {
  const toServer = new PassThrough();
  const toHost = new PassThrough();
  const serverConn = McplConnection.fromStreams(toServer, toHost);
  const host = McplConnection.fromStreams(toHost, toServer);
  const hostSaw = answerAsHost(host, opts);
  const served = server.serve(serverConn);
  return {
    host,
    /** The server's end, for a test to hear what reaches it. */
    serverConn,
    hostSaw,
    served,
    async close() {
      toServer.end();
      await served;
      host.close();
    },
  };
}

let serverModuleInstance = 0;
/** A separate server module instance, so its process-wide
 *  SLACK_BACKSCROLL_LIMIT fallback is read afresh. */
export function freshServerModule(): Promise<typeof import('../src/server.js')> {
  return import(`../src/server.js?backscroll-limit-test=${serverModuleInstance++}`);
}

export function harness(opts: HarnessOptions = {}): Harness {
  const { slack, socket, posts, reactions, reads, statuses, historyCalls, uploads, uploadsBegun, deletedMessages, deletedFiles } = fakeSlack(opts);
  const Server = opts.Server ?? SlackMcplServer;
  const server = new Server(slack, { subscribeMemberChannels: opts.subscribeMemberChannels, backscrollLimit: opts.backscrollLimit });
  const { host, hostSaw, served, close } = connectHost(server, opts);
  return { server, socket, host, hostSaw, posts, reactions, reads, statuses, historyCalls, uploads, uploadsBegun, deletedMessages, deletedFiles, served, close };
}

export async function initialize(h: { host: McplConnection }, mcpl: boolean) {
  const result = (await h.host.sendRequest(method.INITIALIZE, {
    protocolVersion: '2024-11-05',
    capabilities: mcpl ? { experimental: { mcpl: { version: '0.5' } } } : {},
    clientInfo: { name: 'test-host', version: '0' },
  })) as { capabilities: Record<string, unknown> };
  h.host.sendNotification('notifications/initialized');
  return result;
}

/** Poll until `predicate` holds — registration/delivery is real async work. */
export async function until(predicate: () => boolean, what: string, ms = 2000): Promise<void> {
  const deadline = performance.now() + ms;
  while (!predicate()) {
    if (performance.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 5));
  }
}

export const MENTION_EVENT = {
  type: 'message',
  channel: 'C1',
  user: 'U2',
  text: '<@UBOT> hello',
  ts: '111.1',
};

