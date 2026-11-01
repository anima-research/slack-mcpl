`main-legacy-surface.json` is `legacySurfaceProbe()` (test/legacySurfaceProbe.ts)
output with the access policy unset: feature-set descriptions, the plain-MCP
and MCPL `tools/list` results (MCPL adds `refresh_channels`), subscription tool
results, a listing and the legacy backscroll attachment line, captured with
Node v22.23.3 on Linux.

Provenance: it was first captured from an export of main `d885b862`, then
re-pinned when #57 was restacked onto main `6181258e`, with the probe run
against the restacked branch. It therefore also holds that PR's intended
additions (the `remove_reaction` tool and the reaction fields described by
`fetch_history`/`fetch_thread`), which `d885b862` does not have; a capture
from `d885b862` will not reproduce it.

Re-pinned again by #70 (reactor identities), which lengthens the
`fetch_history` and `fetch_thread` descriptions to document `users`,
`usersOmitted` and `usersUnknown`. Recapturing from #57 alone gives the
shorter descriptions; run the probe against #70's branch instead.

To recapture, run the probe on the branch that carries those additions and
write `JSON.stringify(await legacySurfaceProbe(), null, 2)` plus a newline.
