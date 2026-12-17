/**
 * Feature Set Declarations — MCPL 0.5 (SPEC §5.1, §6.1, §6.2).
 *
 * Declares this server's feature sets and builds the manifest
 * (`experimental.mcpl`) presented at `initialize`.
 *
 *   slack.messaging     — real-time delivery + channel management
 *   slack.typing        — optional thread status
 *   slack.history       — reading back through conversations (tools)
 *   slack.subscriptions — ambient-message subscription management (tools)
 *
 * `uses` is a closed vocabulary in 0.5 (§6.2) and derivation is fail-closed
 * (§6.4): an inaccurate declaration disables the feature set. Every path below
 * is justified by a call site, not by aspiration:
 *
 *   channels.register  — registerSlackChannels sends channels/register;
 *                        registerAndNotifyNew sends channels/changed
 *   channels.lifecycle — server.ts handles channels/open and channels/close
 *   channels.publish   — server.ts handles channels/publish
 *   channels.incoming  — handleSlackMessage sends channels/incoming for open channels
 *   pushEvents         — handleSlackMessage sends push/event for addressed
 *                        messages on channels the host has not opened
 *   channels.typing    — server.ts handles channels/typing (a thread status)
 *   tools              — the MCP tool surface of this server
 *
 * Deliberately NOT declared: channels.streaming (the host delivers each reply
 * once, through channels/publish; a streamed copy would post it twice),
 * channels.acknowledge (no handler for
 * channels/acknowledge).
 */

import type { CapabilityPath, FeatureSetDeclaration, McplManifest, TagOntology } from '@animalabs/mcpl-core';

import { toolDefinitions } from './tools.js';

export const MESSAGING_FEATURE_SET = 'slack.messaging';
export const TYPING_FEATURE_SET = 'slack.typing';
export const HISTORY_FEATURE_SET = 'slack.history';
export const SUBSCRIPTIONS_FEATURE_SET = 'slack.subscriptions';

/** MCPL RFC-001 — tags carried on Slack message events (emits umbrellas
 *  directly, so no host-side implication expansion is needed). */
export const SLACK_TAG_ONTOLOGY: TagOntology = {
  coreTags: [
    'chat:addressed', 'chat:mention', 'chat:dm', 'chat:ambient',
    'chat:private', 'chat:from-human', 'chat:thread',
    'chat:has-image', 'chat:has-file',
  ],
  defaultTreatment: [
    { tagsAny: ['chat:addressed'], behavior: 'immediate' },
    { tagsAny: ['chat:ambient'], behavior: { throttle: { perMs: 120000 } } },
  ],
  // Slack-specific extensions (e.g. slack:broadcast) may be emitted in
  // future; consumers should tolerate undeclared tags.
  open: true,
};

export function buildFeatureSets(policy = false, disabledTools: readonly string[] = [], botDelivery = false): Record<string, FeatureSetDeclaration> {
  const messagingUses: CapabilityPath[] = [
    ...(toolDefinitions.some(tool => featureSetForTool(tool.name) === MESSAGING_FEATURE_SET && !disabledTools.includes(tool.name))
      ? ['tools' as const] : []),
    'channels.register',
    'channels.lifecycle',
    'channels.publish',
    'channels.incoming',
    'pushEvents',
  ];

  const sets: Record<string, FeatureSetDeclaration> = {
    [MESSAGING_FEATURE_SET]: {
      description: 'Send, read, react to messages in Slack conversations',
      uses: messagingUses,
      // §8.1: what this server sent since a checkpoint can be undone
      // (state/rollback deletes the bot's own messages and uploaded files).
      rollback: true,
      tagOntology: botDelivery ? { ...SLACK_TAG_ONTOLOGY, coreTags: SLACK_TAG_ONTOLOGY.coreTags!.flatMap(tag =>
        tag === 'chat:from-human' ? [tag, 'chat:from-bot'] : [tag]) } : SLACK_TAG_ONTOLOGY,
    },
    [TYPING_FEATURE_SET]: {
      description: 'Show typing as a status on a pending addressed thread',
      uses: ['channels.typing'],
    },
    [HISTORY_FEATURE_SET]: {
      description: 'Fetch message and thread history from Slack conversations',
      uses: ['tools'],
    },
    [SUBSCRIPTIONS_FEATURE_SET]: {
      description:
        'Manage per-conversation ambient-message subscriptions (which conversations ' +
        'deliver non-mention messages for passive awareness). Mentions and DMs are ' +
        (policy ? 'not affected by subscriptions; all delivery remains subject to access admission and successful forwarding.' :
          botDelivery ? 'not affected by subscriptions; admission controls still apply.' : 'always delivered and are not affected by subscriptions.'),
      uses: ['tools'],
    },
  };
  // Messaging also owns non-tool protocol paths, so it survives an empty tool surface.
  for (const name of [HISTORY_FEATURE_SET, SUBSCRIPTIONS_FEATURE_SET]) {
    if (!toolDefinitions.some(tool => featureSetForTool(tool.name) === name && !disabledTools.includes(tool.name))) {
      delete sets[name];
    }
  }
  return sets;
}

export function buildServerCapabilities(policy = false, disabledTools: readonly string[] = [], botDelivery = false): McplManifest {
  return {
    version: '0.5',
    pushEvents: true,
    channels: {
      register: true,
      lifecycle: true,
      publish: true,
      incoming: true,
      typing: true,
    },
    featureSets: buildFeatureSets(policy, disabledTools, botDelivery),
  };
}

/** Get the feature set that owns a given tool. Returns undefined for tools not gated by a feature set. */
export function featureSetForTool(toolName: string): string | undefined {
  switch (toolName) {
    case 'send_message':
    case 'reply_message':
    case 'upload_file':
    case 'send_dm':
    case 'add_reaction':
    case 'edit_message':
    case 'delete_message':
      return MESSAGING_FEATURE_SET;
    case 'fetch_history':
    case 'fetch_thread':
    case 'fetch_attachment':
      return HISTORY_FEATURE_SET;
    case 'subscribe_channel':
    case 'unsubscribe_channel':
    case 'list_subscriptions':
      return SUBSCRIPTIONS_FEATURE_SET;
    case 'list_channels':
    case 'refresh_channels':
    case 'find_user':
      return undefined; // Not gated by a feature set; operator policy still applies
    default:
      return undefined;
  }
}
