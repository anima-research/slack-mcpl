import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { cliInvocation } from './cliHarness.js';
import { toolDefinitions } from '../src/tools.js';
import { startupSettings } from '../src/config.js';

const root = fileURLToPath(new URL('..', import.meta.url));

/** Start the CLI as an operator would, with tokens Slack would reject, so
 *  whatever it reports instead of an API error was checked before connecting.
 *  The test's own SLACK_* variables are left out. */
function startWithAuth(vars: Record<string, string>, auth?: Record<string, unknown>) {
  // Preload production clients with a local auth answer. Any unexpected Web API
  // call fails rather than contacting Slack; no Socket Mode connection starts.
  const preload = auth === undefined ? [] : ['--import', 'data:text/javascript,' + encodeURIComponent(`
    import { WebClient } from ${JSON.stringify(import.meta.resolve('@slack/web-api'))};
    import { SocketModeClient } from ${JSON.stringify(import.meta.resolve('@slack/socket-mode'))};
    import { SlackMcplServer } from ${JSON.stringify(new URL('../src/server.ts', import.meta.url).href)};
    import { SlackAdapter } from ${JSON.stringify(new URL('../src/slack-adapter.ts', import.meta.url).href)};
    WebClient.prototype.apiCall = async function(method) {
      if (method !== 'auth.test') throw new Error('Unexpected API call: ' + method);
      return ${JSON.stringify(auth)};
    };
    SocketModeClient.prototype.start = async function() {};
    SlackMcplServer.prototype.serve = async function() {};
    SlackAdapter.prototype.stop = async function() {};
  `)];
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (value !== undefined && !key.toUpperCase().startsWith('SLACK_') && !['NODE_DEBUG', 'NODE_DEBUG_NATIVE', 'NODE_OPTIONS'].includes(key.toUpperCase())) env[key] = value;
  }
  return spawnSync(process.execPath, ['--import', 'tsx', ...preload, 'src/index.ts', '--stdio'], {
    cwd: root,
    env: { ...env, SLACK_BOT_TOKEN: 'xoxb-0-test', SLACK_APP_TOKEN: 'xapp-0-test', ...vars },
    input: '',
    encoding: 'utf8',
    timeout: 30_000,
  });
}

/** Start the CLI with no inherited SLACK_* settings or real Slack traffic. */
function startWith(vars: Record<string, string>, allowSlackStartup = false) {
  const { args, options } = cliInvocation(vars, allowSlackStartup);
  return spawnSync(process.execPath, args, { ...options, input: '', encoding: 'utf8' });
}

test('a bad switch stops startup with one line, before Slack is contacted', () => {
  const run = startWith({ SLACK_DISABLE_DMS: 'maybe' });
  assert.equal(run.status, 1);
  assert.equal(run.stderr, 'SLACK_DISABLE_DMS must be true or false, got "maybe"\n');
});

test('index refuses a bad disabled tool on one line before contacting Slack', () => {
  const run = startWith({ SLACK_DISABLED_TOOLS: 'send_message,bad\nname' });
  assert.equal(run.status, 1, run.stderr);
  assert.equal(run.stdout, '');
  assert.equal(run.stderr, `SLACK_DISABLED_TOOLS names an unknown tool: "bad\\nname"; tools are ${toolDefinitions.map(tool => tool.name).join(', ')}\n`);
});

test('startup logs that no tools are disabled by default', () => {
  const run = startWith({}, true);
  assert.equal(run.status, 0, run.stderr);
  assert.match(run.stderr, /writes: anywhere; DMs: on; tools off: none\n/);
});

test('startup refuses a missing mode, missing tokens and an empty SLACK_SEND_CHANNELS, each with its own line', () => {
  const tokens = { SLACK_BOT_TOKEN: 'xoxb-0-test', SLACK_APP_TOKEN: 'xapp-0-test' };
  assert.deepEqual(startupSettings([], tokens), { refusal: 'Usage: slack-mcpl --stdio | --tcp <port>' });
  for (const missing of ['SLACK_BOT_TOKEN', 'SLACK_APP_TOKEN'] as const) {
    const rest = Object.fromEntries(Object.entries(tokens).filter(([name]) => name !== missing));
    assert.deepEqual(startupSettings(['--stdio'], rest), {
      refusal: 'SLACK_BOT_TOKEN and SLACK_APP_TOKEN environment variables are required',
    }, missing);
  }
  assert.deepEqual(startupSettings(['--stdio'], { ...tokens, SLACK_SEND_CHANNELS: ' , ' }), {
    refusal: 'SLACK_SEND_CHANNELS is set but names no conversation; unset it to allow writing anywhere',
  });
});

test('startup reads every setting from the command line and the environment', () => {
  const env = {
    SLACK_BOT_TOKEN: 'xoxb-1',
    SLACK_APP_TOKEN: 'xapp-1',
    SLACK_DM_USERS: 'U1, U2',
    SLACK_SEND_CHANNELS: 'C1,,C2',
    SLACK_DISABLE_DMS: 'yes',
    SLACK_SUBSCRIBE_MEMBER_CHANNELS: '1',
    SLACK_ACK_REACTION: ':eyes:',
    SLACK_DISABLED_TOOLS: 'send_dm,upload_file',
  };
  assert.deepEqual(startupSettings(['--tcp', '4100'], env), {
    settings: {
      useStdio: false,
      tcpPort: 4100,
      botToken: 'xoxb-1',
      appToken: 'xapp-1',
      dmUsers: ['U1', 'U2'],
      sendChannels: ['C1', 'C2'],
      disabledTools: ['send_dm', 'upload_file'],
      disableDms: true,
      subscribeMemberChannels: true,
      ackReaction: 'eyes',
      botMessages: undefined,
    },
  });
});

test('each bad switch is refused with one line naming it and its value', () => {
  for (const [name, raw] of [
    ['SLACK_DISABLE_DMS', 'maybe'],
    ['SLACK_DISABLE_DMS', ''],
    ['SLACK_SUBSCRIBE_MEMBER_CHANNELS', ' '],
    ['SLACK_DISABLE_DMS', '\t\n'],
  ]) {
    const started = startupSettings(['--stdio'], { SLACK_BOT_TOKEN: 'xoxb-0-test', SLACK_APP_TOKEN: 'xapp-0-test', [name]: raw });
    assert.deepEqual(started, { refusal: `${name} must be true or false, got ${JSON.stringify(raw)}` }, `${name}=${JSON.stringify(raw)}`);
  }
});

test('a SLACK_DM_USERS that names no user is refused with one line, DMs on or off, and an unset one is no whitelist', () => {
  const tokens = { SLACK_BOT_TOKEN: 'xoxb-0-test', SLACK_APP_TOKEN: 'xapp-0-test' };
  const cases: Array<Record<string, string>> = [
    { SLACK_DM_USERS: '' },
    { SLACK_DM_USERS: ' ' },
    { SLACK_DM_USERS: ',' },
    { SLACK_DM_USERS: ' , ,' },
    { SLACK_DM_USERS: '', SLACK_DISABLE_DMS: 'true' },
  ];
  for (const vars of cases) {
    assert.deepEqual(startupSettings(['--stdio'], { ...tokens, ...vars }), {
      refusal:
        'SLACK_DM_USERS is set but names no user; set it to the user IDs whose DMs it lets through, or unset it so it ' +
        'filters none (SLACK_DISABLE_DMS=true drops every DM)',
    }, JSON.stringify(vars));
  }
  const unset = startupSettings(['--stdio'], tokens);
  assert.ok('settings' in unset, JSON.stringify(unset));
  assert.equal(unset.settings.dmUsers, undefined);
});

test('invalid bot policy stops startup with one line before connecting', () => {
  const run = startWithAuth({ SLACK_BOT_MESSAGES: 'true' });
  assert.equal(run.status, 1);
  assert.equal(run.stdout, '');
  assert.equal(run.stderr, 'SLACK_BOT_MESSAGES must be all or a comma-separated list of bot/user IDs; invalid entry 1: expected a bot/user ID; use uppercase B/U/W-prefixed IDs (for example B123 or U456), or unset it to restore the legacy bot-event filter\n');
});

test('missing bot self identity gives an actionable one-line startup refusal', () => {
  for (const auth of [{ ok: true, user_id: 'UBOT' }, { ok: true, bot_id: 'BSELF' }]) {
    const run = startWithAuth({ SLACK_BOT_MESSAGES: 'all' }, auth);
    assert.equal(run.status, 1);
    assert.equal(run.stdout, '');
    assert.match(run.stderr, /auth\.test.*bot_id.*user_id/);
    assert.match(run.stderr, /unset SLACK_BOT_MESSAGES/);
    assert.ok(!run.stderr.includes('Fatal error'));
    assert.match(run.stderr, /^[^\n]+\n$/, 'exactly one line');
  }
});

test('startup policy log preserves unset output and reports opted-in policies', () => {
  for (const [vars, expected] of [
    [{}, 'DMs: on'],
    [{ SLACK_BOT_MESSAGES: 'all' }, 'bot messages: all'],
    [{ SLACK_BOT_MESSAGES: 'B1,U2' }, 'bot messages: only B1, U2'],
  ] as const) {
    const run = startWithAuth(vars, { ok: true, user_id: 'UBOT', bot_id: 'BSELF', team: 'example' });
    assert.equal(run.status, 0, run.stderr);
    assert.ok(run.stderr.includes(expected), run.stderr);
    if (!vars.SLACK_BOT_MESSAGES) assert.ok(!run.stderr.includes('bot messages:'), run.stderr);
  }
});

test('empty disabled-tools restrictions fail before contacting Slack', () => {
  for (const raw of ['', ' , \t, ']) {
    const run = startWith({ SLACK_DISABLED_TOOLS: raw });
    assert.equal(run.status, 1);
    assert.equal(run.stdout, '');
    assert.equal(run.stderr, `SLACK_DISABLED_TOOLS is set but names no tool: ${JSON.stringify(raw)}; unset it so this setting disables no tool; tools are ${toolDefinitions.map(tool => tool.name).join(', ')}\n`);
  }
});
