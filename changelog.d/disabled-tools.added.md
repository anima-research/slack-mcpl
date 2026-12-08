- Operators can set `SLACK_DISABLED_TOOLS` to comma-separated exact tool names
  to hide them from tool listings and refuse direct calls in MCP and MCPL.
  Unset disables no tool; a set value naming no tool, or naming an
  unknown tool, stops startup with a diagnostic naming the bad value and the
  valid tool names. Startup logs the effective disabled set (`none` when
  unset). Every `tools/call` is affected, whoever sends it; refusals explain
  that nothing ran and that retrying cannot override operator policy.
  Server-initiated Slack operations and non-tool host protocol requests
  (including automatic backscroll, acknowledgement reactions, MCPL
  `channels/publish` and `state/rollback`) are not directly blocked.
  - MCPL: `slack.history` and `slack.subscriptions` disappear from the manifest
    and grant declarations when all their tools are disabled. `slack.messaging`
    stays, for inbound delivery and publishing, and no longer requires the
    `tools` capability when operator controls and DM policy leave it no
    offered tools.
  - Disabling either `subscribe_channel` or `unsubscribe_channel` also stops
    new mention-triggered auto-subscriptions and their subscription note.
    Existing (including persisted) subscriptions, member-channel delivery,
    mentions and DMs are unchanged. To undo a subscription change while the
    opposite tool is disabled, re-enable it or stop the server and edit
    `SLACK_SUBSCRIPTIONS_FILE`; without a subscriptions file, changes last
    only until restart. Mute results say which of these applies.
  - Server-authored guidance (argument, attachment, channel-open, error,
    access-policy refusal, rollback and backscroll) leaves out tools this
    setting disables. Naming another source instead is best effort: some
    guidance names an ID shown in a delivered message, a sending tool's
    result, or someone with Slack access, and some message-ID, thread-parent
    ID, read-bound (`oldest`, `latest`) and user-ID hints, and Slack's
    timestamp explanation, also name `fetch_history` or `fetch_thread` when
    it is still enabled. Not every hint does: with `find_user` disabled, a
    read's `authorIds` refusals name no read tool. A named source may not have
    the ID needed. Under an access policy, an uncertain
    `send_dm` outcome in a DM whose history the bot's scopes can read says,
    when `fetch_history` is disabled, that the operator disabled the history
    read that could confirm it, rather than blaming `send_dm`'s scopes.
    Without an access policy, an uncertain `send_dm` outcome with
    `list_channels` disabled names `fetch_history` for the opened DM's ID
    when `fetch_history` is not disabled too; with both disabled it asks
    someone with Slack access to check.
    Whether a tool counts as disabled here follows this setting, not host
    grants. With nothing disabled, this guidance reads as before. Static tool
    descriptions and schemas may still cross-reference disabled tools.
  - With `delete_message`, `fetch_history` or `fetch_thread` disabled, a
    rollback that leaves a post or upload comment it can't identify asks
    someone with Slack access to check for each one, naming its conversation
    and its thread or the top level (for a post, also the time this server
    recorded it), and says not to delete messages on the strength of that
    notice.
  - With an access policy and `fetch_attachment` disabled, file references in
    history, deliveries and backscroll say only that content is unavailable
    through this server, without a URL.
