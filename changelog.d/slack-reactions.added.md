- `fetch_history` and `fetch_thread` now include reaction names, counts and
  whether Slack's user list includes this bot (ownership is omitted when unknown,
  not reported as false for a truncated list). Invalid entries are skipped and
  invalid counts omitted. Each message lists at most 20 valid reactions and
  reports how many were omitted, within the existing byte limit.
  Messages without reactions and live incoming messages are unchanged; no new
  scope or API call is needed.
- `remove_reaction` removes the bot's own reaction, with the same arguments,
  `slack.messaging` feature set, `reactions:write` scope and write restrictions
  as `add_reaction`. A missing own reaction succeeds with "Nothing changed:
  message X has no &lt;emoji&gt; reaction from this bot"; removing the ACK emoji
  also retires that message's pending ACK cleanup when it is gone.
  Joining an already-running ACK cleanup that confirms removal or `no_reaction`
  sends no second `reactions.remove`; it returns a successful "Nothing changed"
  once admission is checked again (with an access policy, that check can call
  Slack and can refuse). Joining
  cleanup that gives up after failure, or that an explicit add adopted while its
  removal was in flight, instead makes a fresh removal attempt and reports
  Slack's answer. Manual ACK removal shares the automatic cleanup's
  five-attempt budget and terminal-failure rules; concurrent joiners wait for the in-flight
  removal, then may each retry serially after transient failures.
- When `SLACK_ACK_REACTION` is set, the read and reaction tool descriptions
  name the automatic ACK emoji and explain its lifecycle. Adding it explicitly
  adopts the reaction on success or `already_reacted`, retiring unsent automatic
  cleanup and retries, not a removal already sent. Failed adds do not adopt.
  This also applies after automatic cleanup has finished. Redelivered events
  cannot recreate cleanup for that message for 10 minutes in this process only,
  not across restarts.
- Explicit ACK adoption also covers a delivery installing automatic cleanup
  while the agent's add is in flight: that cleanup waits for Slack's answer to
  the add. Confirmed adoption retires it; a failed add leaves it pending.
- Automatic ACK retries run outside the triggering tool call's deadline; unsent
  manual refusals do not consume the cleanup retry budget. A concurrent removal
  already sent before adoption may still land, but its failure will not retry.
- Confirmed explicit ACK adoption cancels cleanup still waiting for the
  automatic add, including during shutdown. In-flight removals remain joinable,
  but cannot schedule automatic retries after adoption.
- A new explicit ACK-emoji add reports "Reaction added"; an already-present
  ACK reports "ACK adopted" rather than "Nothing changed". Both adopt the ACK.
  When `add_reaction` or `remove_reaction` runs out of call time, its error
  says the time went to waiting behind earlier calls, on requests, or on
  background coordination (the automatic ACK's add or removal), not main's
  "on its own earlier requests". Other tools keep main's wording.
- An unsent manual ACK removal preserves the existing automatic expiry or retry deadline
  using monotonic time, unaffected by wall-clock adjustments.

- ACK cleanup takes over when a joined manual removal was never sent, including
  shutdown. Manual policy refusals preserve expiry and retry deadlines.
  Reaction results qualify cancellation as pending cleanup only; unknown-add
  advice recommends a safe retry without assuming configured ACK state.
