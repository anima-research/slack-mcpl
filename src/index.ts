#!/usr/bin/env node
/**
 * Slack MCPL server — CLI entry point.
 *
 * Usage:
 *   slack-mcpl --stdio           # MCP-compatible stdio transport
 *   slack-mcpl --tcp <port>      # TCP transport for MCPL hosts
 *
 * Environment:
 *   SLACK_ACCESS_POLICY - Optional complete JSON policy; intersects legacy DM/write controls.
 *   SLACK_BOT_TOKEN   - Required: bot token (xoxb-…) for Web API calls
 *   SLACK_APP_TOKEN   - Required: app-level token (xapp-…) with connections:write,
 *                       for Socket Mode events (no public webhook URL needed)
 *   SLACK_DM_USERS    - Optional additional restriction:
 *                       comma-separated user-ID whitelist for DMs.
 *                       When set, DMs from anyone else are dropped.
 *   SLACK_BOT_MESSAGES - Optional: all, or comma-separated bot/user IDs.
 *                       Own messages are always dropped; beware bot-to-bot loops.
 *   SLACK_SEND_CHANNELS - Optional additional restriction:
 *                       comma-separated conversation-ID allow-list
 *                       for writes. When set, writes elsewhere are refused.
 *   SLACK_SUBSCRIBE_MEMBER_CHANNELS - Optional: 'true' makes ambient messages eligible, subject to access admission, from
 *                       every channel the bot is a member of; unsubscribe_channel
 *                       then mutes one
 *   SLACK_DISABLED_TOOLS - Optional: comma-separated tool names to hide and refuse
 *   SLACK_DISABLE_DMS - Optional additional restriction:
 *                       'true' drops incoming DMs and refuses DM sends
 *                       and DM history reads.
 *   SLACK_ACK_REACTION - Optional: emoji name (e.g. eyes) put on a message that
 *                       addresses the bot, removed at the bot's next post in
 *                       that conversation that Slack confirms, or after 10
 *                       minutes.
 *   SLACK_SUBSCRIPTIONS_FILE - Optional: JSON file persisting ambient-channel
 *                       subscriptions across restarts
 *   SLACK_BACKSCROLL_LIMIT   - Optional: messages fetched for addressed delivery
 *                       before any accepted delivery in that conversation (default 50)
 */

import * as net from 'node:net';
import { McplConnection } from '@animalabs/mcpl-core';
import { connectSlack } from './slack-adapter.js';
import { SlackMcplServer } from './server.js';
import { SlackAccessPolicy } from './access-policy.js';
import { StartupRefusal, startupSettings } from './config.js';
import { serveTcp } from './tcp.js';

async function main(): Promise<void> {
  const startup = startupSettings(process.argv.slice(2), process.env);
  if ('refusal' in startup) {
    console.error(startup.refusal);
    process.exit(1);
  }
  const { useStdio, tcpPort, botToken, appToken, dmUsers, sendChannels, disableDms, subscribeMemberChannels, disabledTools = [], ackReaction,
    accessPolicy, pagination, botMessages } =
    startup.settings;

  // Connect Slack first: auth.test resolves the bot's identity, then Socket
  // Mode comes up so no events are missed once the host attaches.
  const slack = await connectSlack({ botToken, appToken, ackReaction, pagination,
    accessPolicy, dmUsers, sendChannels, disableDms, botMessages });
  const server = new SlackMcplServer(slack, {
    subscribeMemberChannels,
    disabledTools,
  });
  await slack.start();
  console.error(
    `[slack-mcpl] Slack connected as bot ${slack.botUserId} in workspace "${slack.teamName}"`,
  );
  const botStatus = botMessages ? `bot messages: ${botMessages === 'all' ? 'all' : 'only ' + botMessages.join(', ')}` : '';
  if (accessPolicy) {
    const effective = new SlackAccessPolicy(accessPolicy).capabilities(disableDms, dmUsers, sendChannels);
    const targets = [...effective.pins, ...(effective.dmTargets ?? [])];
    console.error(
      `[slack-mcpl] access policy: explicit; joined-channel reads: ${accessPolicy.readJoinedChannels ? 'on' : 'off'}; effective DM peers: ${effective.peers.length}; group DMs: ${effective.groups.length}; ` +
      `write intersection: ${targets.join(', ') || (effective.dmWrites ? 'admitted DMs only' : 'no writable conversation')}` +
      `${effective.dmWrites && !sendChannels?.length ? '; admitted DM writes also allowed' : ''}. ` +
      'These are configuration hints; conversation content reads and writes require fresh admission and scopes; send_dm opens the peer DM to learn its ID before exact destination admission, so a later refusal can leave that DM open. Local subscription edits do not perform Slack admission. ' +
      'find_user searches the workspace directory with users:read, outside conversation confinement.' +
      (botStatus ? ` ${botStatus}` : ''),
    );
    console.error(`[slack-mcpl] tools off: ${disabledTools.join(', ') || 'none'}`);
  }
  else console.error(
    `[slack-mcpl] writes: ${sendChannels?.length ? `only ${sendChannels.join(', ')}` : 'anywhere'}; ` +
      `DMs: ${disableDms ? 'off' : 'on'}; tools off: ${disabledTools.join(', ') || 'none'}` +
      (botStatus ? `; ${botStatus}` : ''),
  );

  // Clear pending acknowledgement reactions and thread statuses before exiting,
  // for 5 s at most: a Slack request can take up to its 10-second timeout to
  // fail; unfinished reactions remain, and statuses last until Slack clears them.
  let stopping = false;
  const shutdown = () => {
    if (stopping) return;
    stopping = true;
    setTimeout(() => process.exit(0), 5000).unref();
    void slack.stop().finally(() => process.exit(0));
  };
  process.once('SIGTERM', shutdown);
  process.once('SIGINT', shutdown);

  if (useStdio) {
    // Stdio transport — single client, MCP-compatible
    // Log to stderr (stdout is the protocol channel)
    console.error('[slack-mcpl] Starting on stdio');
    const conn = McplConnection.fromStreams(process.stdin, process.stdout);
    await server.serve(conn);
    shutdown(); // the host closed stdin, or stdin or stdout failed
  } else if (tcpPort) {
    // TCP transport — single client
    console.error(`[slack-mcpl] Listening on TCP port ${tcpPort}`);
    const tcpServer = net.createServer();
    tcpServer.listen(tcpPort, '127.0.0.1');

    // A failure to listen (the port taken) emits 'error' with no listener
    // yet, which ends the process, as it should. serveTcp's own listener
    // goes on only once it's listening.
    await new Promise<void>((resolve) => tcpServer.once('listening', resolve));

    // One client at a time, for as long as the process runs.
    serveTcp(tcpServer, (conn) => server.serve(conn));
  }
}

main().catch((err) => {
  if (err instanceof StartupRefusal) console.error(err.message);
  else console.error('[slack-mcpl] Fatal error:', process.env.SLACK_ACCESS_POLICY === undefined ? err : err instanceof Error ? err.message : 'Unexpected startup failure');
  process.exit(1);
});
