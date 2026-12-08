- **Operators:** opt in to connector-local `upload_file` paths with a
  `SLACK_PATH_UPLOADS` JSON policy or the embedded server's `pathUploads` option.
  Unset remains inline-only. Restricted mode pins one or more absolute directory
  roots (including root aliases), refuses below-root symlinks and parent traversal,
  and uses an isolated Python 3.9+ worker to check descriptor containment before
  reading and before returning bytes on Linux/macOS. Startup looks for that
  Python as `python3` in `/usr/bin`, `/bin`, `/usr/local/bin` and
  `/opt/homebrew/bin`, then in each absolute directory of the connector's
  `PATH` not among them, in order, and uses the first that passes its checks.
  Both enabled modes refuse
  Windows; missing restricted-mode support fails closed without a fallback.
  CLI policy/root/capability errors are refused before Slack authentication,
  without echoing raw configuration or filesystem paths. **Hosts** embedding
  `SlackMcplServer` with restricted path uploads: the server holds a descriptor
  open for each root until `server.close()`, so call it when done with a server.
- **Operators:** explicit `unrestricted` mode permits any regular file readable
  by the connector account, including through symlinks, without a directory
  boundary or Python dependency. On Linux this includes the connector process's
  own `/proc/self/environ`, and therefore its Slack tokens and any other secret
  in its environment. Enable unrestricted mode only where the agent is already
  trusted with those credentials. Both modes bound reads from the opened file
  in bytes, and refuse a read not finished 5 seconds after it started; in
  unrestricted mode, while two path reads in the same JS thread, timed out or
  not and from any server or reader in it, are still waiting on the
  filesystem, a new path read in that thread is refused until one returns
  (the CLI is one thread; a host running servers in several `worker_threads`
  gets two slots in each, so its process can have more than two);
  optional `maxBytes` sets a per-file cap from 1 byte to 1 GiB, defaulting to
  5 MiB. Inline content keeps its 5 MiB cap. Whole files may occupy multiple
  memory copies; this is not a process-memory or concurrency limit.
- Path uploads add the `files` tool class alongside `comms`, may omit `filename`
  to use the path's basename (an explicitly empty `filename` is refused, not
  defaulted; an empty `path` counts as not given, so inline content with it
  is uploaded, and alone it is refused as no source), and retain destination checks before reads and
  uploads, Slack's three-step upload, and rollback. Pinned roots and descriptor
  checks are not immutable snapshots, a perpetual atomic boundary or an OS
  sandbox; hard links, privileged mounts and equivalent account access remain
  outside that boundary.
- The reader's refusals say whether calling again can help: one the agent can
  fix says what to give or check instead, a timed-out read names its 5 s
  limit, and where the operator may be needed (a replaced root, a reader that
  can't start, an unreadable file, a limit to raise) the refusal says to ask
  whoever runs the connector. A root moved, removed or replaced since startup
  is refused as such, and an open or worker out of descriptors or memory as
  the connector's fault. None names a configured root or the refused path; an
  unrestricted read's stat, read or close error gives the system's own
  message, saying calling again may work if the fault was brief and otherwise
  to ask whoever runs the connector to check the filesystem.
