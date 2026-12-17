import test from 'node:test';
import assert from 'node:assert/strict';
import { toolDefinitions } from '../src/tools.js';
import { booleanFlag, startupSettings } from '../src/config.js';

test('bot message policy defaults off and accepts all or bot/user IDs', () => {
  const env = { SLACK_BOT_TOKEN: 'xoxb-test', SLACK_APP_TOKEN: 'xapp-test' };
  for (const [raw, expected] of [[undefined, undefined], [' all ', 'all'], ['B1, U2,W3', ['B1', 'U2', 'W3']]] as const) {
    const started = startupSettings(['--stdio'], { ...env, SLACK_BOT_MESSAGES: raw });
    assert.ok('settings' in started);
    assert.deepEqual(started.settings.botMessages, expected);
  }
  for (const raw of ['', ' ', 'true', 'false', 'ALL', 'B1,,U2', 'all,B1', 'C1', 'name']) {
    const started = startupSettings(['--stdio'], { ...env, SLACK_BOT_MESSAGES: raw });
    assert.ok('refusal' in started, raw);
    assert.match(started.refusal, /SLACK_BOT_MESSAGES must be all or a comma-separated list of bot\/user IDs/);
  }
});

test('operator switches default off only when absent and accept explicit yes/no values', () => {
  assert.equal(booleanFlag('SWITCH', undefined), false);
  for (const raw of ['true', '1', 'yes', ' TRUE ', ' Yes ']) {
    assert.equal(booleanFlag('SWITCH', raw), true, raw);
  }
  for (const raw of ['false', '0', 'no', ' FALSE ', ' No ']) {
    assert.equal(booleanFlag('SWITCH', raw), false, raw);
  }
});

test('operator switches refuse present empty, whitespace, and unrecognized values', () => {
  for (const name of ['SLACK_DISABLE_DMS', 'SLACK_SUBSCRIBE_MEMBER_CHANNELS']) {
    for (const raw of ['', '   ', '\t\n', 'maybe', 'enabled', '2']) {
      assert.throws(() => booleanFlag(name, raw), {
        message: `${name} must be true or false, got ${JSON.stringify(raw)}`,
      });
    }
  }
});

test('bot policy refusal identifies the invalid entry and its position safely', () => {
  const result = startupSettings(['--stdio'], {
    SLACK_BOT_TOKEN: 'xoxb-test', SLACK_APP_TOKEN: 'xapp-test',
    SLACK_BOT_MESSAGES: 'B123,U456,wrong\nentry,B789',
  });
  assert.ok('refusal' in result);
  assert.ok(result.refusal.includes('entry 3'));
  assert.match(result.refusal, /entry 3: expected a bot\/user ID/);
  assert.ok(!result.refusal.includes('wrong'));
  assert.match(result.refusal, /uppercase B\/U\/W-prefixed IDs \(for example B123 or U456\)/);
  assert.equal(result.refusal.split('\n').length, 1);
});

test('bot policy refusal never echoes supplied credentials or control characters', () => {
  for (const value of ['xoxb-FAKE-SECRET', 'xapp-FAKE-SECRET', 'bad\nvalue', '']) {
    const result = startupSettings(['--stdio'], {
      SLACK_BOT_TOKEN: 'fake', SLACK_APP_TOKEN: 'fake', SLACK_BOT_MESSAGES: `B1,${value}`,
    });
    assert.ok('refusal' in result);
    assert.ok(result.refusal.includes(`invalid entry 2: ${value ? 'expected a bot/user ID' : 'empty entry'};`));
    if (value) assert.ok(!result.refusal.includes(value));
    assert.equal(result.refusal.split('\n').length, 1);
  }
});

const tokens = { SLACK_BOT_TOKEN: 'xoxb-test', SLACK_APP_TOKEN: 'xapp-test' };

test('disabled tools parse exact comma-separated names, with empty entries ignored', () => {
  for (const [raw, expected] of [
    [undefined, undefined],
    [' send_message, ,fetch_history,send_message ', ['send_message', 'fetch_history']],
    [toolDefinitions.map(t => t.name).join(','), toolDefinitions.map(t => t.name)],
  ] as const) {
    const result = startupSettings(['--stdio'], { ...tokens, SLACK_DISABLED_TOOLS: raw });
    assert.ok('settings' in result);
    assert.deepEqual(result.settings.disabledTools, expected);
  }
});

test('unknown disabled tool names return a clean refusal naming the bad value', () => {
  for (const bad of ['slack:send_message', 'slack__send_message', 'misspelled', 'SEND_MESSAGE', '*', 'fetch_history fetch_thread', 'bad\nname']) {
    assert.deepEqual(startupSettings(['--stdio'], { ...tokens, SLACK_DISABLED_TOOLS: `send_message,${bad}` }), {
      refusal: `SLACK_DISABLED_TOOLS names an unknown tool: ${JSON.stringify(bad)}; tools are ${toolDefinitions.map(tool => tool.name).join(', ')}`,
    });
  }
});

test('a present disabled-tools value must name at least one tool', () => {
  for (const raw of ['', ' , \t, ']) {
    assert.deepEqual(startupSettings(['--stdio'], { ...tokens, SLACK_DISABLED_TOOLS: raw }), {
      refusal: `SLACK_DISABLED_TOOLS is set but names no tool: ${JSON.stringify(raw)}; unset it so this setting disables no tool; tools are ${toolDefinitions.map(tool => tool.name).join(', ')}`,
    });
  }
});
