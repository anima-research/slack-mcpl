import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { cliInvocation } from './cliHarness.js';
import { toolDefinitions } from '../src/tools.js';
import { parseBackscrollLimit, startupSettings } from '../src/config.js';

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
  assert.match(run.stderr, /writes: anywhere; DMs: on; backscroll: 50; tools off: none\n/);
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
    SLACK_BACKSCROLL_LIMIT: ' 7 ',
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
      backscrollLimit: 7,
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

test('backscroll accepts only decimal digits in range, with whitespace trimmed', () => {
  for (const [raw, expected] of [
    [undefined, 50], ['0', 0], ['7', 7], ['50', 50], ['1000', 1000],
    [' 7 ', 7], ['\t0\n', 0], ['0007', 7],
  ] as const) {
    assert.equal(parseBackscrollLimit(raw), expected);
    const started = startupSettings(['--stdio'], {
      SLACK_BOT_TOKEN: 'xoxb-test', SLACK_APP_TOKEN: 'xapp-test', SLACK_BACKSCROLL_LIMIT: raw,
    });
    assert.ok('settings' in started);
    assert.equal(started.settings.backscrollLimit, expected);
  }
});

test('invalid backscroll values refuse startup rather than guessing', () => {
  for (const raw of [
    '', ' ', '\t\n', '-1', '-0', '+7', '1001', '2000', '9'.repeat(400),
    'off', 'false', 'no', 'none', 'abc', '0junk', '7junk', '0.5', '1.5',
    '0x32', '1e3', 'NaN', 'Infinity', '1 0', '1\n0', '７',
  ]) {
    const message = `SLACK_BACKSCROLL_LIMIT must be an integer from 0 to 1000 (0 turns automatic backscroll off), got ${JSON.stringify(raw)}`;
    assert.throws(() => parseBackscrollLimit(raw), { message });
    assert.deepEqual(startupSettings(['--stdio'], {
      SLACK_BOT_TOKEN: 'xoxb-test', SLACK_APP_TOKEN: 'xapp-test', SLACK_BACKSCROLL_LIMIT: raw,
    }), { refusal: message });
    assert.equal(message.split('\n').length, 1);
  }
});

test('bad backscroll stops the CLI with one line before connecting to Slack', () => {
  for (const raw of ['off', '', '\t\n']) {
    const run = startWith({ SLACK_BACKSCROLL_LIMIT: raw });
    assert.equal(run.status, 1);
    assert.equal(run.stdout, '');
    assert.equal(run.stderr, `SLACK_BACKSCROLL_LIMIT must be an integer from 0 to 1000 (0 turns automatic backscroll off), got ${JSON.stringify(raw)}\n`);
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
