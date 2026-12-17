import { paginationSettings, PAGE_SETTINGS, type PaginationLimits } from './pagination.js';
import { parseAccessPolicy, type SlackAccessPolicyConfig } from './access-policy.js';
import { toolDefinitions, validateDisabledTools } from './tools.js';

/** Parse automatic backscroll once at startup; only decimal digits are accepted. */
export function parseBackscrollLimit(raw: string | undefined): number {
  if (raw === undefined) return 50;
  const value = raw.trim();
  if (/^[0-9]+$/.test(value) && Number(value) <= 1000) return Number(value);
  throw new Error(
    `SLACK_BACKSCROLL_LIMIT must be an integer from 0 to 1000 (0 turns automatic backscroll off), got ${JSON.stringify(raw)}`,
  );
}

/** Parse an operator switch. An absent value is off; a present value must
 *  say yes or no so a broken environment template cannot disable a guard. */
export function booleanFlag(name: string, raw: string | undefined): boolean {
  const value = raw?.trim().toLowerCase();
  if (value === undefined || value === 'false' || value === '0' || value === 'no') return false;
  if (value === 'true' || value === '1' || value === 'yes') return true;
  // Quoted as JSON, so whitespace shows and the line stays one line.
  throw new Error(`${name} must be true or false, got ${JSON.stringify(raw)}`);
}

export interface StartupSettings {
  pagination?: Readonly<PaginationLimits>;
  accessPolicy?: SlackAccessPolicyConfig;
  useStdio: boolean;
  tcpPort: number | undefined;
  botToken: string;
  appToken: string;
  dmUsers: string[] | undefined;
  sendChannels: string[] | undefined;
  /** Present only when SLACK_DISABLED_TOOLS is set, which then names at least one tool. */
  disabledTools?: string[];
  disableDms: boolean;
  subscribeMemberChannels: boolean;
  ackReaction: string | undefined;
  backscrollLimit: number;
}

export function startupSettings(
  args: string[],
  env: Record<string, string | undefined>,
): { settings: StartupSettings } | { refusal: string } {
  const useStdio = args.includes('--stdio');
  const tcpIdx = args.indexOf('--tcp');
  const tcpPort = tcpIdx >= 0 ? parseInt(args[tcpIdx + 1], 10) : undefined;
  if (!useStdio && !tcpPort) return { refusal: 'Usage: slack-mcpl --stdio | --tcp <port>' };

  const botToken = env.SLACK_BOT_TOKEN;
  const appToken = env.SLACK_APP_TOKEN;
  if (!botToken || !appToken) return { refusal: 'SLACK_BOT_TOKEN and SLACK_APP_TOKEN environment variables are required' };

  let pagination: Readonly<PaginationLimits>;
  try { pagination = paginationSettings(env); }
  catch (err) { return { refusal: (err as Error).message }; }
  let accessPolicy: SlackAccessPolicyConfig | undefined;
  if (env.SLACK_ACCESS_POLICY !== undefined) {
    let value: unknown;
    try { value = JSON.parse(env.SLACK_ACCESS_POLICY); }
    catch { return { refusal: 'SLACK_ACCESS_POLICY must be valid JSON; value omitted' }; }
    try { accessPolicy = parseAccessPolicy(value); }
    catch (err) {
      return { refusal: `SLACK_ACCESS_POLICY is invalid: ${policyRefusalReason(err instanceof Error ? err.message : '', value)}; value omitted` };
    }
  }
  const list = (raw: string | undefined) => raw?.split(',').map((s) => s.trim()).filter(Boolean);
  const dmUsers = list(env.SLACK_DM_USERS);
  if (env.SLACK_DM_USERS !== undefined && dmUsers!.length === 0) {
    return {
      refusal:
        'SLACK_DM_USERS is set but names no user; set it to the user IDs whose DMs it lets through, or unset it so it ' +
        'filters none (SLACK_DISABLE_DMS=true drops every DM)',
    };
  }
  const sendChannels = list(env.SLACK_SEND_CHANNELS);
  if (env.SLACK_SEND_CHANNELS !== undefined && sendChannels!.length === 0) {
    return { refusal: 'SLACK_SEND_CHANNELS is set but names no conversation; unset it to ' + (accessPolicy ? 'remove this additional write restriction' : 'allow writing anywhere') };
  }
  const disabledTools = [...new Set(list(env.SLACK_DISABLED_TOOLS) ?? [])];
  if (env.SLACK_DISABLED_TOOLS !== undefined && disabledTools.length === 0) {
    // With a policy, refusals never echo values (as for the switches below).
    return { refusal: `SLACK_DISABLED_TOOLS is set but names no tool${accessPolicy ? '; value omitted' : `: ${JSON.stringify(env.SLACK_DISABLED_TOOLS)}`}; unset it so this setting disables no tool; tools are ${toolDefinitions.map(tool => tool.name).join(', ')}` };
  }
  try {
    validateDisabledTools(disabledTools);
  } catch (err) {
    return { refusal: accessPolicy ? (err as Error).message.replace(/: ".*"; tools are /s, '; value omitted; tools are ') : (err as Error).message };
  }
  let backscrollLimit: number;
  let disableDms: boolean;
  let subscribeMemberChannels: boolean;
  try {
    backscrollLimit = parseBackscrollLimit(env.SLACK_BACKSCROLL_LIMIT);
    disableDms = booleanFlag('SLACK_DISABLE_DMS', env.SLACK_DISABLE_DMS);
    subscribeMemberChannels = booleanFlag('SLACK_SUBSCRIBE_MEMBER_CHANNELS', env.SLACK_SUBSCRIBE_MEMBER_CHANNELS);
  } catch (err) {
    // With a policy, refusals never echo values (a pasted credential would otherwise reach stderr).
    return { refusal: accessPolicy ? (err as Error).message.replace(/, got .*$/s, '; value omitted') : (err as Error).message };
  }
  const ackReaction = env.SLACK_ACK_REACTION?.replace(/:/g, '').trim() || undefined;
  return {
    settings: { ...(Object.values(PAGE_SETTINGS).some(name => env[name] !== undefined) ? { pagination } : {}), useStdio, tcpPort, botToken, appToken, dmUsers, sendChannels, ...(env.SLACK_DISABLED_TOOLS !== undefined ? { disabledTools } : {}), disableDms, subscribeMemberChannels, ackReaction, backscrollLimit,
      ...(accessPolicy ? { accessPolicy } : {}) },
  };
}

/** The parser's reason without the rejected value: the field and what it must
 *  be, or the missing and unknown key names. Values are never echoed. */
function policyRefusalReason(message: string, value: unknown): string {
  const m = message.replace(/^Invalid Slack access policy:?\s*/, '');
  const keys = /^missing keys (.*?); unknown keys /.exec(m);
  if (keys) {
    // Unknown key names are never echoed (one could be a pasted credential);
    // a known key with the wrong case is named by its correct spelling.
    const known = ['readJoinedChannels', 'writeChannels', 'dmUsers', 'groupDms'];
    const unknown = value !== null && typeof value === 'object' ? Object.keys(value).filter(key => !known.includes(key)) : [];
    const cased = known.filter(name => unknown.some(key => key.toLowerCase() === name.toLowerCase()));
    return `missing keys ${keys[1]}; ${unknown.length} unknown key${unknown.length === 1 ? '' : 's'}` +
      (cased.length ? ` (check the spelling of ${cased.join(', ')})` : '');
  }
  const entry = /^(readJoinedChannels|writeChannels|dmUsers|groupDms)\[(\d+)\] rejected .*; expected (.+)$/.exec(m);
  if (entry) return `${entry[1]}[${entry[2]}] must be ${entry[3]}`;
  const field = /^(readJoinedChannels|writeChannels|dmUsers|groupDms) (must .+)$/.exec(m);
  if (field) return `${field[1]} ${field[2]}`;
  if (/^readJoinedChannels:false requires /.test(m)) return m;
  return 'expected a JSON object with readJoinedChannels, writeChannels and dmUsers (and optional groupDms)';
}
