- New tool `upload_file`: posts a file to a channel or DM, optionally into a
  thread (`messageId`) and with a comment. Supply a `filename` and
  exactly one of `content` (UTF-8 text) or `contentBase64` (canonical RFC
  4648 base64, padded where required, without whitespace or a data-URI
  prefix, on one line). Empty content, and text holding a lone UTF-16
  surrogate, are refused, and so is an optional argument that isn't a string;
  JSON null counts as not given, and so does an empty `messageId`, `title` or
  `comment`. An empty `filename`, `content` or `contentBase64` is refused.
  This server caps inline content at 5 MiB (5,242,880 bytes after encoding
  or decoding). It reads no filesystem path unless the operator enables
  path uploads, which may give `path` instead (see that entry). The same write rules
  as `send_message` apply
  (`SLACK_SEND_CHANNELS`, `SLACK_DISABLE_DMS`), the tool is in the
  `slack.messaging` feature set and classed `comms` (with `files` when path
  uploads are enabled), and rollback attempts
  to delete uploads made after the checkpoint, with `files.delete` and the
  same write rules, and the message that shared the file, which holds the
  comment, when Slack's answer names it; when it doesn't, the rollback's
  answer says the comment may remain, and that `delete_message` may delete
  it. As for sent messages, uploads are tracked for the life of the server
  process, across host reconnects. The upload runs in Slack's three steps,
  each request under the call's time. A failure in any of them says whether
  the file may have been shared, and if it may, what to check before
  uploading again, unless it's an error the explainer doesn't know, which
  passes through as it came. A refusal by the workspace's settings
  says what they allow, one by its file storage limit says so, and each
  says that calling again won't change it.
  Once the first step has given the file its ID, a failed upload's file is
  rolled back like a sent one's.
  **Operators:** the tool needs `files:write` on the bot token. After
  adding that scope, reinstall the app to the workspace through Slack's
  OAuth flow so the installed token receives it; otherwise legacy uploads receive Slack `missing_scope`; explicit policy refuses locally before requesting an upload.
