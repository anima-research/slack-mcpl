import { accessContextMessage } from './access-policy.js';
// Unknown legacy errors retain their text; tagged policy admission failures qualify the outcome.
/**
 * What a failed Slack call means for the call that got it.
 *
 * @slack/web-api reports a refusal from Slack's Web API as "An API error
 * occurred: <code>", which names Slack's code and nothing more: not whether
 * anything happened, which value the code is about, or what to do instead.
 * Legacy explanations are appended after the error's own text. Policy upload
 * errors instead compose a single outcome, residue, cause and remedy. It says what didn't happen, names the value the call was
 * given, and points to the tool that shows real values, or says that only
 * whoever runs this host, or the workspace's admins, can change the answer.
 *
 * Three kinds of error are read, each by the client's own code: Slack's
 * refusals (`slack_webapi_platform_error`, whose `data` is Slack's answer,
 * with the code in `data.error`), a rate limit (`slack_webapi_rate_limited_error`,
 * with Slack's Retry-After as `retryAfter`), and a failure in transit
 * (`slack_webapi_request_error`, or `slack_webapi_http_error` with the HTTP
 * status), which leaves a write's outcome unknown, unless the connection
 * couldn't be made at all, which Node's code on the request error's
 * `original` tells. Six more are this server's own: a request its call's
 * deadline left no time to send (OutOfCallTime), fetch_attachment's download
 * running past its timeout, a listing the token's scopes leave no type to ask
 * for (NoReadableConversations), a failed post of an upload's bytes to Slack's
 * upload server (UploadBytesFailed), an upload whose last step named no file
 * (UploadNotConfirmed), and a post whose answer named no message
 * (PostNotConfirmed). Each refusal code here is one Slack's
 * reference documents for a method these tools call. A refusal whose code
 * isn't in Slack's form, as the client reads a body such as an HTML page, is
 * read as an answer that shows nothing about what Slack did, and so is a
 * TypeError from a write, which the client throws after a 200 it can't read
 * (cannotHaveLanded). Other legacy errors and unlisted codes pass through unchanged, except that
 * a read's failure still says that no messages were returned. Explicit-policy
 * errors may be rewritten into operation-specific guidance.
 */
import { SlackAccessDenied, SlackAccessInputError, SlackScopeEvidenceError } from './access-policy.js';
import { guidance, toolHint } from './tool-guidance.js';
import { ErrorCode } from '@slack/web-api';
import { connectionNeverMade, reactionName, SLACK_FAILED } from './content.js';
import { NOTHING_RETURNED, PARENT_IDS, TS_FORM, authorIdSource, readerIdSources } from './history-read.js';
import {
  CALL_SECONDS,
  NoReadableConversations,
  OutOfCallTime,
  PostNotConfirmed,
  SLACK_CLIENT_OPTIONS,
  UploadBytesFailed,
  UploadNotConfirmed,
  postLeftBy,
  failedRequest,
  failedAccessAdmission,
  fileLeftByUpload,
  retryAfterSeconds,
  slackRefusal,
} from './slack-adapter.js';

/** The call an error came from: a tool's name, or `channels/publish` for the
 *  host's publish, and the arguments it names Slack's objects by. */
export interface SlackCall {
  tool: string;
  toolEnabled?: (name: string) => boolean;
  args: Record<string, unknown>;
}

/** What didn't happen, by the call that failed. */
const NOT_DONE: Record<string, string> = {
  send_message: 'Nothing was posted',
  reply_message: 'Nothing was posted',
  'channels/publish': 'Nothing was posted',
  send_dm: 'Nothing was sent',
  upload_file: 'Nothing was uploaded',
  edit_message: "The message wasn't changed",
  delete_message: 'Nothing was deleted',
  // Rollback's file cleanup, explained like a tool's.
  delete_file: 'Nothing was deleted',
  add_reaction: 'No reaction was added',
  remove_reaction: 'No reaction was removed',
  // A read can fail after its first pages, so its lead is what the caller
  // didn't get.
  fetch_history: NOTHING_RETURNED,
  fetch_thread: NOTHING_RETURNED,
  fetch_attachment: 'Nothing was fetched',
  list_channels: 'Nothing was listed',
  find_user: 'No users were listed',
  refresh_channels: 'Nothing was announced to the host',
};

const POSTS = new Set(['send_message', 'reply_message', 'channels/publish', 'send_dm', 'upload_file']);
/** The requests a write tool makes before its write: the conversation check
 *  under SLACK_DISABLE_DMS, send_dm's opening of the DM, and an upload's first
 *  step, which only gives it somewhere to send the file. A failure of one of
 *  these wrote nothing. Any other request a write tool makes reads as its own
 *  write, so a method missing here costs only a check before trying again,
 *  where one missing from a list of writes would say nothing was written when
 *  something may have been. */
const BEFORE_WRITE = new Set(['conversations.info', 'conversations.members', 'conversations.open', 'files.getUploadURLExternal']);
const WRITES = new Set([...POSTS, 'edit_message', 'delete_message', 'add_reaction', 'remove_reaction']);
/** Tools whose listing pages through Slack inside the call, from the first
 *  page each time, so in a workspace too large to list within Slack's rate
 *  limit, calling again stops near the same page. */
const LISTINGS = new Set(['list_channels', 'find_user', 'refresh_channels']);

const RECALLED = 'The id may be mistyped or remembered rather than copied';
const MESSAGE_IDS =
  "Copy the message's id= from where it arrived, or take it from fetch_history (fetch_thread for a thread's replies)";

/** Slack's answers that the message or thread a call named isn't one. */
const THREAD_REFUSALS = new Set(['thread_not_found', 'message_not_found', 'bad_timestamp']);
/** The read tools, which return nothing when they fail. */
const READS = new Set(['fetch_history', 'fetch_thread']);
/** What each of a workspace's settings that refuse an upload allows, as
 *  Slack's pages for files.getUploadURLExternal and
 *  files.completeUploadExternal describe it. */
const UPLOAD_SETTINGS: Record<string, string> = {
  file_uploads_disabled: "don't allow file uploads",
  file_uploads_except_images_disabled: 'allow only image uploads',
  file_type_not_allowed: "don't allow this type of file",
  file_upload_size_restricted: 'restrict uploads of large files',
};
/** What may still go under a setting, where the setting says what may.
 *  file_type_not_allowed gets nothing, so the text doesn't hint at a way round
 *  the workspace's rule. */
const UPLOAD_SETTING_REMEDIES: Record<string, string> = {
  file_uploads_except_images_disabled: ' An image file may go.',
  file_upload_size_restricted: ' A smaller file may go.',
};

/** Only classified availability failures can reuse earlier delivery evidence.
 * Unknown errors, validation, malformed answers and HTTP 4xx fail closed. */
export function isTransientSlackFailure(err: unknown): boolean {
  const e = err as { code?: unknown; statusCode?: unknown } | null;
  const code = slackRefusal(err);
  return e?.code === ErrorCode.RateLimitedError || e?.code === ErrorCode.RequestError
    || (e?.code === ErrorCode.HTTPError && typeof e.statusCode === 'number' && e.statusCode >= 500 && e.statusCode < 600)
    || (code !== undefined && (SLACK_FAILED.has(code) || code === 'file_update_failed'));
}

/** Keep the missing grant actionable when using permission-oriented wording. */
function policyPermissions(text: string): string {
  return text.replace(/Slack access requires granted scope ['"]?([a-z]+:(?:read|write|history))\b['"]?/g,
    'The required Slack permission $1 is not granted');
}

export function explainSlackError(err: unknown, call: SlackCall): string {
  const enabled = call.toolEnabled ?? (() => true);
  const post = call.tool === 'send_dm' ? postLeftBy(err) : undefined;
  if (post?.policy) {
    // Effect provenance, not the caller's user ID, names the opened DM. This
    // branch covers every unknown post outcome, including malformed answers.
    return post.historyReadable && enabled('fetch_history')
      ? `DM ${post.channelId} was opened: the message may have been sent. Before retrying, check with fetch_history on ${post.channelId}; do not resend if it arrived. If this host does not offer fetch_history, ask the recipient or whoever runs this host to inspect Slack instead.`
      : `DM ${post.channelId} was opened: the message may have been sent. ${post.historyReadable
        ? "This server's operator has disabled the history read that could confirm whether it arrived."
        : "No check available with send_dm's scopes can confirm whether it arrived."} Before retrying, ask the recipient or whoever runs this host to inspect Slack for this message; do not resend until they confirm it is absent.`;
  }
  const left = call.tool === 'upload_file' ? fileLeftByUpload(err) : undefined;
  if (left?.policy) {
    // Compose the outcome/residue once; detail contains only cause and remedy.
    const raw = err instanceof Error ? err.message : String(err);
    const detail = policyPermissions(err instanceof SlackAccessDenied ? raw : explanation(err, call, true) ?? raw)
      .replace(/Try again shortly\.|It wasn't sent, so calling again is safe\./g, 'Inspect residue before retrying this upload.')
      .replace(/^(?:Nothing was (?:uploaded|shared)|Upload did not complete)[:.]?\s*/, '')
      .replace(/^:\s*/, '')
      .replace(/^[a-z]/, initial => initial.toUpperCase());
    const outcome = left.mayHaveShared ? 'Upload outcome is unknown' : 'Upload did not complete';
    return `${outcome}. File ${JSON.stringify(left.fileId)} may remain${left.mayHaveShared ? ' and may have been shared' : ' but was not shared'}. ${detail} ${left.mayHaveShared ? uploadCheck(call, enabled) : ''}${left.mayHaveShared ? 'If inspection confirms the upload succeeded, keep it; do not remove it or upload a duplicate. If it did not succeed, ask whoever runs this host to inspect and remove unwanted residue by ID.' : 'Ask whoever runs this host to inspect and remove that file by ID.'} File deletion removes all its shares. Rollback cleanup still requires current conversation association.`;
  }
  if (err instanceof SlackAccessDenied) {
    // A frozen denial carries its operation context out of band.
    return policyPermissions(accessContextMessage(err) ?? err.message);
  }
  const carried = accessContextMessage(err) ?? (err as { message?: unknown } | null)?.message;
  const text = typeof carried === 'string' ? carried : String(err);
  if (err instanceof SlackAccessInputError && /^(?:(?:Nothing was [a-z]+|No reaction was (?:added|removed)): )?Invalid Slack conversation ID /.test(text)) {
    const contextual = text.startsWith('Invalid Slack conversation ID ') ? `${NOT_DONE[call.tool] ?? 'Nothing was done'}: ${text}` : text;
    return `${contextual}. Correct channelId before retrying.`;
  }
  if (err instanceof SlackAccessInputError && (text.includes('Invalid Slack user ID ') || text.includes('Invalid Slack file ID '))) return text;
  if (err instanceof SlackScopeEvidenceError) {
    // One outcome and one remedy: the adapter's context (such as an opened
    // DM, or find_user's own outcome) and remedy are kept, not repeated.
    const outcome = NOT_DONE[call.tool] ?? 'Nothing was done';
    const hasOutcome = text.startsWith(`${outcome}:`) || /^[^:]{0,120}\b(?:nothing was|no [a-z]+ (?:was|were))\b[^:]*:/i.test(text);
    const remedy = /refresh (?:reported )?permissions|restart/.test(text) ? ''
      : `. Slack scope metadata could not be verified. ${enabled('list_channels') ? 'list_channels can refresh Slack-reported permission evidence. If it remains unavailable, ask' : 'Ask'} whoever runs this host to refresh the permissions or restart.`;
    return `${hasOutcome ? '' : `${outcome}: `}${text}${remedy}`;
  }
  // A read that fails returns nothing, so a failure of one that nothing below
  // explains still says so, unless its own text opens with it, as the read's
  // own refusals do. A write's may have written, so it passes through.
  const unexplained = READS.has(call.tool) && !text.startsWith(NOTHING_RETURNED) ? `${NOTHING_RETURNED}.` : undefined;
  const why = explanation(err, call) ?? unexplained;
  const explained = why && !(accessContextMessage(err) && text.includes(why)) ? `${text}\n\n${accessContextMessage(err) ? oneOutcome(text, why) : why}` : text;
  return explained;
}

/** How to check an uncertain policy upload before retrying, with only an enabled history tool. */
function uploadCheck(call: SlackCall, enabled: (name: string) => boolean): string {
  const parent = typeof call.args.messageId === 'string' && call.args.messageId.trim() ? call.args.messageId : undefined;
  const tool = parent ? 'fetch_thread' : 'fetch_history';
  const where = `conversation ${JSON.stringify(call.args.channelId)}`;
  return enabled(tool)
    ? `Check ${parent ? `fetch_thread for the parent message ${JSON.stringify(parent)}` : 'fetch_history'} in ${where} before retrying to avoid duplicate uploads. If this host does not offer that tool or the history permission is missing, ask whoever runs this host to inspect Slack instead. `
    : `Before retrying, ask whoever runs this host to inspect Slack in ${where} to avoid duplicate uploads. `;
}

/** Policy context already states the outcome; the explanation keeps only its
 *  cause and remedy instead of opening with that outcome a second time. */
function oneOutcome(text: string, why: string): string {
  const outcome = text.slice(0, text.indexOf(': ') + 1);
  const lead = why.slice(0, why.indexOf(': ') + 1);
  // The context's outcome, or a tool's generic one when the context already says nothing was done
  // (send_dm's 'DM D1 was opened, but nothing was posted' vs 'Nothing was sent').
  const generic = Object.values(NOT_DONE).includes(lead.slice(0, -1)) && /\bnothing was\b/i.test(outcome);
  if (!outcome || !lead || (lead !== outcome && !generic)) return why;
  const rest = why.slice(lead.length).trimStart();
  return rest.charAt(0).toUpperCase() + rest.slice(1);
}

function explanation(err: unknown, call: SlackCall, policyUploadDetail = false): string | undefined {
  const enabled = call.toolEnabled ?? (() => true);
  // Interpolated IDs are data, not tool references; pass explicit dependencies for them.
  const hint = (text: string, fallback = '', tools?: string[]) =>
    tools ? (tools.every(enabled) ? text : fallback) : toolHint(text, enabled, fallback);
  const e = err as {
    code?: unknown;
    retryAfter?: number;
    statusCode?: unknown;
    original?: { code?: unknown };
    data?: { needed?: unknown };
  } | null;
  // A value is named exactly as the call was given it, untrimmed. A blank one
  // counts as none given: the text falls back to general wording, and a blank
  // message or thread id passes through as one from a call that named none.
  const given = (key: string): string | undefined => {
    const v = call.args[key];
    return typeof v === 'string' && v.trim() ? v : undefined;
  };
  // An upload's file is shared only at its last step, so a failure there, or
  // of the bytes before it, which may have reached Slack's upload server,
  // leads with what is true of the file by then.
  const unshared = call.tool === 'upload_file' && failedAccessAdmission(err) ? fileLeftByUpload(err) : undefined;
  const sharing = call.tool === 'upload_file' &&
    (failedRequest(err) === 'files.completeUploadExternal' || err instanceof UploadBytesFailed);
  const lead = policyUploadDetail ? '' : unshared ? `Nothing was shared; unshared file ${unshared.fileId} may remain` : fileLeftByUpload(err)?.policy ? 'Upload did not complete' : sharing ? 'Nothing was shared' : NOT_DONE[call.tool] ?? 'Nothing was done';

  // An unshared upload is removed before any retry, not retried at once.
  const tryAgain = unshared ? '' : ' Try again shortly.';
  const channel = given('channelId');
  const conversation = channel ? `conversation ${channel}` : 'the conversation';
  // The message a call names: messageId, or fetch_thread's threadTs.
  const ts = given('messageId') ?? given('threadTs');
  const theMessage = ts ? `message ${ts}` : 'the message';
  // The thread a call reads or posts into: fetch_thread's threadTs, the parent
  // reply_message or upload_file replies under (its messageId), or, for channels/publish, the
  // thread its publish was sent to, which handleRequest passes as threadTs.
  const thread = call.tool === 'reply_message' || call.tool === 'upload_file' ? given('messageId') : given('threadTs');
  const userId = given('userId');
  const theUser = userId ? `user ${userId}` : 'the user given';
  const isWrite = WRITES.has(call.tool);
  // A write's outcome is unknown unless the request that failed is one known
  // to come before the write. An error no request of the client's threw keeps
  // the tool's reading, since then which request failed can't be told.
  const failed = failedRequest(err);
  const mayHaveWritten = isWrite && !failedAccessAdmission(err) && (failed === undefined || !BEFORE_WRITE.has(failed));
  /** For a listing tool: a new call starts over, so a listing too large for
   *  `limit` stops near the same place each time. */
  const startsOver = (limit: string) => LISTINGS.has(call.tool)
    ? ` A new call starts the listing over from the first page, so if the workspace is too large to list within ${limit}, ` +
      'calling again stops near the same place.'
    : '';
  /** Slack's rate limit, with the seconds it asks to wait when it gave them. */
  const rateLimited = (seconds: number | undefined): string =>
    seconds === undefined
      ? `${lead}: Slack is rate-limiting this kind of call for the workspace.${tryAgain}${startsOver("Slack's limit")}`
      : `${lead}: Slack is rate-limiting this kind of call for the workspace, and asks to wait ${seconds} ` +
        `second${seconds === 1 ? '' : 's'} before trying again.${startsOver("Slack's limit")}`;
  const invite = guidance(
    "Someone in that conversation has to invite the bot (in Slack, /invite and the bot's name); until then, " +
    "calling again gets the same answer.", hint("list_channels shows the conversations it's in."));
  /** A write whose outcome is unknown, and how to check it before trying again. */
  const unknown = (cause: string, note = ''): string => {
    if (POSTS.has(call.tool)) {
      // fetch_history leaves out a reply that wasn't also sent to the
      // channel, so a reply is looked for in its thread.
      // Policy mode knows whether this token could read the history at all.
      const left = postLeftBy(err);
      const noGrant = left?.policy && left.historyReadable === false;
      // Without list_channels, send_dm's recorded DM id still lets fetch_history check.
      const dm = !channel && !enabled('list_channels') ? left?.channelId : undefined;
      const where = noGrant
        ? `Slack directly, or ask someone in ${conversation} or whoever runs this host to (this bot lacks the history grant fetch_history needs)`
        : dm
        ? `fetch_history for DM ${dm}`
        : !channel
        ? "the DM's history (list_channels shows its id, and fetch_history its messages)"
        : thread
          ? `fetch_thread for the thread under message ${thread} in ${conversation}`
          : `fetch_history for ${conversation}`;
      const check = hint(where, 'the conversation in Slack (ask someone with access)',
        // The no-grant text names fetch_history, so a threaded post checks it too.
        dm ? ['fetch_history'] : !channel ? ['list_channels', 'fetch_history'] : thread ? ['fetch_thread', ...(noGrant ? ['fetch_history'] : [])] : ['fetch_history']);
      if (call.tool === 'upload_file') {
        if (policyUploadDetail) return `${cause}${note}.`;
        return (
          `${cause}, so whether the file was shared is unknown${note}. Check ${check} before uploading again, so ` +
          "it isn't shared twice."
        );
      }
      // A host can withhold the history tools whatever the grants (policy wording only; unset text is main's).
      const noTools = left?.policy && left.historyReadable !== false
        ? ' If this host does not offer that tool, ask someone in the conversation or whoever runs this host to check instead.' : '';
      return (
        `${cause}, so whether the message was posted is unknown${note}. Check ${check} before posting again, so ` +
        `it isn't posted twice.${check === where ? noTools : ''}`
      );
    }
    // fetch_history leaves out a reply that wasn't also sent to the channel,
    // and only the agent knows whether the message it names is a thread reply.
    const where = "if it's in the channel itself, and fetch_thread does, with its thread's id, if it's a thread reply";
    if (call.tool === 'edit_message') {
      return `${cause}, so whether the edit took is unknown${note}. ${hint(`fetch_history shows ${theMessage} as it is now ${where}.`, 'Ask someone with Slack access to check the message before retrying.', ['fetch_history', 'fetch_thread'])}`;
    }
    if (call.tool === 'delete_message') {
      return (
        `${cause}, so whether ${theMessage} was deleted is unknown${note}. ` +
        hint(`fetch_history shows whether it's still there ${where}. `, 'Ask someone with Slack access to check the message. ') +
        "Deleting it again is safe: once it's gone, Slack answers message_not_found."
      );
    }
    if (call.tool === 'remove_reaction') {
      return `${cause}, so whether the reaction was removed is unknown${note}. Removing it again is safe: ` +
        'if it is already gone, remove_reaction succeeds with "Nothing changed".';
    }
    return (
      `${cause}, so whether the reaction was added is unknown${note}. Adding it again will not duplicate the reaction: if it's there, ` +
      'add_reaction reports success.'
    );
  };

  if (err instanceof UploadNotConfirmed) {
    // Its ID came from the first step; policy rollback still needs provenance
    // and a current admitted association.
    return unknown("Slack's answer to the upload's last step named no file");
  }
  if (err instanceof PostNotConfirmed) {
    // No ID, so a rollback can only say it may remain.
    return unknown("Slack's answer to the post named no message");
  }
  if (err instanceof UploadBytesFailed) {
    const seconds = SLACK_CLIENT_OPTIONS.timeout / 1000;
    const unshared = policyUploadDetail ? '' : "Slack shares a file only at the upload's last step, which wasn't sent";
    if (err.why === 'TimeoutError') {
      // The timeout covers the whole post: the bytes, the answer and its body.
      // The bytes may have reached the server, so this says only that the
      // post didn't finish.
      return (
        `${lead}: the post of the file's bytes to Slack's upload server didn't finish within ${seconds} seconds. ` +
        `${policyUploadDetail ? 'A new call starts a new upload' : `${unshared}, so calling again is safe`}. If it keeps timing out, Slack's upload server or this server's ` +
        `connection to it is too slow for this file within ${seconds} seconds: a smaller file may go through, ` +
        'and whoever runs this host can look into the connection.'
      );
    }
    if (err.why === 'transit') {
      return (
        `${lead}: the connection to Slack's upload server failed. ${unshared ? `${unshared}. ` : ''}Try again shortly. If it keeps ` +
        "failing, whoever runs this host has to check its connection to Slack's upload server."
      );
    }
    return `${lead}: Slack's upload server answered the file's bytes with HTTP ${err.why}. ${unshared ? `${unshared}. ` : ''}Try again shortly.`;
  }
  if (err instanceof OutOfCallTime) {
    // Not sent: a call's request goes out only if its timeout fits
    // (assertRequestFits). Only the reaction tools can also have waited on
    // the automatic ACK's add or removal; every other tool keeps main's text.
    const waited = call.tool === 'add_reaction' || call.tool === 'remove_reaction'
      ? 'waiting behind earlier calls, on requests, or on background coordination'
      : 'waiting behind earlier calls or on its own earlier requests';
    return (
      `${lead}: this server gives each call ${CALL_SECONDS} seconds from when it reaches this server, and this one ` +
      `had used ${err.usedSeconds} of them, ${waited}, so too ` +
      // Its own request wasn't sent, but an upload's earlier bytes may have
      // left a file, which is removed before any retry (explainSlackError).
      `few were left to send this request to Slack. It wasn't sent${unshared ? '.' : ', so calling again is safe.'}` +
      startsOver(`a call's ${CALL_SECONDS} seconds`)
    );
  }
  if (err instanceof NoReadableConversations) {
    // Not sent: Slack refuses a listing for a type whose read scope the token
    // lacks, and the scopes Slack last reported read none of them. Its message,
    // which the answer opens with, names the read scopes.
    return (
      `${lead}: Slack lists each kind of conversation only for a token with that kind's read scope. Calling ` +
      "again won't change that: whoever runs this host has to add one of those scopes to the app's bot token " +
      'scopes and reinstall the app to the workspace.'
    );
  }
  if (call.tool === 'fetch_attachment' && (err as { name?: unknown } | null)?.name === 'TimeoutError') {
    // The download's own timeout, the client's, set where fetch_attachment
    // starts it: AbortSignal.timeout rejects with a TimeoutError.
    const seconds = SLACK_CLIENT_OPTIONS.timeout / 1000;
    return (
      `${lead}: Slack's file host didn't finish sending the file within ${seconds} seconds. Fetching changes ` +
      `nothing, so calling again is safe. If it keeps timing out, Slack's file host or this server's ` +
      `connection to it is too slow to send this file within ${seconds} seconds.`
    );
  }
  if (e?.code === ErrorCode.RateLimitedError) {
    // The client throws this only with Slack's Retry-After, in seconds, which
    // are given as for a ratelimited refusal (retryAfterSeconds).
    return rateLimited(retryAfterSeconds(err));
  }
  if (e?.code === ErrorCode.RequestError && connectionNeverMade(e.original?.code)) {
    return (
      `${lead}: Slack couldn't be reached.${tryAgain} If it keeps failing, whoever runs this host has ` +
      'to check its connection to Slack.'
    );
  }
  if (e?.code === ErrorCode.RequestError || e?.code === ErrorCode.HTTPError) {
    const cause = e.code === ErrorCode.HTTPError
      ? `Slack answered with HTTP ${e.statusCode}`
      : `Slack went ${SLACK_CLIENT_OPTIONS.timeout / 1000} seconds without answering, or the connection to it failed`;
    return mayHaveWritten ? unknown(cause) : `${lead}: ${cause}.${tryAgain}`;
  }
  if (err instanceof TypeError && mayHaveWritten) {
    // The client throws one after a 200 whose answer isn't in Slack's shape,
    // so cannotHaveLanded keeps such a write possibly done.
    return unknown("Slack's answer, if one came, couldn't be read");
  }
  const code = slackRefusal(err);
  // An answer the client reads as a refusal but whose code isn't in Slack's
  // form, such as an HTML page, shows nothing about what Slack did.
  if (code === undefined && e?.code === ErrorCode.PlatformError) {
    const cause = "Slack answered in a form this server can't read";
    return mayHaveWritten
      ? unknown(cause)
      : `${lead}: ${cause}.${tryAgain} If it keeps failing, whoever runs this host has to check its ` +
          'connection to Slack.';
  }
  if (code === undefined) return !policyUploadDetail && isWrite && failedAccessAdmission(err) ? `${lead}: access could not be verified; no write was attempted. Check the reported cause before retrying.` : undefined;
  const parent = call.tool === 'reply_message' || call.tool === 'fetch_thread' || call.tool === 'upload_file';
  const messageIds = hint(parent ? PARENT_IDS : MESSAGE_IDS, parent
    ? `Copy a reply's thread=, or a message's own id= when it shows no thread=${readerIdSources(enabled, true)}`
    : `Copy the message's own id= from where it arrived, or its messageId from the original sending tool's result when that result has one${readerIdSources(enabled, false)}`);

  // channels/publish names no message or thread itself: this server replies in
  // the thread of the last message from the conversation that the host took
  // (set in taken()), as recorded before the post. Without one, Slack
  // refused nothing a call named, so there's nothing true to add. Another
  // publish goes to the same thread until the host takes a new message from
  // the conversation, or a new connection clears the record (serve()), so the
  // text says where one would go now rather than how long that lasts.
  if (call.tool === 'channels/publish' && THREAD_REFUSALS.has(code)) {
    return thread
      ? guidance(`${lead}: this server replies in the thread of the last message from a conversation that reached you. ` +
          `Here that was the thread under message ${thread} in ${conversation}, and Slack refused it. ` +
          `Another publish to ${conversation} now would go to the same thread.`,
          enabled('send_message') && enabled('reply_message')
            ? 'send_message posts in the conversation itself, and reply_message under a message you choose.'
            : enabled('send_message') ? 'send_message posts in the conversation itself.'
              : enabled('reply_message') ? 'reply_message posts under a message you choose.'
                : 'Someone with Slack access can post in the intended conversation or thread.')
      : undefined;
  }

  if (isTransientSlackFailure(err) && ['internal_error', 'fatal_error', 'service_unavailable', 'file_update_failed'].includes(code)) {
    if (!mayHaveWritten) return `${lead}: Slack failed while handling the call.${tryAgain}`;
    return unknown('Slack failed while handling the call',
      code === 'internal_error' || code === 'fatal_error' ? ' (Slack says part of a call can take effect before this error)' : '');
  }

  switch (code) {
    case 'channel_not_found':
      return guidance(
        `${lead}: Slack doesn't know ${conversation}, or this bot can't see it. ${RECALLED}, or it's a ` +
        "private conversation this bot isn't in.", hint('list_channels shows the conversations this bot can use, with their ids.', 'Copy channelId from an incoming channel message, or ask someone with Slack access for a channel ID this bot can use.')
      );
    case 'invalid_channel_id':
      return guidance(
        `${lead}: ${channel ?? 'the conversation given'} isn't a Slack conversation id. ${RECALLED}.`,
        hint('list_channels shows the conversations this bot can use, with their ids.', 'Copy channelId from an incoming channel message, or ask someone with Slack access for a channel ID this bot can use.')
      );
    case 'not_in_channel':
      if (failedAccessAdmission(err)) {
        return `${lead}: Slack could not confirm this bot's membership in ${conversation}. Ask someone in that conversation to re-invite the bot; extra posting permissions do not satisfy policy admission.`;
      }
      if (call.tool === 'upload_file') {
        return `${lead}: this bot isn't a member of ${conversation}, so Slack didn't let it share the file there. ${invite}`;
      }
      return POSTS.has(call.tool)
        ? `${lead}: this bot isn't a member of ${conversation}, so Slack didn't let it post there. ${invite} ` +
            'For a public channel, whoever runs this host can instead grant the Slack app the chat:write.public ' +
            "scope, which lets it post in channels it hasn't joined."
        : `${lead}: this bot isn't a member of ${conversation}, so Slack didn't let it ` +
            `${isWrite ? 'do that' : 'read'} there. ${invite}`;
    case 'is_archived':
      return (
        `${lead}: ${conversation} is archived, so nothing can be posted or changed there. Calling again ` +
        "won't change that unless someone in the workspace unarchives it."
      );
    case 'is_inactive':
      return (
        `${lead}: ${conversation} is archived, frozen or deleted, so nothing can be changed there, and calling ` +
        "again won't change that."
      );
    // A call that named no message or thread can't have named a wrong one.
    case 'message_not_found':
      if (!ts) return undefined;
      return (
        `${lead}: Slack has no message ${ts} in ${conversation}. ${RECALLED}, or the message was deleted or is ` +
        `in another conversation. ${messageIds}, with the conversation it's in.`
      );
    case 'bad_timestamp':
      if (!ts) return undefined;
      return `${lead}: ${ts} isn't a message id, ${TS_FORM}. ${messageIds}.`;
    case 'thread_not_found':
      if (!thread) return undefined;
      return `${lead}: Slack has no thread under message ${thread} in ${conversation}. ${RECALLED}. ${hint(PARENT_IDS, `Copy thread= from a reply, or id= from the parent message${readerIdSources(enabled, true)}`)}.`;
    case 'invalid_ts_latest':
    case 'invalid_ts_oldest': {
      const bound = code === 'invalid_ts_latest' ? 'latest' : 'oldest';
      const value = given(bound);
      return (
        `${lead}: ${bound}${value ? ` ${value}` : ''} isn't a message id, ${TS_FORM}. Take one from ` +
        hint("fetch_history's ids, or from a message's id=.", `a message's id=${readerIdSources(enabled, false)}.`)
      );
    }
    case 'cant_update_message':
    case 'cant_delete_message':
      return (
        `${lead}: this bot can ${code === 'cant_update_message' ? 'edit' : 'delete'} only messages it posted, ` +
        `and ${theMessage} in ${conversation} isn't one of them. Calling again won't change that.`
      );
    case 'edit_window_closed':
      return guidance(
        `${lead}: this workspace doesn't allow editing a message this old, and calling again won't change that.`,
        enabled('send_message') && enabled('reply_message')
          ? 'To correct it, post a new message, or use reply_message with its id to put the correction under it.'
          : enabled('send_message') ? 'To correct it, post a new message with send_message.'
            : enabled('reply_message') ? 'To correct it, use reply_message with its id to put the correction under it.'
              : 'Someone with Slack access can post a correction.',
      );
    case 'msg_too_long':
      return call.tool === 'edit_message'
        ? `${lead}: Slack takes at most 4,000 characters of text in an edit, and this text is longer. Shorten ` +
            hint('it, or edit in a shorter version and post the rest with reply_message.', 'it.')
        : `${lead}: Slack refused the text as too long. Split it into shorter messages and send them in order.`;
    case 'no_reaction':
      // For direct adapter callers; the server maps no_reaction to success.
      return call.tool === 'remove_reaction'
        ? `${lead}: this bot has no such reaction on that message. Only this bot's own reactions can be removed.`
        : undefined;
    case 'invalid_name': {
      const emoji = given('emoji');
      // Slack judged the name the reaction tool sent: the one given, with every colon
      // removed. A colon between other characters, as in a skin tone, means
      // the name Slack judged isn't one anyone chose.
      const sent = emoji === undefined ? undefined : reactionName(emoji);
      const inside = emoji !== undefined && /[^:\s]:+[^:\s]/.test(emoji);
      const named = sent === undefined
        ? 'by the name given'
        : sent === emoji
          ? `named "${emoji}"`
          : `named "${sent}", the name this server sent for "${emoji}"`;
      return (
        `${lead}: this workspace has no emoji ${named}.` +
        (inside
          ? " This server removes every colon from a name, so a name with a colon inside, such as a skin tone's, " +
            `can't be ${call.tool === 'remove_reaction' ? 'removed' : 'added'} here. Pass a name Slack's emoji picker shows, such as thumbsup, white_check_mark or eyes.`
          : " Pass a name Slack's emoji picker shows, such as thumbsup, white_check_mark or eyes" +
            (call.tool === 'remove_reaction' ? '.' : '; a custom emoji has to be added to the workspace first.'))
      );
    }
    case 'restricted_action_thread_only_channel':
      return call.tool === 'upload_file'
        ? `${lead}: ${conversation} takes messages only as thread replies. Pass messageId, the id of the message ` +
          'whose thread the file goes in.'
        : guidance(`${lead}: ${conversation} takes messages only as thread replies.`, hint("Use reply_message with the id of the message you're answering.", "Someone with Slack access can reply in the thread."));
    case 'restricted_action_non_threadable_channel':
      return call.tool === 'upload_file'
        ? `${lead}: ${conversation} doesn't take thread replies. Upload without messageId instead.`
        : guidance(`${lead}: ${conversation} doesn't take thread replies.`, hint('Post with send_message instead.', 'Someone with Slack access can post in the conversation.'));
    case 'restricted_action':
    case 'restricted_action_read_only_channel':
    case 'restricted_action_thread_locked':
    case 'thread_locked':
    case 'ekm_access_denied': {
      const detail =
        code === 'restricted_action'
          ? 'a workspace setting stops this bot from doing this'
          : code === 'restricted_action_read_only_channel'
            ? `${conversation} is read-only`
            : code === 'ekm_access_denied'
              ? "the workspace's admins have turned this off there"
              : 'the thread is locked';
      return (
        `${lead}: Slack refused it under the workspace's settings: ${detail}. Calling again won't change that; ` +
        "only the workspace's admins can."
      );
    }
    case 'missing_scope': {
      const needed = typeof e?.data?.needed === 'string' && e.data.needed ? e.data.needed : undefined;
      return (
        `${lead}: this bot's Slack app hasn't been granted the scope this call needs` +
        `${needed ? ` (Slack names ${needed})` : ''}, so Slack refused it. Calling again won't change that: ` +
        `whoever runs this host has to add ${needed ? 'it' : 'the scope'} to the app's bot token scopes and ` +
        'reinstall the app to the workspace.'
      );
    }
    case 'invalid_auth':
    case 'not_authed':
    case 'account_inactive':
    case 'token_revoked':
    case 'token_expired':
      return (
        `${lead}: Slack doesn't accept this server's bot token, so it refused the call. Every Slack tool here ` +
        "fails the same way until whoever runs this host fixes the token or the app's installation; calling " +
        "again won't help."
      );
    case 'request_timeout':
      // Slack: the POST data was either missing or truncated.
      return `${lead}: Slack didn't receive the whole request, so it didn't act on it.${tryAgain}`;
    case 'ratelimited':
      // A rate limit in the body of a 200, which the client never waits out,
      // with Slack's seconds when a Retry-After came with it.
      return rateLimited(retryAfterSeconds(err));
    case 'file_not_found':
      // files.completeUploadExternal's: "Could not find the file from the
      // upload ticket."
      return call.tool === 'upload_file'
        ? `${lead}: Slack couldn't find the file this upload's first step set up. Calling again starts a new upload.`
        : ['fetch_attachment', 'delete_file'].includes(call.tool)
          ? `${lead}: Slack could not find file ${given('fileId') ?? 'given'}, or this bot cannot access it. Check a current file reference before retrying.`
          : undefined;
    // A workspace's refusals of an upload, which last until its admins change
    // them (R1-2). files.getUploadURLExternal documents all five, and
    // files.completeUploadExternal the two about file types.
    case 'file_uploads_disabled':
    case 'file_uploads_except_images_disabled':
    case 'file_type_not_allowed':
    case 'file_upload_size_restricted':
      return call.tool === 'upload_file'
        ? `${lead}: this workspace's settings ${UPLOAD_SETTINGS[code]} (${code}). Calling again won't change that; ` +
            `the workspace's admins can.${UPLOAD_SETTING_REMEDIES[code] ?? ''}`
        : undefined;
    case 'storage_limit_reached':
      return call.tool === 'upload_file'
        ? `${lead}: this workspace has reached its file storage limit (${code}). Calling again won't change that; ` +
            "the workspace's admins can."
        : undefined;
    case 'user_not_found':
      return guidance(
        `${lead}: Slack has no user ${userId ?? 'by the id given'}. ${RECALLED}.`, hint("find_user returns each person's userId.", "Copy a uid: from a mention." + authorIdSource(enabled))
      );
    case 'user_not_visible':
      return (
        `${lead}: this bot isn't allowed to see ${theUser}, so it can't open a DM with them. Calling again ` +
        "won't change that."
      );
  }
  // Unknown upload-ticket refusals keep main's original text in legacy mode.
  if (!policyUploadDetail && isWrite && failedAccessAdmission(err)) return `${lead}: access could not be verified; no write was attempted. Check the reported cause before retrying.`;
  return undefined;
}
