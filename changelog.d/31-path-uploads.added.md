- **Operators:** opt in to connector-local `upload_file` paths with a
  `SLACK_PATH_UPLOADS` JSON policy or the embedded server's `pathUploads` option.
  Unset remains inline-only. The policy, `{"mode":"restricted","directories":[...]}`,
  pins one or more absolute directory roots (including root aliases), refuses
  below-root symlinks and parent traversal, and uses an isolated Python 3.9+
  worker to check descriptor containment before reading and before returning
  bytes on Linux/macOS. Startup uses the interpreter the policy's optional
  absolute `python` names, or else the first `python3` in `/usr/bin`, `/bin`,
  `/usr/local/bin` and `/opt/homebrew/bin` that passes its checks; it never
  searches `PATH`. Windows is refused, and missing support fails closed without
  a fallback. CLI policy/root/capability errors are refused before Slack
  authentication, without echoing raw configuration or filesystem paths.
  **Hosts** embedding `SlackMcplServer` with path uploads: the server holds a
  descriptor open for each root until `server.close()`, so call it when done
  with a server.
- **Operators:** any file under a root can be posted to any conversation the
  bot may write to, at the request of anyone whose messages reach the agent.
  `/`, `/proc` and anything under `/proc` are refused as roots, since they hold
  the connector's own environment and Slack tokens, as is a root that is or
  contains the connector's working or home directory, where a host's `.env`
  usually lives. These checks compare paths: no root should contain the
  connector's env file, token files, keys or host configuration, or cover a
  procfs, whole-filesystem or container secret mount. There is no
  mode that reads outside the configured directories: a policy naming
  `"mode":"unrestricted"` stops startup with a refusal that says why. A root
  configured as an alias is resolved at startup; a path through an alias
  re-pointed since is refused until the connector is restarted.
- Optional `maxBytes` sets a per-file cap from 1 byte to 1 GiB, defaulting to
  5 MiB; inline content keeps its 5 MiB cap. The file's bytes must reach Slack
  within the upload POST's 10 s timeout, so the practical limit is what the
  connector's link carries in about 10 s, and the tool's description says so.
  A read not finished 5 seconds after it started is refused. Whole files may
  occupy multiple memory copies; this is not a process-memory or concurrency
  limit.
- Path uploads add the `files` tool class alongside `comms`, may omit `filename`
  to use the path's basename (an explicitly empty `filename` is refused, not
  defaulted; an empty `path` counts as not given, so inline content with it
  is uploaded, and alone it is refused as no source), and retain destination checks before reads and
  uploads, Slack's three-step upload, and rollback. Pinned roots and descriptor
  checks are not immutable snapshots, a perpetual atomic boundary or an OS
  sandbox; hard links, mounts and equivalent account access remain outside
  that boundary.
- The reader's refusals say whether calling again can help: one the agent can
  fix says what to give or check instead, a timed-out read names its 5 s
  limit, and where the operator may be needed (a replaced root or re-pointed
  alias, a reader that can't start, an unreadable file, a limit to raise) the
  refusal says to ask whoever runs the connector. A root moved, removed or
  replaced since startup is refused as such, and a worker out of descriptors
  or memory as the connector's fault. None names a configured root or the
  refused path.
