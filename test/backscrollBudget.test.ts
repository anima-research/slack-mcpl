import test from 'node:test';
import assert from 'node:assert/strict';
import { backscrollBlock } from '../src/server.js';
import { accessFixture, ownedTest } from './adapterAccessFixture.js';
import { freshServerModule } from './harness.js';

const message = (id: number, content: string) => ({id: `${id}.000001`, timestamp: new Date(id * 1000), authorName: 'Ann', content, attachments: []});
test('oversized backscroll message has an in-position omission placeholder', () => {
  const rows = [message(1, 'old one'), message(2, 'old two'), message(3, 'x'.repeat(33000)), message(4, 'newest')];
  const block = backscrollBlock(rows, {isDM: false}, true);
  assert.ok(Buffer.byteLength(block) <= 32768);
  assert.match(block, /\[backscroll notice: message omitted \(\d+ bytes\); timestamp=1970-01-01T00:00:03\.000Z id=3\.000001; author="Ann"; try fetch_history; follow nextCursor until this id is reached\]/);
  assert.equal(block.split('\n').length, 6, 'four row positions plus opening and closing frame');
  assert.ok(block.includes('old one'));
  assert.ok(block.indexOf('old one') < block.indexOf('old two'));
  assert.ok(block.includes('old two'));
  assert.ok(block.indexOf('old two') < block.indexOf('message omitted'));
  assert.ok(block.indexOf('message omitted') < block.indexOf('newest'));
  assert.match(block, /count="4"/);
  assert.doesNotMatch(block, /1 backscroll messages/);
});
test('thousand-message backscroll keeps a contiguous newest window including placeholders within byte budget', () => {
  const rows = Array.from({length: 1000}, (_, i) => message(i + 1, '😀'.repeat(17000)));
  const block = backscrollBlock(rows, {isDM: false, channelName: 'ops'}, true);
  assert.ok(Buffer.byteLength(block) <= 32768);
  const ids = [...block.matchAll(/id=(\d+)\.000001/g)].map(m => Number(m[1]));
  assert.equal(ids.length, 183, 'maximal retained placeholder window for this fixed frame');
  assert.deepEqual(ids, Array.from({length: ids.length}, (_, i) => 1001 - ids.length + i));
  assert.match(block.split('\n')[1], new RegExp(`^\\[${1000 - ids.length} older backscroll messages not shown; try fetch_history latest=${ids[0]}\\.000001\\]$`));
  assert.equal((block.match(/bytes\).*; try fetch_history/g) || []).length, ids.length);
});
test('older backscroll summary uses singular when one message is outside the window', () => {
  // Large names also count against both placeholder and framing budgets.
  const rows = Array.from({length: 3}, (_, i) => ({...message(i + 1, 'x'.repeat(40000)), authorName: 'A'.repeat(12000)}));
  const block = backscrollBlock(rows, {isDM: true}, true);
  assert.ok(Buffer.byteLength(block) <= 32768);
  assert.match(block, /1 older backscroll message not shown; try fetch_history latest=2\.000001/);
});

test('configured thousand-message backscroll is bounded on first-interaction delivery', async (t) => {
  const { method } = await import('@animalabs/mcpl-core');
  const { connectHost, fakeSlack, initialize, FULL_GRANT, until } = await import('./harness.js');
  const previous = process.env.SLACK_BACKSCROLL_LIMIT;
  process.env.SLACK_BACKSCROLL_LIMIT = '1000';
  t.after(() => {
    if (previous === undefined) delete process.env.SLACK_BACKSCROLL_LIMIT;
    else process.env.SLACK_BACKSCROLL_LIMIT = previous;
  });
  const { SlackMcplServer } = await freshServerModule();
  const { slack, socket } = fakeSlack({historyMessages: Array.from({length: 1000}, (_, i) => ({
    ts: `${1000 - i}.000001`, user: 'U2', text: 'x'.repeat(33000),
  }))});
  const h = connectHost(new SlackMcplServer(slack));
  t.after(() => h.close());
  await initialize(h, true);
  await h.host.sendRequest(method.FEATURE_SETS_UPDATE, {effectiveCapabilities: FULL_GRANT});
  await until(() => h.hostSaw.some(r => r.method === method.CHANNELS_REGISTER), 'registration');
  await socket.emitMessage({type: 'message', channel: 'C1', user: 'U1', ts: '2000.000001', text: '<@UBOT> hi'});
  await until(() => h.hostSaw.some(r => r.method === method.PUSH_EVENT), 'delivery');
  const push = h.hostSaw.find(r => r.method === method.PUSH_EVENT)!.params as {payload: {content: Array<{text: string}>}};
  const block = push.payload.content.map(c => c.text).join('\n').match(/<backscroll [\s\S]*?<\/backscroll>/)![0];
  assert.ok(Buffer.byteLength(block) <= 32768);
  assert.match(block, /\[\d+ older backscroll messages not shown/);
  const older = Number(block.match(/\[(\d+) older backscroll messages not shown/)![1]);
  const ids = [...block.matchAll(/id=(\d+)\.000001/g)].map(m => Number(m[1]));
  assert.equal(ids.length, 184, 'retain the full fixed-fixture placeholder window');
  assert.equal(older + ids.length, 1000, 'configured fetch limit reaches the production frame');
  assert.deepEqual(ids, Array.from({length: ids.length}, (_, i) => older + i + 1));
  assert.equal((block.match(/bytes\).*; try fetch_history/g) || []).length, ids.length);
});

test('backscroll placeholders also preserve positions of messages that fit the full budget individually', () => {
  const rows = Array.from({length: 50}, (_, i) => message(i + 1, 'x'.repeat(1000)));
  for (const row of rows) {
    assert.doesNotMatch(backscrollBlock([row], {isDM: false}), /message omitted/);
  }
  const block = backscrollBlock(rows, {isDM: false}, true);
  assert.ok(Buffer.byteLength(block) <= 32768);
  assert.match(block, /message omitted/);
  assert.match(block, /older backscroll messages not shown; try fetch_history latest=/);
  const ids = [...block.matchAll(/id=(\d+)\.000001/g)].map(m => Number(m[1]));
  assert.equal(ids.length, 32, 'retain every row position that fits this fixed frame');
  assert.equal(ids.at(-1), 50, 'retain the newest message position');
  assert.deepEqual(ids, Array.from({length: ids.length}, (_, i) => 51 - ids.length + i));
});

test('omission markers do not promise history access or whole oversized messages', async (t) => {
  const { method } = await import('@animalabs/mcpl-core');
  const { harness, initialize, FULL_GRANT, until } = await import('./harness.js');
  for (const granted of [false, true]) {
    const h = harness({historyMessages: [{ts: '100.000001', user: 'U2', text: 'x'.repeat(1_100_000)}]});
    t.after(() => h.close());
    await initialize(h, true);
    await h.host.sendRequest(method.FEATURE_SETS_UPDATE, {
      effectiveCapabilities: FULL_GRANT, disabled: granted ? [] : ['slack.history'],
    });
    await until(() => h.hostSaw.some(r => r.method === method.CHANNELS_REGISTER), 'registration');
    await h.socket.emitMessage({type: 'message', channel: 'C1', user: 'U1', ts: '2000.000001', text: '<@UBOT> hi'});
    await until(() => h.hostSaw.some(r => r.method === method.PUSH_EVENT), 'delivery');
    const push = h.hostSaw.find(r => r.method === method.PUSH_EVENT)!.params as {payload: {content: Array<{text: string}>}};
    const block = push.payload.content.map(c => c.text).join('\n').match(/<backscroll [\s\S]*?<\/backscroll>/)![0];
    assert.match(block, /message omitted/);
    if (granted) {
      assert.match(block, /try fetch_history/);
      assert.doesNotMatch(block, /has it/);
    } else {
      assert.doesNotMatch(block, /fetch_history|missing host grant/);
      assert.match(block, /history unavailable: host has not selected feature set slack\.history/);
    }
  }
  const rows = Array.from({length: 1000}, (_, i) => message(i, 'x'.repeat(33000)));
  const defaultBlock = backscrollBlock(rows, {isDM: false});
  assert.doesNotMatch(defaultBlock, /fetch_history/);
  assert.match(defaultBlock, /backscroll notice: message omitted/);
  assert.match(defaultBlock, /history unavailable: host has not selected feature set slack\.history/);
});

test('inactive history omission notices explicitly name the host-selected feature set', () => {
  const rows = Array.from({length: 1000}, (_, i) => message(i + 1, 'x'.repeat(33000)));
  const block = backscrollBlock(rows, {isDM: false}, false);
  assert.match(block, /older backscroll messages not shown; history unavailable: host has not selected feature set slack\.history/);
  assert.match(block, /backscroll notice: message omitted.*history unavailable: host has not selected feature set slack\.history/);
  assert.doesNotMatch(block, /Ann: message omitted|try fetch_history/);
  assert.ok(Buffer.byteLength(block) <= 32768);
});

test('an empty retained window still gives pagination instructions', () => {
  const block = backscrollBlock([{...message(1, 'x'), authorName: 'A'.repeat(40000)}], {isDM: false}, true);
  assert.match(block, /count="0"/);
  assert.match(block, /follow nextCursor until the omitted window is reached/);
  assert.ok(Buffer.byteLength(block) <= 32768);
});


const MENTION_TS = '111.1'; // MENTION_EVENT.ts
const WARNING = '[slack-mcpl] Invalid SLACK_BACKSCROLL_LIMIT: expected a decimal integer from 0 to 1000; using 50';

/** First addressed delivery in C1 through a server built without backscrollLimit. */
async function embeddedFirstMention(t: import('node:test').TestContext, raw: string | undefined) {
  const { harness, initialize, until, FULL_GRANT, MENTION_EVENT } = await import('./harness.js');
  const { method } = await import('@animalabs/mcpl-core');
  if (raw === undefined) delete process.env.SLACK_BACKSCROLL_LIMIT;
  else process.env.SLACK_BACKSCROLL_LIMIT = raw;
  const h = harness({ Server: (await freshServerModule()).SlackMcplServer,
    historyMessages: [{ ts: '100.1', user: 'U2', text: 'earlier context' }] });
  t.after(() => h.close());
  await initialize(h, true);
  await h.host.sendRequest(method.FEATURE_SETS_UPDATE, { effectiveCapabilities: FULL_GRANT });
  await until(() => h.hostSaw.some((r) => r.method === method.CHANNELS_REGISTER), 'registration');
  await h.socket.emitMessage(MENTION_EVENT);
  await until(() => h.hostSaw.some((r) => r.method === method.PUSH_EVENT), 'delivery');
  return h.historyCalls;
}

function restoreLimitAfter(t: import('node:test').TestContext) {
  const previous = process.env.SLACK_BACKSCROLL_LIMIT;
  t.after(() => {
    if (previous === undefined) delete process.env.SLACK_BACKSCROLL_LIMIT;
    else process.env.SLACK_BACKSCROLL_LIMIT = previous;
  });
}

test('a server built without backscrollLimit accepts 0 to turn automatic backscroll off', async (t) => {
  restoreLimitAfter(t);
  const errors = t.mock.method(console, 'error', () => {});
  for (const [raw, expected] of [[undefined, 50], ['0', 0], [' 0 ', 0], ['+0', 0], ['0000', 0], ['7', 7], [' +7 ', 7], ['0050', 50]] as const) {
    const calls = await embeddedFirstMention(t, raw);
    assert.deepEqual(calls, expected === 0 ? [] : [{ channel: 'C1', limit: expected, latest: MENTION_TS }], String(raw));
  }
  assert.equal(errors.mock.calls.filter((c) => String(c.arguments[0]).includes('SLACK_BACKSCROLL_LIMIT')).length, 0);
});

test('a server built without backscrollLimit warns without the value and uses 50 for an invalid one', async (t) => {
  restoreLimitAfter(t);
  const errors = t.mock.method(console, 'error', () => {});
  for (const raw of ['', ' ', '-1', '1001', '0junk', '7junk', '0.5', 'off', 'not-a-limit']) {
    errors.mock.resetCalls();
    const calls = await embeddedFirstMention(t, raw);
    assert.deepEqual(calls, [{ channel: 'C1', limit: 50, latest: MENTION_TS }], raw);
    const warnings = errors.mock.calls.map((c) => c.arguments.join(' ')).filter((line) => line.includes('SLACK_BACKSCROLL_LIMIT'));
    assert.deepEqual(warnings, [WARNING], raw);
  }
});

ownedTest('with an access policy, a server built without backscrollLimit does not throw on or echo an invalid value', async (t) => {
  restoreLimitAfter(t);
  const errors = t.mock.method(console, 'error', () => {});
  process.env.SLACK_BACKSCROLL_LIMIT = 'not-a-limit';
  const { adapter } = accessFixture();
  assert.ok(adapter.hasAccessPolicy);
  const server = new (await freshServerModule()).SlackMcplServer(adapter);
  assert.equal((server as unknown as { backscrollLimit: number }).backscrollLimit, 50);
  const lines = errors.mock.calls.map((c) => c.arguments.join(' '));
  assert.ok(lines.includes(WARNING), lines.join('\n'));
  assert.ok(lines.every((line) => !line.includes('not-a-limit')), lines.join('\n'));
});

test('without backscrollLimit, SLACK_BACKSCROLL_LIMIT is read at the first addressed delivery and kept for the process', async (t) => {
  restoreLimitAfter(t);
  const { harness, initialize, until, FULL_GRANT, MENTION_EVENT } = await import('./harness.js');
  const { method } = await import('@animalabs/mcpl-core');
  const { SlackMcplServer: Server } = await freshServerModule();
  const pushes = (h: { hostSaw: Array<{ method: string }> }) => h.hostSaw.filter((r) => r.method === method.PUSH_EVENT).length;
  process.env.SLACK_BACKSCROLL_LIMIT = '50';
  const h = harness({ Server, subscribeMemberChannels: true });
  t.after(() => h.close());
  await initialize(h, true);
  await h.host.sendRequest(method.FEATURE_SETS_UPDATE, { effectiveCapabilities: FULL_GRANT });
  await until(() => h.hostSaw.some((r) => r.method === method.CHANNELS_REGISTER), 'registration');
  // An ambient delivery does not read the setting.
  await h.socket.emitMessage({ type: 'message', channel: 'C1', user: 'U2', text: 'chatter', ts: '1.1' });
  await until(() => pushes(h) === 1, 'ambient delivery');
  process.env.SLACK_BACKSCROLL_LIMIT = '7';
  await h.socket.emitMessage({ ...MENTION_EVENT, channel: 'C2', ts: '1.2' });
  await until(() => pushes(h) === 2, 'first addressed delivery');
  assert.deepEqual(h.historyCalls, [{ channel: 'C2', limit: 7, latest: '1.2' }]);
  // Read once: a later server from the same module keeps the first value.
  process.env.SLACK_BACKSCROLL_LIMIT = '3';
  const later = harness({ Server });
  t.after(() => later.close());
  await initialize(later, true);
  await later.host.sendRequest(method.FEATURE_SETS_UPDATE, { effectiveCapabilities: FULL_GRANT });
  await until(() => later.hostSaw.some((r) => r.method === method.CHANNELS_REGISTER), 'registration');
  await later.socket.emitMessage(MENTION_EVENT);
  await until(() => pushes(later) === 1, 'later server delivery');
  assert.deepEqual(later.historyCalls, [{ channel: 'C1', limit: 7, latest: MENTION_EVENT.ts }]);
});

test('an explicit backscrollLimit is fixed when the server is built; a later change to the options is not read', async (t) => {
  const { connectHost, fakeSlack, initialize, until, FULL_GRANT, MENTION_EVENT } = await import('./harness.js');
  const { method } = await import('@animalabs/mcpl-core');
  const { SlackMcplServer } = await import('../src/server.js');
  const { slack, socket, historyCalls } = fakeSlack();
  const options = { backscrollLimit: 7 };
  const h = connectHost(new SlackMcplServer(slack, options));
  t.after(() => h.close());
  options.backscrollLimit = 0;
  await initialize(h, true);
  await h.host.sendRequest(method.FEATURE_SETS_UPDATE, { effectiveCapabilities: FULL_GRANT });
  await until(() => h.hostSaw.some((r) => r.method === method.CHANNELS_REGISTER), 'registration');
  await socket.emitMessage(MENTION_EVENT);
  await until(() => h.hostSaw.some((r) => r.method === method.PUSH_EVENT), 'delivery');
  assert.deepEqual(historyCalls, [{ channel: 'C1', limit: 7, latest: MENTION_EVENT.ts }]);
});


test('omission author is quoted once, matching normal name framing', () => {
  const row = {...message(1, 'x'.repeat(33000)), authorName: 'Alice 😀'};
  assert.equal(backscrollBlock([row], {isDM: true}, true),
    '<backscroll dm="true" count="1">\n' +
    '[backscroll notice: message omitted (33053 bytes); timestamp=1970-01-01T00:00:01.000Z id=1.000001; author="Alice 😀"; try fetch_history; follow nextCursor until this id is reached]\n' +
    '</backscroll>');
});
