# slack-mcpl

Standalone Slack MCPL server: connects a Slack workspace (channels, private
channels, DMs, group DMs) to an MCPL host as a first-class channel surface.
Sibling of [discord-mcpl](../discord-mcpl), built on
[`@connectome/mcpl-core`](../mcpl-core-ts).

Works in plain MCP mode too (tools only, no push events or channels).

The server negotiates MCPL when the host advertises `experimental.mcpl` in
`initialize`. It stays inert until the host's `featureSets/update` Request
establishes the capability grant (MCPL 0.5 SPEC §5.3 — absence is denial),
then registers Slack conversations as channels. Channel registration, push
events, and every other privileged inbound method stay unavailable until
that grant arrives; plain MCP tool calls are unaffected.

## Features

- **Channels**: eligible conversations discovered within listing limits, subject to token scopes and explicit-policy admission, are registered as an MCPL channel (`slack:<conversationId>`) when the host grants `channels.register`, and `refresh_channels` can register newly discovered eligible conversations; it does not guarantee complete enumeration. `channels/publish` posts in the thread of the last message from that conversation the host took, which can change while the agent is answering. Use [`reply_message` for an explicit thread](#reply-to-a-specific-thread).
- **Real-time events** via Socket Mode — no public webhook URL needed, so the
  server can be spawned over stdio like any other MCPL server.
- **Addressing model**: mentions (`<@bot>`) and DMs bypass subscription filtering, but still require access admission and successful delivery;
  ambient channel chatter flows only from subscribed conversations
  (auto-subscribe on first mention when both subscription-mutating tools are enabled,
  opt out with `unsubscribe_channel`).
  With `SLACK_SUBSCRIBE_MEMBER_CHANNELS`, each admitted, discovered conversation the bot is in is
  subscribed and `unsubscribe_channel` mutes one instead.
  Events carry MCPL RFC-001 `chat:*` tags for host-side wake gating.
- **Threads**: incoming thread replies carry `threadId`; `reply_message`
  posts into a message's thread; `fetch_thread` reads one (Slack's
  channel-level history API does not include thread replies).
- **Typing**: optional `slack.typing` (`channels.typing`) shows "is thinking…"
  on the latest accepted, addressed thread still waiting for an answer, only
  where the bot may write. Withholding typing leaves messaging available,
  with `mode: 'degraded'` naming only `slack.typing` for that omission.
  Hosts pinning `enabledFeatureSets` must add `slack.typing` to enable it.
  Ambient and refused messages do not move it; top-level messages get no
  status because publish replies top-level. The server clears it on
  an `op: 'stop'` extension (even while typing is disabled), a typing-policy
  reduction, a confirmed post in that conversation, peer
  disconnect or shutdown (best-effort, within the existing 5-second shutdown
  budget). A stop clears the status but keeps the pending thread, so a retry or
  overlapping inference can show it again. The root is forgotten on a confirmed
  post, a newer addressed message, or peer change. A start that opens a new
  typing run also forgets it if 10 minutes have passed since the message was
  taken (the acknowledgement lifetime). A run opens after a stop or more than
  60 seconds without a start; continuous refreshes keep a long turn's status
  alive. A first start at or after the age cap gets no status.
  `ChannelsTypingParams` declares only `{channelId}`, not `op`:
  hosts sending only that shape clear via post, disconnect, shutdown or expiry.
  Successful statuses refresh at most once a minute; Slack expires them
  after 2 minutes. Lasting API refusals disable status in that conversation
  until the peer changes (ordinary local policy exclusions do not latch; lasting Slack metadata refusals latch starts/refreshes, not explicit clears, which still require fresh admission; with a policy, a missing grant, reported locally or by Slack's `missing_scope`, latches only until Slack reports a changed grant set), except `invalid_thread_ts`, which disables it in
  that thread only; transient failures may retry on the next refresh,
  including a conversation check rate-limited without usable Retry-After.
  Policy-reduction clears run independently of the policy request's time
  budget, even when it queued behind another request.
  A failed Slack status-clear request is not retried automatically. In policy mode, a clear blocked before the effect by admission retains the owned status so a later clear can retry. Otherwise the status stays until Slack expires it or a later status replaces it.

  This uses `assistant.threads.setStatus` with `chat:write`;
  Slack recommends migrating to
  [`agents.sessions.setStatus`](https://docs.slack.dev/reference/methods/agents.sessions.setStatus/).
- **Attachments**: without an access policy, incoming files are forwarded as refs and fetched on demand
  via `fetch_attachment`, which is auth-locked to `files.slack.com` (the bot
  token is never sent to any other host) and size-capped at 5MB. A download
  that takes longer than 10 seconds fails, and can be called again.
- **Rollback**: `slack.messaging` supports MCPL checkpoints — rolling back
  deletes the messages and uploaded files the bot sent after the checkpoint
  (best-effort). Each of its tools' successful results names its checkpoint
  and that checkpoint's parent, the checkpoint before the call, so a rollback
  to a call's parent deletes what that call posted or uploaded. Edits,
  deletions and reactions aren't undone. A process's first call's parent is
  the tree's root, made when the server starts, which a host learns only as
  that parent: a host that rolls back only to checkpoints a result named as
  its own can't reach it.

## Tools

`send_message`, `reply_message`, `upload_file`, `send_dm`, `add_reaction`,
`edit_message`, `delete_message`, `list_channels`, `refresh_channels`, `fetch_history`,
`fetch_thread`, `find_user`, `fetch_attachment`, `subscribe_channel`,
`unsubscribe_channel`, `list_subscriptions`.

Feature sets: `slack.messaging` (rollback-capable; `send_message`,
`reply_message`, `upload_file`, `send_dm`, `add_reaction`, `edit_message`, `delete_message`,
plus push events and `channels/incoming` delivery),
`slack.history` (`fetch_history`, `fetch_thread`, `fetch_attachment`),
`slack.subscriptions` (`subscribe_channel`, `unsubscribe_channel`,
`list_subscriptions`), `slack.typing` (`channels/typing` as a thread status;
see **Typing** above). `list_channels`, `refresh_channels` and `find_user`
belong to no feature set, so disabling a feature set does not switch them
off. In MCPL mode they still need the `tools` grant: every tool is refused
until the host has granted `tools`. Channel registration and
`channels/publish` follow their own capabilities (`channels.register`,
`channels.publish`), not the `slack.messaging` feature set.

A host that grants `slack.messaging` a capability set missing what it
declares (§6.4) stops its tools, its incoming delivery, and its push events
all at once, and the degradation receipt to `featureSets/update` reports the
missing paths in `unavailableFeatures`. A host that only leaves
`slack.messaging` out of `enabled`, or lists it in `disabled`, gets the same
effect, but the receipt does not list it: the receipt reports missing
capabilities, not feature-set selection.

The host receives each reply once, through `channels/publish`. The server
does not declare `channels.streaming`.

## Upload a file

By default, use `upload_file` with a Slack `channelId`, a required `filename`, and exactly
one of `content` (UTF-8 text) or `contentBase64` (canonical RFC 4648 base64,
with padding where required, and no whitespace or data-URI prefix). The
content must be nonempty. This server limits inline content to 5 MiB
(5,242,880 bytes), measured after UTF-8 encoding or base64 decoding; this is
the server's inline limit, not Slack's file-size limit. Unless the operator
enables path uploads (below), the tool accepts inline content only. An agent
writes the whole file out as the tool's arguments, so the content goes through
the model's own output, and `contentBase64` suits small binary files. Operators can separately enable the
path uploads below, whose bytes never pass through the model.

Optional `messageId` selects the thread root (the message's `thread=` value,
or its `id=` when it has no `thread=`; in `fetch_history` and `fetch_thread`
results, its `rootTs`). `title` names the
file in Slack (defaulting to `filename`), and `comment` adds an initial
comment. An argument given as JSON null counts as not given. Given as an empty
string, `messageId`, `title` and `comment` count as not given too, and so does
`path` with path uploads enabled (see Optional path uploads), but an empty
`filename`, `content` or `contentBase64` counts as given and is refused, not
passed over. `SLACK_SEND_CHANNELS` and `SLACK_DISABLE_DMS` apply to uploads just
as they do to message sends.

An upload runs in Slack's three steps: `files.getUploadURLExternal` gives an
upload URL and the file's ID, the file's bytes go to that URL, and
`files.completeUploadExternal` shares the file. Slack shares a file only at
the last step, so an upload that fails before it shared nothing and can be
called again. When the last step fails, its error says whether the file may
have been shared anyway, and if it may, what to check before uploading again;
unrecognized failures preserve the original error text. Policy-tagged failures before any upload request state that no write was attempted; unrecognized legacy failures keep their original text. Policy post-ticket failures instead identify the allocated file that may remain for cleanup and whether sharing is uncertain.

Uploads belong to `slack.messaging` checkpoints, so rollback attempts to
delete them along with later messages: the file, through Slack's file
deletion API, and the message that shared it, which holds the comment, when
Slack's answer named that message. When it didn't, the rollback's answer says
the comment may remain, and that `delete_message` may delete it. An upload
that failed after Slack gave the file its ID is tracked the same way. Under an access policy, cleanup still requires a current writable association; an unshared ticket may need manual removal by the operator.
Rollback is best-effort and reports partial failures by kind, naming each
message and file it couldn't delete, with its conversation, and apart from
the rest those Slack refused to delete for good. The items it couldn't delete
include a post this server can't name, because Slack's answer to it named no
message or its call failed in a way that may have posted it. The rollback
names it as one that may remain, with its conversation, and thread for a
reply, where `fetch_history` or `fetch_thread` shows its id for
`delete_message`. Checkpoint
history is kept in memory across host reconnects, but does not survive a
server restart. As with message rollback, failed deletions are logged and
reported in the rollback's answer, but are not retained for another rollback
attempt.

**Operators:** the bot token needs `files:write`. After adding that scope to
an existing Slack app, reinstall the app to the workspace through Slack's
OAuth flow so the installed token receives the new scope. Editing the app's
scope list alone does not update the token. Without the scope, Slack refuses
uploads with `missing_scope` in legacy mode; an explicit policy can refuse locally before Slack is called when files:write evidence is missing.

### Optional path uploads

Path uploads let an agent hand off an existing report, log or binary without
reproducing its contents as text or base64 in the model's context. A `path` names
a file on the **connector process's machine and filesystem**, which may differ
from the host agent's machine. It does not upload a file from the agent's machine
across a remote connector connection automatically.

Path access is off unless the operator supplies `SLACK_PATH_UPLOADS` as JSON.
There is no implicit boolean opt-in. Invalid policies, unreadable roots and
missing platform/runtime support stop CLI startup with a sanitized refusal
before Slack authentication. Path uploads require Linux or macOS; Windows is
refused, with no fallback. Inline-only uploads are unchanged.

| Policy key | Meaning |
|------------|---------|
| `mode` | Required: `restricted`, the only mode |
| `directories` | Required: a nonempty array of existing absolute directory roots; multiple roots and root aliases are supported. Startup refuses `/`, `/proc` or anything under it, and a root that is or contains the connector's working or home directory; these checks go by path, not a complete list of unsafe roots (see below) |
| `maxBytes` | Optional: integer bytes from 1 to 1,073,741,824; default 5,242,880 (5 MiB) |
| `python` | Optional: absolute path of the Python 3.9+ interpreter to use, instead of the fixed locations below |

Unknown policy keys are refused. An earlier version of this feature also took
`{"mode":"unrestricted"}`, which let the agent read any file the connector's
account can read. It is no longer supported: on a Slack connector, the agent
acts on what anyone in its conversations writes, so that mode let any of them
have it upload the connector's own Slack tokens (on Linux, from
`/proc/self/environ`), keys or host configuration. A policy that names it stops
startup with a refusal that says so, and is never read as inline-only or as
restricted access.

```sh
# Read only through these directory capabilities.
SLACK_PATH_UPLOADS='{"mode":"restricted","directories":["/srv/reports"]}' slack-mcpl --stdio
```

**Choose roots as you would choose what to post.** Any file under a root can
be sent to any conversation the bot may write to (see `SLACK_SEND_CHANNELS`),
at the request of anyone whose messages reach the agent. A root must not
contain the connector's environment or secrets: not `/` or `/proc`, which hold
`/proc/<pid>/environ` and with it the connector's Slack tokens, nor the
connector's working or home directory or any directory above them (startup
refuses these by path), nor a directory holding the connector's env file, token
files, SSH keys or host configuration. Startup compares paths only, so it does
not catch the same filesystems mounted elsewhere: a root must also not cover a
procfs mount or a bind mount of the whole filesystem at another path (such as a
container's `/host`), nor container secret mounts such as `/run/secrets` and
`/var/run/secrets`. Prefer a directory made for the files to share, such as a
reports directory; one below the working directory is fine.

The tool doesn't name the roots to the agent: tell it which directories it may
upload from, for example in its system prompt.

Path uploads are capped at 5 MiB, as inline content is, unless the policy names
`maxBytes`, a whole number of bytes from 1 to 1073741824 (1 GiB, Slack's own
per-file limit):

```sh
SLACK_PATH_UPLOADS='{"mode":"restricted","directories":["/srv/reports"],"maxBytes":104857600}' slack-mcpl --stdio
```

`maxBytes` changes the cap for path uploads only. Inline content stays at 5 MiB:
its bytes pass through the model's context, as text or base64 in the tool call,
and that cap protects the context. A path's bytes never do; the model sends only
the path. The tool's description states both limits. The whole file is held in
memory during upload, potentially in multiple copies in Node and the Python
worker. Budget memory accordingly for each concurrent upload; `maxBytes` is a
per-file byte cap, not a total process-memory or concurrency limit.

**The bytes must reach Slack within 10 s.** The POST of the file's bytes has a
10 s timeout, and an upload's Slack requests go out only while their timeouts
fit within 25 s of the call's arrival; the local read comes after the
destination checks and uses part of that time. So the largest file that can go
in practice is what the connector's link to Slack carries in about 10 s
(roughly 60 MiB at 50 Mbit/s), whatever `maxBytes` allows; a larger file fails
with a timeout and leaves an unshared file for rollback. The tool's description
tells the agent so. Set `maxBytes` to what your uplink carries in that time.

A read not finished 5 s after it started is refused, and nothing is uploaded.
SIGKILL doesn't end a worker until its I/O returns, so a refused read's I/O may
still be running: the reader keeps its roots open until its worker has exited.

For an embedded server, the corresponding `SlackMcplServer` option is
`pathUploads: {mode: 'restricted', directories: ['/srv/reports']}`. Leave the
option unset to retain the inline-only tool; `{mode: 'unrestricted'}` throws, as
at startup. The server holds a descriptor open for each root until
`server.close()`, which refuses pending reads, kills their workers and releases
the roots once no worker is left; call it when you are done with the server.
Path uploads add `path` to `upload_file`: pass exactly one of `path`, `content`
or `contentBase64`. `path` must be absolute; `filename` is optional for a path
and defaults to its basename when omitted. An explicitly empty `filename` is
refused, not defaulted. An empty `path` counts as not given: with `content` or
`contentBase64` the inline content is uploaded, and a call that gives none of
the three, an empty `path` alone included, is refused as giving no source.
Inline content still needs an explicit `filename`. The tool is advertised as
both `comms` and `files` when path access is enabled, and remains `comms` when
inline-only.

Configured roots must be existing absolute directories, and the connector
account must be able to open each root and every directory above it for
reading, not only search it; startup refuses a root that fails this. The
connector canonicalizes them and pins directory descriptors at startup. A
configured root may itself be an alias (a symlink, or a path through one) to
its canonical directory. The alias is resolved once, at startup; a path given
through it is read only while it still resolves to the pinned directory, so an
alias re-pointed since, such as a release-style `current` link, is refused as
a moved root, and restarting the connector pins its new target. When it pins
a root, it walks the canonical path from `/` without following symlinks, checks
that the walk reaches the pinned directory, and records that directory's
descriptor path as the kernel reports it.

Path uploads require **Python 3.9 or newer** and supported descriptor-path
facilities on Linux or macOS. Without the policy's `python`, startup looks for
it as `python3` in `/usr/bin`, `/bin`, `/usr/local/bin` and `/opt/homebrew/bin`,
in that order, and uses the first that passes its check; each check may take up
to 5 s. It does not search the connector's `PATH`. With `python`, startup checks
only that interpreter and refuses the policy if it fails, without falling back.
The interpreter produces every read's bytes, so it is trusted code for the
directory boundary: name one that only the connector's account and
administrators can modify. If none passes, startup refuses the policy. A static
Python standard-library worker runs with `-I -S` in a clean environment,
without a shell or connector credentials. It opens each component relative to
a directory descriptor with `O_NOFOLLOW`. All symlinks below a configured root
are refused, including ones that point back inside it. The parent connector
never changes its working directory.

The worker checks the pinned root's and the actual final file descriptor's
paths against the path recorded when the root was pinned: once before reading,
and again before returning any bytes. A root found at another path at either
check is refused. It uses
Linux `/proc` descriptor paths or macOS `F_GETPATH`; directory names or a cwd
ancestry check alone do not establish the final file's containment. No content
is returned unless the checks pass. Missing Python, unsupported platform/path
facilities or verification failure refuses the read, with no downgrade to
wider access. The worker refuses non-regular files, uses a nonblocking open so
a FIFO cannot wait for a writer, and enforces the policy's limit (5 MiB unless
`maxBytes` says otherwise) on the opened descriptor, including a bounded read
if the file grows.

The reader's refusals say whether calling again can help. One the agent can
fix, such as a path outside the roots, a symlink below one or a file past the
limit, says what to give or check instead, and a read that timed out names its
5 s limit. Where the operator may be needed, as with a replaced root, a reader
that can't start, a file the connector can't read or a limit to raise, the
refusal says to ask whoever runs the connector. A root moved, removed or
replaced since startup, or an alias re-pointed, is refused as such, not as an
unreadable path, and a worker that ran out of descriptors or memory is refused
as the connector's fault, which calling again may get past. None names a
configured root or the refused path.

Only the resulting bytes go to Slack, through the same three upload steps as
inline content (`files.getUploadURLExternal`, a POST of the bytes to the URL it
gives, `files.completeUploadExternal`). Slack isn't sent the path, but it is
sent the filename, which defaults to the path's basename, and the title, which
defaults to the filename; a filename or title given explicitly may contain the
path itself. Inline-only uploads remain Node-only and require no Python
runtime.

The existing send-channel and DM guards run before the local read and are checked
again by the adapter before upload. They restrict the Slack destination, while
the configured roots govern local reads. Existing `files:write`, checkpoint
and rollback behavior still applies; enabling paths does not grant a new Slack
scope or bypass a denied destination.

Pinned roots are directory capabilities, not immutable snapshots or an OS
sandbox. Descriptor-path checks observe containment at the stated check points;
they do not create an atomic, perpetual boundary during concurrent filesystem
changes. File contents may change while being read. Path uploads do not
isolate hard links, mounts inside a root or administrative renames. They also
do not constrain a shell or another process with equivalent account/sudo
access. Use OS account/filesystem permissions for those boundaries.

## Reply to a specific thread

When answering a particular message, use `reply_message` to select its thread explicitly. Automatic prose delivery through `channels/publish` carries no thread or triggering message ID. The server uses the thread of the last message from that Slack conversation the host took instead, so another message can redirect the reply to a different thread, or to the channel's top level ([#6](https://github.com/anima-research/slack-mcpl/issues/6)). The server keeps that in memory only: after a restart, a publish goes to the top level until the host takes a message from the conversation.

1. Select the Slack conversation ID, such as `C123`, rather than its MCPL ID, `slack:C123`. Every incoming message's header gives it as `channelId=`; copy it from there, a DM's included, rather than from memory.
2. For `messageId`, use the target message's displayed `thread=` value. If it has no `thread=`, use its `id=`: the reply goes into that message's own thread, which starts one if it has none. In `fetch_history` and `fetch_thread` results, use the message's `rootTs`, which names the thread it's in, or the message itself.
3. Send the reply through `reply_message`.

For example, to answer `[channelId=C123 thread=1718000000.000100 id=1718000000.000200] Ann: Can you check this?`, call `reply_message` with:

```json
{
  "channelId": "C123",
  "messageId": "1718000000.000100",
  "content": "Here is what I found."
}
```

This selects the thread root even if another message arrives before the tool call. Its answer, like `send_message`'s, `send_dm`'s and `upload_file`'s, names the conversation it went to in `to`, by its label in this server's channel registry (`#support (acme)`, `DM: @Ann (acme)`), so a reply sent to the wrong conversation shows in the same turn. The registry holds the conversations an MCPL host took when this server connected, and those `refresh_channels` has registered since. A write to any other conversation, such as a DM first written in after the listing, answers without `to`, and so does every write from a plain MCP client, which registers none. The automatic `channels/publish` route still has the limitation above; explicit tool replies do not change its destination.

## Setup

### 1. Create the Slack app

Go to https://api.slack.com/apps → **Create New App** → *From a manifest*,
and paste:

```yaml
display_information:
  name: Connectome Agent
features:
  bot_user:
    display_name: connectome-agent
    always_online: true
oauth_config:
  scopes:
    bot:
      - channels:history
      - channels:read
      - groups:history
      - groups:read
      - im:history
      - im:read
      - im:write
      - mpim:history
      - mpim:read
      - chat:write
      - users:read
      - reactions:write
      - files:read
      - files:write   # upload_file
settings:
  event_subscriptions:
    bot_events:
      - message.channels
      - message.groups
      - message.im
      - message.mpim
  socket_mode_enabled: true
```

### 2. Tokens

1. **Install to Workspace** → copy the **Bot User OAuth Token** (`xoxb-...`)
   → `SLACK_BOT_TOKEN`
2. Under **Basic Information → App-Level Tokens**, generate a token with the
   `connections:write` scope (`xapp-...`) → `SLACK_APP_TOKEN`
3. Invite the bot to channels you want it to see:
   `/invite @connectome-agent` (DMs work without invites — users can message
   the bot directly)

If you add scopes such as `files:write` to an already installed app,
reinstall it to the workspace through the OAuth flow to grant those scopes
to the bot token.

### 3. Run

```bash
npm install
npm run build

SLACK_BOT_TOKEN=xoxb-... SLACK_APP_TOKEN=xapp-... slack-mcpl --stdio
# or: slack-mcpl --tcp 9040
```

## Bounded history and thread reads

`fetch_history` searches one conversation's **channel-level messages**. It does
not search ordinary thread replies; an incidental broadcast reply does not make
it a complete thread search. Use `fetch_thread(channelId, threadTs)` for one
known root. No automatic thread expansion or workspace search occurs.

Both tools return `messages`, each with `id`, `author`, `timestamp`, `content`,
optional `threadTs` and (without a policy) attachment hints, as before, and add:

- `authorId` when Slack supplies a user ID, and `authorBotId` when supplied.
  Authors' and original-text mentions' names are looked up as before;
  supplemental-only mentions use cached names or raw IDs, without lookups.
  An author whose name can't be had is shown by their ID.
- `rootTs`, the thread a message belongs to: its parent's ts, as Slack reports
  it on a reply or a broadcast reply, or the message's own. `threadTs`
  continues to identify a reply's parent. `replyCount` is included only when
  Slack supplies a valid nonnegative integer; missing means unknown, not zero.
- `channel`: the conversation's `id`, and `writable`, with
  `list_channels.writable`'s meaning.

`SLACK_DISABLE_DMS` checks a read's conversation as every read is checked, and
Slack's own refusal of a read is passed on as the other tools' are.

`fetch_history` also accepts `textContains`, `caseSensitive` (default `false`)
and `authorIds`. The literal substring is matched against each message's
`content` as the tools return it, Slack's escapes decoded and links shown by
their labels, except that a mentioned user appears only by their user ID, as
`@U… (uid:U…)`: neither a name nor a label Slack sent with the mention is
matched, so a match never depends on a lookup. Case-insensitive
matching uses JavaScript Unicode `toLowerCase`, without locale rules or
normalization. Author IDs are exact: a user's ID, matched against `authorId`,
or a bot's, matched against `authorBotId`. They're ORed within the list and
ANDed with the substring. Missing authors do not match an author filter. Regex
is not supported. Filtering reduces returned context; it still retrieves
candidate messages from Slack.

All numeric inputs are bounded integers, applied **per call**:

| Input | Default | Inclusive range | Meaning |
|---|---:|---:|---|
| `limit` | 50 history / 100 thread | 1–1,000 | Returned matches/messages; thread parent counts when present |
| `maxScanned` | 1,000 | 1–10,000 | Candidate messages examined |
| `maxBytes` | 65,536 | 2,048–1,048,576 | UTF-8 bytes of the complete result JSON, before MCP text-block wrapping |

Each page is a Slack request, made like every other request this server
makes: it goes out only if its 10-second timeout fits in what is left of the
call's 25 seconds, and a rate limit that fits the call's 5-second budget for
waiting is waited out and the request sent once more. A page that doesn't fit, a longer rate limit, or Slack's
`ratelimited` refusal in an HTTP 200, which isn't waited out, ends the read with what it found and a cursor.

Every call either covers its range, moves past where it started, or fails,
saying why. A call that
stops before it has moved fails instead of returning nothing: the call's time,
a rate limit, an empty page that says more remain, or a first message too big
for `maxBytes`, whose failure names the `maxBytes` that fits it and how to read
past it. Any other failure fails the call too, before or after its first pages,
and calling again is safe.

`pagination` reports `scanned`, `matched`, `returned`, `pages`, `scanComplete`,
`stopReason`, `scope` and `threadRepliesSearched`. `scanned` and `matched`
count the messages the cursor moved past, so a chain of calls counts each
message once; a match held back by the byte budget is counted by the call that
returns it. `pages` counts the pages Slack answered for this call. Stop reasons are
`exhausted`, `match_limit`, `scan_limit`, `byte_limit`, `time_limit`,
`rate_limited` and `pagination_stalled`. A rate limit includes
`retryAfterSeconds` when Slack gave a count of seconds, unless it's negative
or past `Number.MAX_SAFE_INTEGER`; the caller chooses whether and when to
resume. A stalled pagination response is incomplete, never silently exhausted.

**Zero matches in an incomplete scan does not mean no matching message exists.**
`scanComplete` describes only the selected channel-message range or single
thread, never all channel threads. `oldest` and `latest` are exclusive bounds
on both tools; without `latest`, the first page reads up to Slack's own now.
`fetch_history` doesn't send `oldest` to Slack: it pages back and stops at the
first message at or before `oldest`, so its last page may run past it.
History continues toward older messages from the cursor, so its continuations
never return a message posted after the first call; a thread read's
continuations go toward newer replies and include ones posted since. Slack history remains
live: edits and deletions can affect later pages; this is not an immutable
export.

For incomplete reads, pass `pagination.nextCursor` as `cursor` and repeat the
original channel, thread, time bounds and filters. Budget values may change
within their bounds. History traverses newest toward older messages, returning
each batch oldest-first; thread traversal proceeds oldest toward newer replies.
Append thread batches, but prepend later history batches when building a
chronological list. A match that doesn't fit `maxBytes` beside the ones before
it is held back, never skipped, and the next call starts at it.

A cursor carries the position to continue from and a hash of its query. The
server keeps nothing for it, so it doesn't expire and survives a restart. A
cursor that doesn't decode as one, or one passed with another channel, thread,
time bounds or filters, is refused before Slack is asked. Every continuation
reads Slack again; a cursor never grants access or holds message content.

Compatibility: the former truncation `note` is replaced by structured
`pagination`; clients must check it and resume rather than assuming a complete
range. Previously unbounded or invalid numeric limits and unknown arguments now
refuse; an unknown argument's refusal names the arguments the tool takes, and
any it looks like a slip for. The default `maxBytes` of 64 KiB can end a default read before its
match count, with `byte_limit` and a cursor. A failed read's explanation now
leads with "No messages were returned", as do the read's own failures, and a
failure the explanation doesn't cover is followed by it. The host's refusals
every tool shares, such as a feature set it hasn't enabled, keep their own
words, which say nothing ran. Existing tool names, default match counts and
`list_channels.writable` remain stable in legacy mode; policy hints also reflect configured write pins and DM controls. No new legacy scopes, regex, bulk expansion,
native search or interaction-token handling are included.

### Readable message payloads

History, threads, backscroll and human live messages keep Slack's original
`text` first. Posts that carry `bot_id` are **not delivered live**; their bodies
are available through `fetch_history` and `fetch_thread`; backscroll also includes
other bots, but excludes this server's own bot posts.

In order, append each classic attachment's readable body (pretext, title with
link, text, fields as `title: value`, else fallback), then that attachment's nested blocks, then top-level blocks.
Readable nested blocks take precedence over fallback; attachment-nested omission placeholders do
not suppress fallback and are appended after that attachment's readable content.
Top-level blocks (including omission labels) retain input order and may exhaust
the supplemental budget before later readable blocks. With an access policy
active, shares and message unfurls (`is_share` or `is_msg_unfurl`) render only
`[shared message omitted]`, since the source conversation may not be admitted.
Without a policy they have a `[shared message from NAME (uid:ID), SOURCE]` header
and `> `-prefixed lines. Other attachments with `author_name` are attributed in either mode.
These in-body headers are display hints, not authenticated provenance: message
text can imitate them. Do not use them to authorize actions.
Unknown share authors/sources are marked unknown. Header fields are single-line,
control-safe and use the same quoted name/channel rule as sender framing,
with each input capped at 100 UTF-16 code units before quoting (including an
ellipsis when shortened).
Every logical body line is quoted, including CR, LF, CRLF, U+2028/U+2029, NEL,
VT and FF breaks (the same set used by sender framing).

Header, section, context, rich_text, markdown, alert, card, video and table text
are supported. Rich lists retain indentation/offsets, quotes and code retain
structure, and links/mentions retain styles. Image/interactive controls are
ignored (`image`, `actions`, `input`, `divider` and `file`; files are reported
separately); other unsupported block types have an `[TYPE omitted]` placeholder.
Literal plain text, rich text, link labels and date fallbacks are escaped.
Classic attachment fields (including titles and fallback) format Slack tokens
and entities regardless of `mrkdwn_in`; basic styling passes through verbatim.

#### Limits

When `text` contains non-whitespace and either `client_msg_id` is a string (including an empty string) or all of
`bot_id`, `app_id` and `bot_profile` are absent,
**top-level human `rich_text` is not rendered**: it is treated as the client's
mirror. Even a differing rich block is ignored. Other block types and attachment-nested rich text still render.
Blocks-only messages still render rich text, including an app posting as a user
with only blocks. App-as-user posts without `bot_id` remain eligible for live
delivery under `chat:from-human` by default, including their rendered app bodies; this tag
is not proof of human authorship. Bot/integration messages carrying `bot_id`, `app_id` or
`bot_profile`, without a string-valued `client_msg_id`, also retain rich text.
Null and other non-string client IDs do not suppress app rich text.

Unattributed supplemental units deduplicate against original text. Attributed
units deduplicate by source channel ID and message timestamp when present, plus
the displayed attribution header (including capped
author name, valid author ID and, for shares, channel or footer). Other source fields such as author_link are not
identity keys; names differing only beyond the display cap may deduplicate.
Comparison keys normalize horizontal prose whitespace, Slack encodings, combined
bold/italic marker order and newlines directly inside code fences; compare
channel/user IDs rather than labels; preserve internal line breaks in prose
(normalizing line-ending spellings); and preserve other code whitespace.
Line-end horizontal prose whitespace is ignored in keys. Rich-section joining
reuses a trailing line break rather than adding a phantom blank row; intentional
blank rows remain distinct.
This is display dedup, not typed equality: a link and identical rendered literal
may collapse, while differing markup may appear twice for bots/integrations.
Angle tokens use a linear scan; unclosed or malformed tokens (such as `<http://|label>`)
are left literal. Multiline angle tokens are now literal, including in original text.
Multiline mentions therefore do not trigger mention-based wake or auto-subscription.
The original Slack text is preserved in channels/incoming raw metadata, while display text is formatted.
push/event does not expose rawContent. Nested angle openers restart the token scan.

Only original Slack text supplies mention-based addressing, wake or auto-subscription.
DM addressing is independent of text, including for blocks-only DMs.
Supplemental attachment/shared/block mentions are display content only; quoted
mentions in original text still participate in addressing. Authors and original-text
mentions retain their name lookups, which can delay live delivery, reaction ack
and host wake. Supplemental-only mentions use cached names or raw IDs without
lookups in live messages, backscroll and explicit history/thread reads. There is
no supplemental-ID lookup quota. Live channels/incoming `metadata.rawContent` remains original
Slack text; live `content` blocks include supplemental text (the adapter's
internal `cleanContent` field is not exposed on the wire). History
`textContains` searches rendered content with user-ID mentions; threads have no
filters.

App unfurls are skipped, except message shares. Classic link previews are
skipped when `from_url` matches an extracted original URL, decoding Slack entities
and trimming trailing sentence punctuation from bare URLs. Labelled Slack URL
targets are compared exactly. No URL canonicalization is performed: trailing
slashes, scheme/host case, default ports and fragments can prevent a match. Such
previews remain visible and can consume the entire supplemental allowance. Bare
URL punctuation trimming is heuristic and can hide a distinct punctuation-ending URL.
It does not trim closing parentheses: `(https://example.com/a)` can retain a
preview whose `from_url` is `https://example.com/a`.

The supplemental suffix cap is **pre-formatting**: 16,384 UTF-16 code units including
separator and a single final `[…truncated]` marker. It does **not** bound delivered
size: names and formatting may expand it. Each of attachment and top-level traversal allows max(2,000, 14 × original
UTF-16 length + 2) work units, charging visits/list entries and reserving room for
rich mirror containers. Reused channel labels instead spend a separate output
allowance of max(16,384, original UTF-16 length + 1) code units.
Traversal cuts and nesting (12 levels) also carry that marker; it reports
unvisited payload, not a guarantee that readable text was omitted; cuts preserve code points, complete Slack angle tokens and Slack entities. Unsupported blocks remain omitted on explicit reads; the 16,384-unit explicit-read
cap cannot be bypassed by rereading through history or threads. Original text is
never truncated. The compact markers do not distinguish recoverable content:
backscroll cuts may expose more on explicit reads, but unsupported blocks and
explicit-read supplemental cuts cannot be recovered by repeating those reads.
Unsupported labels are normalized and deduplicated before charging the deferred
notice allowance; label-length and traversal limits still apply. Cuts keep a conservative marker even when the retained prefix deduplicates
or is whitespace-only, since the unseen tail may be distinct.
Backscroll uses a lower **2,000 UTF-16 code unit supplemental cap per
message**, and the framed backscroll block has an overall **32 KiB byte budget**.
It keeps a contiguous newest window. Messages that exceed the remaining byte
budget (even if they fit the full budget on their own) get an in-position
placeholder with timestamp, ID, author and framed byte size saying the message
was omitted. If even a placeholder cannot fit, one leading line counts the older
messages not shown. When history access is granted and `fetch_history` is not
disabled, markers suggest `try fetch_history`; the summary includes `latest=<oldest shown ID>` when a row
is shown (otherwise use the triggering message's ID from the location header).
These are recovery hints, not guarantees: history tools have their own result
limits. Placeholders, this summary, any page-limit note and framing all count against the byte budget,
preserving positions instead of leaving silent gaps.

Backscroll yields between rendering batches, not during the later whole-window
mention scans and formatting. Its lower suffix cap does not lower intermediate
render limits (max(16,384, original UTF-16 length + 1)). Human rich-text-only
mirrors also still incur original-text scanning/key construction before being
skipped. These output limits are not per-window CPU or latency guarantees.

## Environment

Boolean switches take `true`/`false` (also `1`/`0`, `yes`/`no`); any other value stops the server, so a typo cannot leave a guard off. `SLACK_PATH_UPLOADS` is a JSON policy, not a boolean switch.

| Variable | Required | Description |
|----------|----------|-------------|
| `SLACK_BOT_TOKEN` | yes | Bot token (`xoxb-…`) for Web API calls |
| `SLACK_ACCESS_POLICY` | no | Complete JSON conversation/file policy; see below. Absent preserves legacy; empty or invalid stops startup |
| `SLACK_APP_TOKEN` | yes | App-level token (`xapp-…`, `connections:write`) for Socket Mode |
| `SLACK_PATH_UPLOADS` | no | Explicit JSON path policy: `{"mode":"restricted","directories":["/absolute/reports"]}`, with an optional `maxBytes` (default 5 MiB, at most 1 GiB) for path uploads only and an optional absolute `python`. Unset keeps inline-only uploads; Windows is refused. Needs Python 3.9+, the policy's `python` or else `python3` in `/usr/bin`, `/bin`, `/usr/local/bin` or `/opt/homebrew/bin` (never from `PATH`), and Linux/macOS descriptor-path support; pins roots and refuses below-root symlinks. Any file under a root can be posted wherever the bot may write: `/`, `/proc` and a root containing the connector's working or home directory are refused, and no root should hold the connector's secrets or cover a procfs or whole-filesystem mount. The removed `{"mode":"unrestricted"}` stops startup. See [Optional path uploads](#optional-path-uploads) |
| `SLACK_DM_USERS` | no | Comma-separated user-ID whitelist for DMs; others' DMs are dropped. Without an access policy it filters incoming DMs only, not group DMs, history reads or the conversation list. Set but naming no user is refused at startup |
| `SLACK_SEND_CHANNELS` | no | Comma-separated conversation-ID allow-list for writes (send, upload, DM, edit, delete, reaction, and the host's `channels/publish`); write effects elsewhere are refused before reaching Slack (send_dm may open first to learn its exact destination). Other admitted conversations can be registered `inbound`, `list_channels` shows `writable: false`, and the first message the agent gets from one, addressed or not, carries a read-only note. A mention there is eligible only after access admission and successful delivery; whether it wakes is the host's policy. `send_dm` is refused before a DM is opened, and not offered, unless the list names a DM. In policy mode, Slack must first open the DM to return its exact ID; if that ID fails admission, the error reports the opened DM and that nothing was posted. Set but empty is refused at startup; the effective list is logged |
| `SLACK_SUBSCRIBE_MEMBER_CHANNELS` | no | `true` makes ambient messages from member channels eligible, subject to access admission and successful delivery; membership alone does not bypass policy. `unsubscribe_channel` then mutes a conversation (`subscribe_channel` unmutes it) and `list_subscriptions` lists the muted ones. Takes `true` or `false` (also `1`/`0`, `yes`/`no`); unset is off, and any other value, empty included, stops startup |
| `SLACK_DISABLED_TOOLS` | no | Comma-separated exact tool names, e.g. `SLACK_DISABLED_TOOLS=send_dm,upload_file`, to hide from `tools/list` and refuse on direct calls in MCP and MCPL. Any tool can be disabled; grants do not override this setting. Whitespace and empty entries are ignored; unset disables nothing, but a set value naming no tool stops startup. Unknown names stop startup with a diagnostic naming the bad value (with an access policy the value is omitted); the effective disabled set is logged. Every `tools/call` is affected, whether sent by an agent or a host. Server-initiated Slack operations and non-tool host protocol requests (including automatic backscroll, acknowledgement reactions, MCPL `channels/publish` and `state/rollback`) are not directly blocked. Rollback advice follows this setting: with `delete_message`, `fetch_history` or `fetch_thread` disabled, it asks someone with Slack access to check for each post or upload comment it can't identify, and says not to delete messages on the strength of that notice. Disabling all messaging tools removes messaging's tools-capability requirement. Disabling either `subscribe_channel` or `unsubscribe_channel` also prevents new auto-subscriptions on mentions (and their subscription note); existing subscriptions and member-channel delivery stay unchanged. Mentions and DMs are unaffected by this setting. Use conversation/DM controls for operation-wide restrictions. Tool descriptions and schemas are static and may cross-reference disabled tools. The offered listing reflects this setting; a host's grant can still refuse a listed tool. Connectome-host operators can also filter tools with the host-side `disabledTools`/`enabledTools` settings |
| `SLACK_DISABLE_DMS` | no | `true` drops incoming DMs and group DMs, refuses every write to them and both history reads on them, and leaves them out of `conversations.list`, so they are neither listed nor registered; `send_dm` is not offered. Only a conversation Slack confirms as a channel passes: a group DM ID looks like a channel ID, and a user ID posts into that user's DM. An unknown ID is asked about until Slack confirms it. One Slack won't describe is refused; when the question can't be answered just now (a rate limit, a failure on the way or on Slack's side, or too little of the call's time), nothing is written, and the error says why and that the call can be made again. Without an access policy, incoming events pass only when Slack marks them `channel` or `group`; policy mode instead uses fresh conversation metadata. Takes `true` or `false` (also `1`/`0`, `yes`/`no`); unset is off, and any other value, empty included, stops startup |
| `SLACK_ACK_REACTION` | no | Emoji name (e.g. `eyes`) put on a message that addresses the bot. It means "received": it is removed at the bot's next post in that conversation that Slack confirms, after 10 minutes, or cleanup is requested at once if the host does not accept the message. Under a policy, adding it needs fresh write admission and reactions:write; cleanup also needs admission and may leave the reaction visible if refused. A removal that fails in a way that can pass (a rate limit, an HTTP error, a network failure, or Slack's own failure such as `internal_error`) is tried again every minute, up to 5 tries in all; one Slack refuses is dropped. An add that fails isn't tried again. One that may have landed is removed as usual: `already_reacted` says it's there, and Slack's failure while handling it (`internal_error`, `fatal_error`, `service_unavailable`), an HTTP error, an answer not in Slack's form or one the client can't read, or a failure in transit after the request may have reached Slack leaves it unknown. One Slack refused, rate-limited or received only in part (`request_timeout`), one whose connection was never made, and one this server refused itself, such as outside `SLACK_SEND_CHANNELS`, isn't there. On SIGTERM, SIGINT or the host closing stdin, pending reactions are removed (5 s at most); a crash cannot, so removal is best-effort. For a typing signal see **Typing** above. |
| `SLACK_SUBSCRIPTIONS_FILE` | no | JSON file persisting ambient subscriptions across restarts: an array of IDs, or `{subscribed, muted}` while anything is muted (older versions read the object form as empty). Disabling subscription tools does not clear saved state. To reverse a subscription change, re-enable the opposite tool, or stop the server and edit this file before restarting: undo subscribe by removing the ID from `subscribed` (default mode) or adding it to `muted` (member-channel mode); undo unsubscribe by adding it to `subscribed` or removing it from `muted`, respectively. For an array-form file, edit the array directly in default mode; to add a member-channel mute, convert e.g. `["C1"]` to `{"subscribed":["C1"],"muted":["C2"]}`, preserving all subscribed IDs. Without this file, state lasts only until restart |
| `SLACK_BACKSCROLL_LIMIT` | no | Messages fetched for an addressed interaction before host acceptance when no accepted interaction has recorded a watermark (rejection can therefore discard fetched backscroll; an accepted ambient message prevents later initial backscroll; default 50; accepts decimal integers in [1, 1,000] with optional surrounding whitespace and an optional leading `+`, otherwise falls back to 50); shown in a newest contiguous window within 32 KiB including framing, in-position omission placeholders and a leading summary for older messages that cannot fit |
| `SLACK_CONVERSATION_PAGE_LIMIT` | no | Maximum Slack pages per conversation listing (default 1000; range 1–10000). An invalid value stops startup; see [Bounded pagination](#bounded-pagination) |
| `SLACK_USER_PAGE_LIMIT` | no | Maximum Slack pages per bounded user-directory search (default 1000; range 1–10000). An invalid value stops startup; see [Bounded pagination](#bounded-pagination) |
| `SLACK_BACKSCROLL_PAGE_LIMIT` | no | Maximum Slack pages per backscroll fetch (default 100; range 1–10000). An invalid value stops startup; see [Bounded pagination](#bounded-pagination) |
| `SLACK_MCPL_DEBUG_LOG` | no | Absolute path for a diagnostic file log |

### Access-policy composition

When an access policy is installed, DM admission is an **intersection**, never
an override: the peer must be in the policy's `dmUsers`, `SLACK_DISABLE_DMS`
must be off, and, if set, `SLACK_DM_USERS` must include that peer. This applies
to listing/registration, metadata, history, inbound delivery, `send_dm`, and
all DM writes/effects. A peer allowed by only one list is refused; disjoint
lists admit no DMs. Writes additionally intersect `SLACK_SEND_CHANNELS`.
Group DMs require an exact ID in `groupDms`, fresh confirmed membership,
`mpim:read` (and `mpim:history` for history), and `SLACK_DISABLE_DMS` off.
Writes also require a `writeChannels` pin, the effect's scope, and the
`SLACK_SEND_CHANNELS` intersection. `SLACK_DM_USERS` does not filter group
DMs: they have no single peer to check. Without a policy, the legacy
switch behavior above is unchanged (including the incoming-only user filter).

### Explicit access policy (opt-in, restart-only)

`SLACK_ACCESS_POLICY` intersects `SLACK_DISABLE_DMS`, `SLACK_DM_USERS` and
`SLACK_SEND_CHANNELS` as described above. These restrictions are still parsed
and enforced; invalid switches or empty legacy lists refuse startup.
Only absence selects legacy mode. Empty/invalid JSON stops startup; no fallback or hot reload.

```sh
export SLACK_ACCESS_POLICY='{"readJoinedChannels":true,"writeChannels":["CEXAMPLE"],"dmUsers":["UEXAMPLE","WEXAMPLE"]}'
```

| Field | Required | Meaning |
|---|---|---|
| `readJoinedChannels` | yes | Boolean; read joined ordinary channels |
| `writeChannels` | yes | Exact uppercase C/G IDs; writable pins, not membership proof |
| `dmUsers` | yes | Exact uppercase U/W peer IDs; deliberate read **and write** grant |
| `groupDms` | no | Exact uppercase G IDs; omission/empty denies group DMs |

Empty lists deny; IDs are exact uppercase. Joined ordinary channels require
fresh membership and enabled joined reads; writes also need a pin. DMs require
an allowed peer for reads and writes, not a D-ID pin. Groups need explicit
naming and current membership; writes also need a pin. With joined reads off,
every write pin must also be named in groupDms. No auto-join.

Scope grants still apply. Unknown scope metadata refuses startup; known
limited grants diagnose missing capabilities and deny affected operations.
Policy file reads and rollback deletion need `files:read`. File references
use channelId/fileId. Downloads require fresh association and known hosted/snippet/post modes, and refuse redirects.
An ID-only `check_file_info` stub may offer a fetch hint without a mode or fresh association; the hint does not authorize bytes. Explicit deleted, tombstoned, external or unsupported-mode markers veto hints.
Deletion needs recorded upload provenance and deletes globally across all
shares. Restart/1000-entry eviction or incomplete uploads can leave residue.

`find_user` remains workspace-wide with users:read (ID, username, real name,
display name), outside conversation confinement. Even conversation-deny-all
does not confine the directory. To prevent agent directory lookup while keeping name resolution, set `SLACK_DISABLED_TOOLS=find_user`; to deny directory access to this server entirely, omit `users:read` from the token grants (also affecting name resolution). Subscriptions and acknowledgements cannot
broaden admission, nor does policy sandbox unrelated host filesystem access.
Fresh admission, including bounded MPIM members fallback, adds API demand;
throttling/outages can drop acknowledged events after bounded retries, with
separate timed diagnostics for policy denials and unverifiable drops. Unsubscribed ambient messages are discarded before admission. Each remaining
inbound message may require fresh metadata calls (local vetoes can avoid them and concurrent events can share in-flight admission); see the migration guide for budgets and call costs. With
readJoinedChannels:true, anyone who can invite the bot can extend its readable
set, including private channels; there is no channel-read allow-list.

Startup reports `access policy: explicit`, intersected configuration write targets, effective
DM peer/group counts and the directory
boundary, not legacy “writes: anywhere”. Bad values
(such as `{}`) produce a one-line refusal naming the field and what it must be (or the
missing keys and how many unknown keys there are), with the policy value and unknown key names omitted; policy configuration
is non-secret and may appear in errors. See the [migration guide](docs/access-policy-migration.md)
for the read/write matrix, scopes, examples, deployment and deliberate rollback.

Example startup notice and malformed-value refusal (stderr):

```text
[slack-mcpl] access policy: explicit; joined-channel reads: on; effective DM peers: 2; group DMs: 0; write intersection: CEXAMPLE; admitted DM writes also allowed. These are configuration hints; conversation content reads and writes require fresh admission and scopes; send_dm opens the peer DM to learn its ID before exact destination admission, so a later refusal can leave that DM open. Local subscription edits do not perform Slack admission. find_user searches the workspace directory with users:read, outside conversation confinement.
SLACK_ACCESS_POLICY must be valid JSON; value omitted
```

Policy-mode background enumeration skips and counts ordinary candidates that exhaust
admission retries or lose their queue slot, continues with healthy candidates, and logs
incomplete registration rather than treating those omissions as policy exclusions. refresh_channels can retry later. It makes at most five attempts per candidate
(four retries); each candidate has its own retry counter. DM-name lookup keeps
the existing registration give-up behavior: one failed name can exhaust the
wait budget; later DMs still attempt their name lookup and use their user IDs if it fails, without further retry waits.
With an explicit policy, a repeated pagination cursor in conversation listings,
directory lookups and backscroll fails instead of looping, even on the page where
the message or match limit would end the scan. In bounded searches and reads
without a policy, a repeating cursor runs until the page limit unless the
match or message limit stops it first. The result explicitly reports that
the scan is incomplete.

## Bounded pagination

Listings and bounded directory searches have a default ceiling of **1,000 successful Slack pages** (configurable up to 10,000) per
operation; backscroll defaults to **100 pages**, in addition to its existing
message limit. These bounds apply in both legacy and explicit-policy mode, except
that embedded `SlackAdapter.findUsers` without a policy keeps main's unbounded
pagination (see below). Cursor-cycle refusal is policy-only.

The page limits bound background registration and backscroll requests. Interactive
`list_channels`, `find_user` and `refresh_channels` still have a **25-second call
budget**, with a 10-second request timeout and at most 5 seconds of rate-limit
waiting per call. If a rate limit or the deadline stops a page request first,
`find_user` and legacy conversation listings return an error, not partial
results. With an explicit policy, `list_channels` and `refresh_channels`
instead report an incomplete scan when a rate limit or the deadline stops a
page or candidate check. They return the rows admitted so far unless the
token's readable conversation types changed during the scan, in which case
those rows are discarded. The default 1,000-page ceilings are unlikely to be
reached interactively. Lowering a ceiling can make a page-limit stop more
likely but does not guarantee complete discovery. Retrying starts the scan
over.

| Optional environment variable | Default |
| --- | ---: |
| `SLACK_CONVERSATION_PAGE_LIMIT` | 1000 |
| `SLACK_USER_PAGE_LIMIT` | 1000 |
| `SLACK_BACKSCROLL_PAGE_LIMIT` | 100 |

Values must be canonical decimal integers from **1 to 10000**. Empty values,
whitespace, signs, fractions, leading zeros and out-of-range values refuse
startup before connecting; there is no unlimited sentinel. Library overrides
use the same range. `SLACK_BACKSCROLL_LIMIT` still controls message count.

Pages include empty responses and responses discarded when token scopes change.
Membership, access-policy and query filtering happen after page selection: a
large workspace may have many public channels but few joined channels in the
portion scanned. A small or empty partial result does not prove absence.

When a page limit is reached, `list_channels` adds an incomplete-listing text block. `find_user` marks partial
results with `truncated: true`, `stopReason` and a note, including its existing
25-match stop when unexamined results remain. Backscroll carries
`truncated="true"` and a visible incomplete-history note only when its page limit stops
it, even if filtering leaves no displayed messages. The note suggests `fetch_history`
only when the host has granted history. Delivery gives up waiting for
backscroll after **5 seconds**; the first rate limit also rejects the fetch. In
either case delivery continues without backscroll or an incomplete note, even
if earlier pages succeeded. With an explicit policy the bounded final admission
still applies: only classified rate-limit, transport and Slack service failures
retain the original event admission only without a known lasting refusal or withdrawn grant; other failures and expired delivery waits drop
and request ACK cleanup, which can itself fail. The timeout stops further backscroll page requests;
after a host disconnect they stop once the server finishes the host request it is
handling, or at the timeout, whichever is first. An in-flight request can still finish. The normal latest-N-message backscroll window is not labelled incomplete. History/thread tools retain
`pagination.scanComplete`, their existing stop reasons and continuation cursors.

Background registration announces the eligible subset and logs incomplete
enumeration, separately from host acceptance. `refresh_channels` marks partial
scans with `truncated: true` and reports unresolved **page-limit-only** background enumeration in
`registration.enumerationIncomplete`; a subsequent complete scan clears that
status. This flag does not describe give-up, cursor-cycle or other registration
errors. `visible` counts conversations observed in that scan. Under a policy,
a refresh also counts already-registered IDs it saw but did not recheck, and
says how many.
A repeated listing or refresh starts over, **not** at a continuation cursor, and
may repeatedly return the same subset. Review the limits with the operator;
increasing them cannot guarantee complete discovery or bypass rate limits. In explicit-policy mode at the page cap, scope withdrawals remove retained rows requiring the withdrawn grants; newly granted types are not scanned without another invocation.

The code requests up to 200 rows/page. At full pages, 1,000 pages offer 200,000
raw rows; 10,000 offer two million. These are page-count bounds, **not** response
byte or total-duration bounds. Candidate metadata, retries, response duration
and rate-limit waits add cost. Existing deadlines, retry/give-up behavior and
the fail-closed five-page MPIM membership proof remain unchanged. Explicit policy rejects cursor cycles, malformed listing candidates, malformed directory pages/rows,
backscroll history rows that are not a message object with a Slack timestamp that names a representable date,
and a `next_cursor` that is present but not a string (such as `0` or `null`) on
conversation, directory, history and MPIM membership pages. One page validator checks
the whole page (container, every row, cursor type and repetition) as it arrives, before
any row is used and before a match or message limit, a scope restart, a candidate's
rate limit or the call's deadline can end the scan. `fetch_history` and `fetch_thread`
continue by message timestamp, not by cursor, so that validator doesn't run on their
pages; instead, with a policy, a page whose `has_more` is present but not a boolean,
whose `response_metadata` is present but not an object, or whose `next_cursor` is
present but not a string is refused before any of its rows is taken, and the call
fails rather than reporting `scanComplete: true`. Without a policy, main directory
validation and cursor handling are retained (a falsy cursor ends the scan); a
page ceiling can end a cycle with an explicit incomplete result.

With no access policy, these bounds change the following results from main's;
other listing, directory and history results keep main's API, tool-text and
log bytes:

- `list_channels`: when `conversations.list` still offers a next cursor after
  `SLACK_CONVERSATION_PAGE_LIMIT` pages, the rows found so far come back with an
  incomplete-listing text block instead of the scan continuing. `refresh_channels`
  then adds `truncated: true`, `stopReason: "page_limit"` and the same note;
  background registration logs the stop, and later `refresh_channels` results
  carry `registration.enumerationIncomplete` until a scan ends without it. A
  repeating cursor runs to that limit (main repeated it without end).
- `find_user`: when the 25th match is found and either more members follow it on
  that `users.list` page or the page offers a next cursor, the same 25 users come
  back with `truncated: true`, `stopReason: "match_limit"` and
  `note: "The directory search is incomplete. Stopped at 25 matches. Try a narrower query."`
  (main returned only `found` and `users`). When `users.list` still offers a
  next cursor after `SLACK_USER_PAGE_LIMIT` pages, the result adds
  `truncated: true`, `stopReason: "page_limit"` and a page-limit note; with no
  matches, that `found: false` note says the search is incomplete instead of
  main's "No users matched" text.
- `SlackAdapter.findUsersBounded` (embedded opt-in) returns an array for a
  complete search, or `{ matches, truncated: true, reason, pages, limit }` on
  the same stops as `find_user`. With no policy, `SlackAdapter.findUsers`
  retains the original array result and pagination, even past the configured
  directory page limit. With a policy, both methods use the bounded search.
  For TypeScript embedders, `findUsers` now declares that union in both modes,
  so code that maps its result must narrow it (for example with `Array.isArray`)
  even though it returns an array at runtime when no policy is set.
- `SlackAdapter.fetchHistory` (embedded): a result cut at the message limit,
  which main returned as `{ messages, truncated: true }`, adds
  `stopReason: "message_limit"`; when history still offers a next cursor after
  `SLACK_BACKSCROLL_PAGE_LIMIT` pages, it returns
  `{ messages, truncated: true, stopReason: "page_limit" }` instead of
  continuing. `fetchSlackHistory` returns the same `stopReason` values and stops
  at `maxPages` (default 100).
- Delivered backscroll stopped by its page limit carries `truncated="true"` and
  a visible note.

Slack recommends [100–200 rows per cursor page](https://docs.slack.dev/apis/web-api/pagination/).
[Conversation listings](https://docs.slack.dev/reference/methods/conversations.list/)
and [user listings](https://docs.slack.dev/reference/methods/users.list/) are Tier 2
(20+ calls/minute): for background registration, 1,000 pages represent roughly
50 minutes at 20/minute, not a latency guarantee or an interactive call duration. [History](https://docs.slack.dev/reference/methods/conversations.history/)
is normally Tier 3 (50+ calls/minute), with
[distribution-specific limits](https://docs.slack.dev/changelog/2025/05/29/rate-limit-changes-for-non-marketplace-apps/)
of 15 objects/request and one request/minute for affected installations. Theoretical page counts do not imply delivery can wait for them: on a
one-request/minute installation, a rate limit on page two drops the backscroll;
the 100-page default also bounds sparse/empty-page traversal. These defaults are
server safety choices, not Slack guarantees of workspace coverage.

## Tests

```bash
npm test
```

## Contributing

See [CONTRIBUTING.md](CONTRIBUTING.md). A change an operator, a host or an
agent would notice lands with a changelog fragment in
[`changelog.d/`](changelog.d/README.md).

## Provenance

The Slack domain logic (Socket Mode event handling, mrkdwn formatting,
cursor-drained history pagination, attachment URL allowlisting) was salvaged
from zulip-mcp PR #8's multi-platform branch and re-homed here as a
standalone MCPL server following discord-mcpl's structure.

The MCPL 0.5 policy handshake (`src/grant.ts`, `src/errors.ts`, and the
`featureSets/update` wiring in `src/server.ts`) is ported from zulip-mcp's
`src/grant.ts`, which is itself protocol-generic — no Zulip-specific logic —
built on `@animalabs/mcpl-core`'s `grantFromUpdate`/`capabilityGranted`/
`deriveFeatureSets`.

With an explicit policy, delivery runs one final fresh admission before committing
headers, subscriptions or routing; preliminary subscription and first-interaction
checks can occur earlier. The result supplies the label without awaiting DM names.
Rate limits receive at most two retries with a combined two-second retry-wait
budget. Delivery waits five seconds, not a cancellation deadline for the underlying
request or its retries. A classified rate-limit, transport or Slack-service failure
within that wait can retain initial admission only when no lasting refusal or grant
withdrawal is known. Missing/unverified results, unclassified errors, lasting refusals,
shutdown and expiry of the five-second wait drop the event and request ACK cleanup; fresh write admission may refuse cleanup and leave the reaction visible.
Optional backscroll failure omits context; its lasting admission refusal vetoes
transient fallback. A successful final admission may establish recovered access.
With the policy unset, the page-limit, `match_limit` and `message_limit` results listed under Bounded pagination above differ from main; directory validation otherwise retains main behavior. With a policy installed, attachment hints use conversation and file IDs; byte access requires fresh conversation and file-association checks.

With explicit policy, conversation listings make one fresh serial metadata
request per eligible candidate. Foreground list/refresh candidates share the
1.2-second inbound admission pacer within their 25-second call (about 13
candidates fit with fast responses and no other traffic). If a rate limit or
the deadline stops a `conversations.list` page or candidate check, the scan
returns the rows admitted so far with an explicit incomplete notice. Without
a policy, a rate limit or deadline that stops a page fails the call instead.
A new call starts over, but refresh skips already registered IDs before
candidate checks. Background registration shares
the 1.2-second inbound admission pacer and announces descriptors after the
whole scan: 100 candidates need roughly 119 seconds plus Slack latency and
contention. Refresh is unavailable until that registration finishes.
