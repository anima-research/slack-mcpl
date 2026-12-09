import test from 'node:test';
import { performance } from 'node:perf_hooks';
import assert from 'node:assert/strict';
import { ErrorCode } from '@slack/web-api';
import { method } from '@animalabs/mcpl-core';
import { SlackAdapter, type SlackWebLike, withCallTime, assertRequestFits, OutOfCallTime } from '../src/slack-adapter.js';
import { explainSlackError } from '../src/slack-errors.js';
import { SlackMcplServer } from '../src/server.js';
import { toolDefinitions } from '../src/tools.js';
import { featureSetForTool } from '../src/feature-sets.js';
import { SlackAccessPolicy, parseAccessPolicy } from '../src/access-policy.js';
import { TOOL_CLASSES } from '../src/tool-classes.js';
import { connectHost, harness, initialize, FULL_GRANT } from './harness.js';

const args = { channelId: 'C1', messageId: '1.0', emoji: ':eyes:' };
const refusal = (error: string) => Object.assign(new Error(`An API error occurred: ${error}`), {
  code: ErrorCode.PlatformError, data: { ok: false, error },
});
async function call(h: Pick<ReturnType<typeof harness>, 'host'>, name: string, arguments_: Record<string, unknown>) {
  return await h.host.sendRequest('tools/call', { name, arguments: arguments_ }) as {
    isError?: boolean; content: Array<{ text: string }>;
  };
}

for (const name of ['fetch_history', 'fetch_thread']) {
  test(`${name} renders counts, own reactions and a per-message cap without extra Slack reads`, async t => {
    const h = harness({ historyMessages: [{ ts: '1.0', text: 'hello', reactions: [
      { name: 'eyes', count: 7, users: ['UBOT', 'U2'] },
      {}, { name: '' }, { name: 42 },
      ...Array.from({ length: 22 }, (_, i) => ({ name: `emoji_${i}`, count: 3, users: ['U2', 'U3', 'U4'] })),
    ] }] });
    t.after(() => h.close());
    await initialize(h, false);
    const result = await call(h, name, { channelId: 'C1', ...(name === 'fetch_thread' ? { threadTs: '1.0' } : {}) });
    assert.notEqual(result.isError, true);
    const message = JSON.parse(result.content[0]!.text).messages[0];
    assert.equal(message.reactions.length, 20);
    assert.deepEqual(message.reactions[0], { name: 'eyes', count: 7, own: true });
    assert.deepEqual(message.reactions[1], { name: 'emoji_0', count: 3, own: false });
    assert.equal(message.reactionsOmitted, 3);
    // The invalid entries above are dropped and flagged.
    assert.equal(message.reactionsIncomplete, true);
    assert.deepEqual(h.reads, [name === 'fetch_history' ? 'history:C1' : 'replies:C1:1.0']);
    assert.deepEqual(h.reactions, []);
  });

  // Invalid-only collections are flagged reactionsIncomplete (see "flags malformed reactions").
  for (const reactions of [undefined, []]) {
    test(`${name} is byte-identical without reactions (${reactions === undefined ? 'absent' : reactions.length ? 'invalid-only' : 'empty'})`, async t => {
      const h = harness({ historyMessages: [{ ts: '1.0', text: 'hello', ...(reactions ? { reactions } : {}) }] });
      t.after(() => h.close());
      await initialize(h, false);
      const result = await call(h, name, { channelId: 'C1', ...(name === 'fetch_thread' ? { threadTs: '1.0' } : {}) });
      // Literal baseline fields and ordering, captured on upstream before implementation.
      assert.equal(result.content[0]!.text, JSON.stringify({
        messages: [{ id: '1.0', author: 'bot', timestamp: '1970-01-01T00:00:01.000Z', content: 'hello', rootTs: '1.0' }],
        channel: { id: 'C1', writable: true },
        pagination: { scanned: 1, matched: 1, returned: 1, pages: 1, scanComplete: true, stopReason: 'exhausted',
          threadRepliesSearched: name === 'fetch_thread', scope: name === 'fetch_history' ? 'channel_messages' : 'single_thread' },
      }));
    });
  }
}

test('reactions count against the existing maxBytes budget', async t => {
  const h = harness({ historyMessages: Array.from({ length: 20 }, (_, i) => ({ ts: `${i + 1}.0`, text: 'hello',
    reactions: Array.from({ length: 20 }, (_, j) => ({ name: `emoji_${j}`, count: 4, users: ['UBOT'] })),
  })) });
  t.after(() => h.close());
  await initialize(h, false);
  const result = await call(h, 'fetch_history', { channelId: 'C1', maxBytes: 4096 });
  assert.notEqual(result.isError, true);
  assert.ok(Buffer.byteLength(result.content[0]!.text) <= 4096);
  const value = JSON.parse(result.content[0]!.text);
  assert.ok(value.messages.length > 0 && value.messages.length < 20);
  assert.equal(value.pagination.stopReason, 'byte_limit');
});

test('remove_reaction mirrors add_reaction schema, feature set and tool class, and dispatches success', async t => {
  const add = toolDefinitions.find(t => t.name === 'add_reaction')!;
  const remove = toolDefinitions.find(t => t.name === 'remove_reaction')!;
  assert.deepEqual(remove.inputSchema.required, add.inputSchema.required);
  assert.deepEqual(Object.keys(remove.inputSchema.properties), Object.keys(add.inputSchema.properties));
  assert.deepEqual(remove.inputSchema.properties.messageId, { type: 'string', description: 'Message ID (ts) to remove the reaction from' });
  assert.equal(featureSetForTool('remove_reaction'), featureSetForTool('add_reaction'));
  assert.deepEqual(TOOL_CLASSES.remove_reaction, TOOL_CLASSES.add_reaction);
  const h = harness(); t.after(() => h.close());
  await initialize(h, false);
  const result = await call(h, 'remove_reaction', args);
  assert.notEqual(result.isError, true);
  assert.equal(result.content[0]!.text, 'Reaction removed');
  assert.deepEqual(h.reactions, ['remove:C1:1.0:eyes']);
});

function adapterFixture(opts: { sendChannels?: string[]; disableDms?: boolean; error?: string; slowAdd?: Promise<void>; onRemove?: () => Promise<void> } = {}) {
  const calls: string[] = [];
  let error = opts.error;
  const web = {
    conversations: { info: async () => { calls.push('info'); return { channel: { is_im: true } }; } },
    reactions: {
      add: async () => { calls.push('add'); await opts.slowAdd; },
      remove: async ({ name, timestamp }: { name: string; timestamp: string }) => { calls.push(`remove:${timestamp}:${name}`); await opts.onRemove?.(); if (error) throw refusal(error); },
    },
  } as unknown as SlackWebLike;
  const socket = { on() {}, async start() {}, async disconnect() {} };
  const slack = new SlackAdapter(web, socket, 'UBOT', 'test', undefined, opts.sendChannels, opts.disableDms, 'eyes');
  return { slack, calls, setError: (value?: string) => { error = value; } };
}

test('remove_reaction maps no_reaction to success for absent or other-user reactions', async t => {
  const f = adapterFixture({ error: 'no_reaction' });
  const h = connectHost(new SlackMcplServer(f.slack)); t.after(() => h.close());
  await initialize(h, false);
  const result = await call(h, 'remove_reaction', args);
  assert.notEqual(result.isError, true);
  assert.equal(result.content[0]!.text, 'Nothing changed: message 1.0 has no :eyes: reaction from this bot');
});

for (const code of ['missing_scope', 'channel_not_found', 'invalid_name', 'internal_error']) {
  test(`remove_reaction explains ${code} through the shared Slack error path`, async t => {
    const f = adapterFixture({ error: code });
    const h = connectHost(new SlackMcplServer(f.slack)); t.after(() => h.close());
    await initialize(h, false);
    const result = await call(h, 'remove_reaction', args);
    assert.equal(result.isError, true);
    assert.match(result.content[0]!.text, code === 'internal_error' ? /whether the reaction was removed is unknown/ : /No reaction was removed:/);
    if (code === 'internal_error') {
      assert.match(result.content[0]!.text, /remove_reaction succeeds with "Nothing changed"/);
      assert.doesNotMatch(result.content[0]!.text, /reports no_reaction/);
    }
  });
}

test('send-list refusal precedes every Slack call, including the DM lookup', async t => {
  const f = adapterFixture({ sendChannels: ['COTHER'], disableDms: true });
  const h = connectHost(new SlackMcplServer(f.slack)); t.after(() => h.close());
  await initialize(h, false);
  const result = await call(h, 'remove_reaction', args);
  assert.equal(result.isError, true);
  assert.match(result.content[0]!.text, /No reaction was removed: this bot may write only to COTHER/);
  assert.deepEqual(f.calls, []);
});

test('DM writability refusal prevents removal', async t => {
  const f = adapterFixture({ disableDms: true });
  const h = connectHost(new SlackMcplServer(f.slack)); t.after(() => h.close());
  await initialize(h, false);
  const result = await call(h, 'remove_reaction', args);
  assert.equal(result.isError, true);
  assert.deepEqual(f.calls, ['info']);
});

test('disabled feature sets refuse reads and removal before Slack', async t => {
  const h = harness(); t.after(() => h.close());
  await initialize(h, true);
  await h.host.sendRequest(method.FEATURE_SETS_UPDATE, { effectiveCapabilities: FULL_GRANT, disabled: ['slack.messaging', 'slack.history'] });
  for (const name of ['remove_reaction', 'fetch_history', 'fetch_thread']) {
    const result = await call(h, name, { ...args, threadTs: '1.0' });
    assert.equal(result.isError, true);
    assert.match(result.content[0]!.text, /turned off on this host/);
  }
  assert.deepEqual(h.reactions, []);
  assert.deepEqual(h.reads, []);
});

for (const error of [undefined, 'no_reaction']) {
  test(`manual removal retires only the matching ACK (${error ?? 'success'})`, async () => {
    const f = adapterFixture();
    await f.slack.acknowledge('C1', '1.0');
    await f.slack.acknowledge('C1', '2.0');
    f.setError(error);
    const removed = f.slack.removeReaction('C1', '1.0', ':eyes:');
    if (error) await assert.rejects(removed); else await removed;
    f.setError();
    await f.slack.clearAck('C1');
    assert.deepEqual(f.calls, ['add', 'add', 'remove:1.0:eyes', 'remove:2.0:eyes']);
  });
}

test('manual removal waits for a pending ACK add and shares cleanup with clearAck', async () => {
  let release!: () => void;
  const f = adapterFixture({ slowAdd: new Promise<void>(r => { release = r; }) });
  const acked = f.slack.acknowledge('C1', '1.0');
  const removed = f.slack.removeReaction('C1', '1.0', 'eyes');
  await new Promise(r => setImmediate(r));
  assert.deepEqual(f.calls, ['add']);
  const cleared = f.slack.clearAck('C1');
  release();
  await Promise.all([acked, removed, cleared]);
  await f.slack.clearAck('C1');
  assert.deepEqual(f.calls, ['add', 'remove:1.0:eyes']);
});

test('failed manual removal retains ACK cleanup; another emoji does not retire it', async () => {
  const f = adapterFixture();
  await f.slack.acknowledge('C1', '1.0');
  await f.slack.removeReaction('C1', '1.0', 'thumbsup');
  f.setError('internal_error');
  await assert.rejects(f.slack.removeReaction('C1', '1.0', 'eyes'));
  f.setError();
  await f.slack.clearAck('C1');
  assert.deepEqual(f.calls, ['add', 'remove:1.0:thumbsup', 'remove:1.0:eyes', 'remove:1.0:eyes']);
});

test('thread replies have their own reactions, without an omitted count below the cap', async t => {
  const h = harness({ historyMessages: [
    { ts: '1.0', text: 'parent' },
    { ts: '2.0', thread_ts: '1.0', text: 'reply', reactions: [{ name: 'thumbsup', count: 5 }] },
  ] });
  t.after(() => h.close());
  await initialize(h, false);
  const result = await call(h, 'fetch_thread', { channelId: 'C1', threadTs: '1.0' });
  assert.notEqual(result.isError, true);
  const [parent, reply] = JSON.parse(result.content[0]!.text).messages;
  assert.equal(parent.reactions, undefined);
  assert.deepEqual(reply.reactions, [{ name: 'thumbsup', count: 5 }]);
  assert.equal(reply.reactionsOmitted, undefined);
});

for (const botId of [null, '', '   ', 123, {}]) {
  test(`an unknown bot user ID (${JSON.stringify(botId)}) omits ownership in both reads`, async () => {
    const web = { conversations: { history: async () => ({ messages: [
      { ts: '1.0', reactions: [{ name: 'eyes', count: 1, users: ['UBOT'] }] },
    ] }) } } as unknown as SlackWebLike;
    web.conversations.replies = web.conversations.history;
    const slack = new SlackAdapter(web, { on() {}, async start() {}, async disconnect() {} }, botId as string | null, 'test');
    assert.equal(slack.botUserId, null);
    for (const result of [await slack.readHistory('C1', {}), await slack.readThread('C1', '1.0', {})]) {
      assert.deepEqual(result.messages[0]!.reactions, [{ name: 'eyes', count: 1 }]);
    }
});
}

/** Drain asynchronous work started by timer callbacks or JSON-RPC dispatch. */
async function flush() {
  for (let i = 0; i < 10; i++) await new Promise(r => setImmediate(r));
}

test('manual removal joins automatic timer cleanup first, without another Slack call or an error', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let release!: () => void;
  const pending = new Promise<void>(r => { release = r; });
  let present = true;
  const f = adapterFixture({ onRemove: async () => {
    await pending;
    if (!present) throw refusal('no_reaction');
    present = false;
  } });
  const h = connectHost(new SlackMcplServer(f.slack));
  t.after(async () => { release(); await f.slack.stop(); await h.close(); });
  await initialize(h, false);
  await f.slack.acknowledge('C1', '1.0');
  t.mock.timers.tick(10 * 60 * 1000);
  await flush();
  const removed = call(h, 'remove_reaction', args);
  await flush();
  assert.deepEqual(f.calls, ['add', 'remove:1.0:eyes'], 'manual call must wait, not send a competing removal');
  release();
  const result = await removed;
  assert.notEqual(result.isError, true);
  assert.equal(result.content[0]!.text, 'Nothing changed: message 1.0 has no :eyes: reaction from this bot');
  assert.deepEqual(f.calls, ['add', 'remove:1.0:eyes']);
  t.mock.timers.tick(20 * 60 * 1000);
  await flush();
  assert.deepEqual(f.calls, ['add', 'remove:1.0:eyes']);
});

test('manual failure cancels the old expiry and retries on its new timer, then retires cleanup', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const f = adapterFixture({ error: 'internal_error' });
  t.after(() => f.slack.stop());
  await f.slack.acknowledge('C1', '1.0');
  t.mock.timers.tick(9.5 * 60 * 1000);
  await assert.rejects(f.slack.removeReaction('C1', '1.0', 'eyes'));
  f.setError();
  t.mock.timers.tick(30 * 1000);
  await flush();
  assert.deepEqual(f.calls, ['add', 'remove:1.0:eyes'], 'old ten-minute expiry must be cancelled');
  t.mock.timers.tick(30 * 1000 - 1);
  await flush();
  assert.equal(f.calls.length, 2);
  t.mock.timers.tick(1);
  await flush();
  assert.deepEqual(f.calls, ['add', 'remove:1.0:eyes', 'remove:1.0:eyes'], 'retry is due one minute after failure');
  t.mock.timers.tick(20 * 60 * 1000);
  await flush();
  assert.equal(f.calls.length, 3, 'successful timer cleanup must retire the entry');
});

for (const error of ['message_not_found', 'no_reaction']) {
  test(`manual ${error} refusal retires ACK cleanup without a timer retry`, async t => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const f = adapterFixture({ error });
    t.after(() => f.slack.stop());
    await f.slack.acknowledge('C1', '1.0');
    await assert.rejects(f.slack.removeReaction('C1', '1.0', 'eyes'));
    t.mock.timers.tick(20 * 60 * 1000);
    await flush();
    assert.deepEqual(f.calls, ['add', 'remove:1.0:eyes']);
  });
}

test('manual and automatic removal failures share the five-attempt ACK limit', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const f = adapterFixture({ error: 'internal_error' });
  t.after(() => f.slack.stop());
  await f.slack.acknowledge('C1', '1.0');
  for (let i = 0; i < 4; i++) await assert.rejects(f.slack.removeReaction('C1', '1.0', 'eyes'));
  t.mock.timers.tick(60 * 1000);
  await flush();
  assert.equal(f.calls.length, 6, 'four manual attempts plus the fifth automatic attempt');
  for (let i = 0; i < 20; i++) { t.mock.timers.tick(60 * 1000); await flush(); }
  assert.equal(f.calls.length, 6, 'no sixth automatic attempt');
});

test('a fifth manual failure drops cleanup rather than arming a sixth attempt', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const f = adapterFixture({ error: 'internal_error' });
  t.after(() => f.slack.stop());
  await f.slack.acknowledge('C1', '1.0');
  for (let i = 0; i < 5; i++) await assert.rejects(f.slack.removeReaction('C1', '1.0', 'eyes'));
  t.mock.timers.tick(20 * 60 * 1000);
  await flush();
  assert.equal(f.calls.length, 6);
});

test('a manual removal failing during stop leaves no retry timer', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let release!: () => void;
  const pending = new Promise<void>(r => { release = r; });
  const f = adapterFixture({ error: 'internal_error', onRemove: () => pending });
  t.after(() => { release(); });
  await f.slack.acknowledge('C1', '1.0');
  // One observer, calling through: stop's final sweep would hide a re-arm
  // from a calls-only assertion, so count the timers actually armed.
  const timers = t.mock.method(f.slack as unknown as { armAck(channel: string, ts: string, ms: number): ReturnType<typeof setTimeout> }, 'armAck');
  const failed = assert.rejects(f.slack.removeReaction('C1', '1.0', 'eyes'));
  await flush();
  const stopped = f.slack.stop();
  release();
  await Promise.all([failed, stopped]);
  assert.equal(timers.mock.callCount(), 0, 'no retry may be armed once stopping');
  t.mock.timers.tick(20 * 60 * 1000);
  await flush();
  assert.deepEqual(f.calls, ['add', 'remove:1.0:eyes']);
});

for (const name of ['fetch_history', 'fetch_thread']) {
  test(`${name} distinguishes absent from unknown ownership and validates reaction metadata`, async t => {
    const h = harness({ historyMessages: [{ ts: '1.0', reactions: [
      null, 1, 'eyes', [], { name: {} },
      { name: 'own_partial', count: 7, users: ['UBOT'] },
      { name: 'other_complete', count: 1, users: ['U2'] },
      { name: 'unknown_partial', count: 2, users: ['U2'] },
      { name: 'unknown_missing', count: 2 },
      { name: 'unknown_string', count: 1, users: 'notUBOTsuffix' },
      { name: 'unknown_object', count: 1, users: { length: 1, includes: true } },
      { name: 'bad_string_count', count: '1', users: ['U2'] },
      { name: 'bad_infinite_count', count: Infinity, users: ['UBOT'] },
      { name: 'bad_fraction_count', count: 1.5 },
      { name: 'bad_negative_count', count: -1 },
      { name: 'bad_unsafe_count', count: Number.MAX_SAFE_INTEGER + 1 },
      { name: 'missing_count', users: ['U2'] },
    ] }] });
    t.after(() => h.close());
    await initialize(h, false);
    const result = await call(h, name, { channelId: 'C1', ...(name === 'fetch_thread' ? { threadTs: '1.0' } : {}) });
    assert.notEqual(result.isError, true);
    assert.equal(JSON.parse(result.content[0]!.text).messages[0].reactionsIncomplete, true);
    assert.deepEqual(JSON.parse(result.content[0]!.text).messages[0].reactions, [
      { name: 'own_partial', count: 7, own: true },
      { name: 'other_complete', count: 1, own: false },
      { name: 'unknown_partial', count: 2 },
      { name: 'unknown_missing', count: 2 },
      { name: 'unknown_string', count: 1 },
      { name: 'unknown_object', count: 1 },
      { name: 'bad_string_count' },
      { name: 'bad_infinite_count', own: true },
      { name: 'bad_fraction_count' },
      { name: 'bad_negative_count' },
      { name: 'bad_unsafe_count' },
      { name: 'missing_count' },
    ]);
  });
  for (const reactions of [null, 'eyes', { length: 1 }, [null, 'eyes', {}, { name: 1 }, { name: '' }, { name: '  ' }]]) {
    test(`${name} flags malformed reactions ${JSON.stringify(reactions)}`, async t => {
      const h = harness({ historyMessages: [{ ts: '1.0', reactions }] });
      t.after(() => h.close());
      await initialize(h, false);
      const result = await call(h, name, { channelId: 'C1', ...(name === 'fetch_thread' ? { threadTs: '1.0' } : {}) });
      assert.notEqual(result.isError, true);
      const message = JSON.parse(result.content[0]!.text).messages[0];
      assert.equal(message.reactions, undefined);
      assert.equal(message.reactionsOmitted, undefined);
      assert.equal(message.reactionsIncomplete, true);
    });
  }
}

test('read tool descriptions expose reaction fields, cap and unknown ownership', () => {
  for (const name of ['fetch_history', 'fetch_thread']) {
    const description = toolDefinitions.find(t => t.name === name)!.description;
    for (const term of ['reactions', 'reactionsOmitted', 'reactionsIncomplete', 'own', '20', 'unknown', 'reactors: true', 'users', 'usersOmitted', 'usersUnknown', '50', 'untrusted']) assert.ok(description.includes(term));
  }
});

for (const reason of ['is_archived', 'missing_scope', 'stopping', 'exhausted']) {
  test(`joining ACK cleanup dropped for ${reason} still asks Slack and reports its refusal`, async t => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    let release!: () => void;
    const pending = new Promise<void>(r => { release = r; });
    let hold = false;
    const error = reason === 'stopping' || reason === 'exhausted' ? 'internal_error' : reason;
    const f = adapterFixture({ error, onRemove: async () => { if (hold) await pending; } });
    const h = connectHost(new SlackMcplServer(f.slack));
    t.after(async () => { release(); await f.slack.stop(); await h.close(); });
    await initialize(h, false);
    await f.slack.acknowledge('C1', '1.0');
    if (reason === 'exhausted') {
      for (let i = 0; i < 4; i++) await assert.rejects(f.slack.removeReaction('C1', '1.0', 'eyes'));
    }
    hold = true;
    t.mock.timers.tick((reason === 'exhausted' ? 1 : 10) * 60 * 1000);
    await flush();
    const before = f.calls.length;
    const removed = call(h, 'remove_reaction', args);
    await flush();
    assert.equal(f.calls.length, before, 'manual removal waits for the automatic outcome');
    const stopped = reason === 'stopping' ? f.slack.stop() : undefined;
    release();
    const result = await removed;
    await stopped;
    assert.equal(result.isError, true, 'dropping cleanup does not prove the reaction is gone');
    assert.match(result.content[0]!.text, new RegExp(`An API error occurred: ${error}`));
    assert.equal(f.calls.length, before + 1, 'manual call must obtain its own Slack answer');
    t.mock.timers.tick(20 * 60 * 1000);
    await flush();
    assert.equal(f.calls.length, before + 1, 'terminal cleanup remains retired');
  });
}

test('joining automatic no_reaction confirms absence without a second Slack call', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let release!: () => void;
  const pending = new Promise<void>(r => { release = r; });
  const f = adapterFixture({ error: 'no_reaction', onRemove: () => pending });
  const h = connectHost(new SlackMcplServer(f.slack));
  t.after(async () => { release(); await f.slack.stop(); await h.close(); });
  await initialize(h, false);
  await f.slack.acknowledge('C1', '1.0');
  t.mock.timers.tick(10 * 60 * 1000);
  await flush();
  const removed = call(h, 'remove_reaction', args);
  await flush();
  release();
  const result = await removed;
  assert.notEqual(result.isError, true);
  assert.equal(result.content[0]!.text, 'Nothing changed: message 1.0 has no :eyes: reaction from this bot');
  assert.deepEqual(f.calls, ['add', 'remove:1.0:eyes']);
});

test('overlapping manual removals share confirmed ACK removal at the adapter', async t => {
  let release!: () => void;
  const pending = new Promise<void>(r => { release = r; });
  let present = true;
  const f = adapterFixture({ onRemove: async () => {
    await pending;
    if (!present) throw refusal('no_reaction');
    present = false;
  } });
  t.after(async () => { release(); await f.slack.stop(); });
  await f.slack.acknowledge('C1', '1.0');
  const first = f.slack.removeReaction('C1', '1.0', 'eyes');
  await flush();
  const second = f.slack.removeReaction('C1', '1.0', 'eyes');
  await flush();
  assert.deepEqual(f.calls, ['add', 'remove:1.0:eyes']);
  const results = Promise.all([first, second]);
  release();
  assert.deepEqual(await results, [true, false], 'the joining caller reports Nothing changed');
  assert.equal(present, false);
  assert.deepEqual(f.calls, ['add', 'remove:1.0:eyes'], 'exactly one reactions.remove');
});

for (const alreadyPresent of [true, false]) {
  test(`agent adopts the ACK through the real server (${alreadyPresent ? 'already_reacted' : 'success'})`, async t => {
    let present = false;
    const effects: string[] = [];
    const web = {
      reactions: {
        add: async () => {
          effects.push('add');
          if (present) throw refusal('already_reacted');
          present = true;
        },
        remove: async () => { effects.push('remove'); present = false; },
      },
    } as unknown as SlackWebLike;
    const slack = new SlackAdapter(web, { on() {}, async start() {}, async disconnect() {} }, 'UBOT', 'test',
      undefined, undefined, false, 'eyes');
    const h = connectHost(new SlackMcplServer(slack));
    t.after(async () => { await h.close(); await slack.stop(); });
    await initialize(h, false);
    await slack.acknowledge('C1', '1.0');
    if (!alreadyPresent) present = false; // e.g. another client removed the ACK
    const result = await call(h, 'add_reaction', args);
    assert.notEqual(result.isError, true);
    await slack.clearAck('C1'); // next confirmed post's cleanup
    assert.equal(present, true, 'the adopted reaction must survive cleanup');
    assert.deepEqual(effects, ['add', 'add']);
  });
}

test('agent adoption waits for in-flight ACK removal before re-adding', async t => {
  let release!: () => void;
  const f = adapterFixture({ onRemove: () => new Promise<void>(r => { release = r; }) });
  t.after(async () => { release?.(); await f.slack.stop(); });
  await f.slack.acknowledge('C1', '1.0');
  const clearing = f.slack.clearAck('C1');
  await flush();
  const adopting = f.slack.addReaction('C1', '1.0', ':eyes:');
  await flush();
  assert.deepEqual(f.calls, ['add', 'remove:1.0:eyes']);
  release();
  await Promise.all([clearing, adopting]);
  await f.slack.clearAck('C1');
  assert.deepEqual(f.calls, ['add', 'remove:1.0:eyes', 'add']);
});

for (const outcome of ['already_reacted', 'success', 'invalid_name', 'expiry'] as const) {
  test(`ACK cleanup starting during server adoption preserves the result (${outcome})`, async t => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    let present = false;
    let release!: () => void;
    let adds = 0;
    const effects: string[] = [];
    const web = { reactions: {
      add: async () => {
        effects.push('add');
        if (++adds === 1) { present = true; return; }
        const already = present;
        await new Promise<void>(resolve => { release = resolve; });
        if (outcome === 'invalid_name') throw refusal('invalid_name');
        if (already) throw refusal('already_reacted');
        present = true;
      },
      remove: async () => { effects.push('remove'); present = false; },
    } } as unknown as SlackWebLike;
    const slack = new SlackAdapter(web, { on() {}, async start() {}, async disconnect() {} }, 'UBOT', 'test',
      undefined, undefined, false, 'eyes');
    const h = connectHost(new SlackMcplServer(slack));
    t.after(async () => { release?.(); await h.close(); await slack.stop(); });
    await initialize(h, false);
    await slack.acknowledge('C1', '1.0');
    if (outcome === 'success') present = false;
    if (outcome === 'expiry') t.mock.timers.tick(10 * 60 * 1000 - 1000);
    const adopting = call(h, 'add_reaction', args);
    await flush();
    assert.ok(release, 'the add must be awaiting its Slack response');
    const clearing = outcome === 'expiry' ? undefined : slack.clearAck('C1');
    if (outcome === 'expiry') t.mock.timers.tick(1000);
    await flush();
    // Release before assertions so even a broken reservation cannot strand the server.
    const duringAdd = [...effects];
    release();
    const result = await adopting;
    await clearing;
    await flush();
    assert.deepEqual(duringAdd, ['add', 'add'], 'cleanup must not overtake the add response');
    if (outcome === 'invalid_name') {
      assert.equal(result.isError, true);
      await slack.clearAck('C1');
      assert.equal(present, false, 'a failed adoption must leave normal cleanup pending');
      assert.deepEqual(effects, ['add', 'add', 'remove']);
    } else {
      assert.notEqual(result.isError, true);
      await slack.clearAck('C1');
      t.mock.timers.tick(20 * 60 * 1000);
      await flush();
      assert.equal(present, true, 'the adopted reaction must survive cleanup');
      assert.deepEqual(effects, ['add', 'add']);
    }
  });
}

for (const ackReaction of [undefined, 'eyes']) {
  test(`offered reaction/read descriptions explain configured ACK (${ackReaction ?? 'unset'})`, async t => {
    const h = harness({ ackReaction }); t.after(() => h.close());
    await initialize(h, false);
    const { tools } = await h.host.sendRequest('tools/list', {}) as { tools: Array<{ name: string; description: string }> };
    for (const name of ['fetch_history', 'fetch_thread', 'add_reaction', 'remove_reaction']) {
      const description = tools.find(tool => tool.name === name)!.description;
      if (ackReaction) {
        assert.match(description, /Reaction added for a new reaction, or ACK adopted when already present/);
        assert.match(description, /eyes/);
        assert.match(description, /added best-effort to addressed messages while they are being handled/);
        assert.match(description, /automatic removal is best-effort after the bot's next confirmed post in that conversation, or after 10 minutes, or when the host rejects the message, unless an explicit add confirms adoption/);
      } else {
        assert.doesNotMatch(description, /added automatically/);
      }
    }
  });
}

test('three manual callers single-flight after the first ACK removal fails', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let releaseFirst!: () => void;
  let releaseSecond!: () => void;
  let attempts = 0;
  const f = adapterFixture({ onRemove: async () => {
    const attempt = ++attempts;
    if (attempt === 1) {
      await new Promise<void>(r => { releaseFirst = r; });
      throw refusal('internal_error');
    }
    if (attempt === 2) await new Promise<void>(r => { releaseSecond = r; });
  } });
  t.after(async () => { releaseFirst?.(); releaseSecond?.(); await f.slack.stop(); });
  await f.slack.acknowledge('C1', '1.0');
  const first = f.slack.removeReaction('C1', '1.0', 'eyes');
  await flush();
  const second = f.slack.removeReaction('C1', '1.0', 'eyes');
  const third = f.slack.removeReaction('C1', '1.0', 'eyes');
  const settled = Promise.allSettled([first, second, third]);
  await flush();
  assert.equal(attempts, 1);
  releaseFirst();
  await flush();
  const duringRetry = attempts;
  releaseSecond();
  const results = await settled;
  assert.equal(duringRetry, 2, 'the third caller must join the second attempt');
  assert.equal(results[0]!.status, 'rejected');
  assert.deepEqual(results.slice(1), [{ status: 'fulfilled', value: true }, { status: 'fulfilled', value: false }]);
  t.mock.timers.tick(20 * 60 * 1000);
  await flush();
  assert.equal(attempts, 2, 'no orphaned retry');
});

for (const name of ['fetch_history', 'fetch_thread']) {
  test(`${name} empty reaction names do not consume the cap`, async t => {
    const h = harness({ historyMessages: [{ ts: '1.0', reactions: [
      ...Array.from({ length: 20 }, () => ({ name: '' })), { name: 'eyes', count: 1, users: ['UBOT'] },
    ] }] });
    t.after(() => h.close());
    await initialize(h, false);
    const result = await call(h, name, { channelId: 'C1', ...(name === 'fetch_thread' ? { threadTs: '1.0' } : {}) });
    const message = JSON.parse(result.content[0]!.text).messages[0];
    assert.deepEqual(message.reactions, [{ name: 'eyes', count: 1, own: true }]);
    assert.equal(message.reactionsOmitted, undefined);
  });
}

for (const emoji of [':eyes:', 'thumbsup::skin-tone-3']) {
  test(`remove invalid_name gives removal-specific advice for ${emoji}`, async t => {
    const f = adapterFixture({ error: 'invalid_name' });
    const h = connectHost(new SlackMcplServer(f.slack)); t.after(() => h.close());
    await initialize(h, false);
    const result = await call(h, 'remove_reaction', { ...args, emoji });
    assert.equal(result.isError, true);
    assert.doesNotMatch(result.content[0]!.text, /has to be added to the workspace first/);
    if (emoji.includes('skin-tone')) assert.match(result.content[0]!.text, /can't be removed here/);
  });
}


test('gate-first addReaction keeps automatic ACK separate from adoption', async t => {
  const f = adapterFixture();
  // Model #56's first await before entering the ACK/adoption implementation.
  const adapter = f.slack as unknown as {
    addReaction(channel: string, ts: string, emoji: string, options?: { automatic?: boolean }): Promise<void>;
  };
  const add = adapter.addReaction.bind(f.slack);
  adapter.addReaction = async (...args) => { await Promise.resolve(); return add(...args); };
  // Do not await a deadlocked stop in the red-before/positional mutant.
  t.after(() => { void f.slack.stop(); });
  let acknowledged = false;
  void f.slack.acknowledge('C1', '1.0').then(() => { acknowledged = true; });
  for (let i = 0; i < 20 && !acknowledged; i++) await new Promise(resolve => setImmediate(resolve));
  assert.equal(acknowledged, true, 'automatic ACK must not await its own added promise');
  await f.slack.clearAck('C1');
  await f.slack.stop();
  assert.deepEqual(f.calls, ['add', 'remove:1.0:eyes']);
});

for (const cleanupFirst of [false, true]) {
  for (const alreadyPresent of [true, false]) {
    test(`redelivery after server adoption preserves ACK${cleanupFirst ? ' after cleanup' : ''} (${alreadyPresent ? 'already_reacted' : 'success'})`, async t => {
      t.mock.timers.enable({ apis: ['setTimeout'] });
      const present = new Set<string>();
      const effects: string[] = [];
      const web = { reactions: {
        add: async ({ channel, timestamp }: { channel: string; timestamp: string }) => {
          const key = `${channel}:${timestamp}`;
          effects.push(`add:${key}`);
          if (present.has(key)) throw refusal('already_reacted');
          present.add(key);
        },
        remove: async ({ channel, timestamp }: { channel: string; timestamp: string }) => {
          const key = `${channel}:${timestamp}`;
          effects.push(`remove:${key}`);
          present.delete(key);
        },
      } } as unknown as SlackWebLike;
      const slack = new SlackAdapter(web, { on() {}, async start() {}, async disconnect() {} }, 'UBOT', 'test',
        undefined, undefined, false, 'eyes');
      const h = connectHost(new SlackMcplServer(slack));
      t.after(async () => { await h.close(); await slack.stop(); });
      await initialize(h, false);
      await slack.acknowledge('C1', '1.0');
      if (cleanupFirst) await slack.clearAck('C1');
      // The already_reacted variant models an own reaction restored by another client.
      if (alreadyPresent) present.add('C1:1.0');
      else present.delete('C1:1.0');
      const result = await call(h, 'add_reaction', args);
      assert.notEqual(result.isError, true);
      if (!alreadyPresent) assert.equal(result.content[0]!.text, 'Reaction added');
      await slack.acknowledge('C1', '1.0'); // Socket Mode redelivery
      await slack.clearAck('C1');
      t.mock.timers.tick(10 * 60 * 1000 - 1);
      await slack.acknowledge('C1', '1.0');
      await slack.clearAck('C1');
      assert.equal(present.has('C1:1.0'), true, 'redelivery must not recreate automatic cleanup');
      const adoptionEffects = ['add:C1:1.0', ...(cleanupFirst ? ['remove:C1:1.0'] : []), 'add:C1:1.0'];
      assert.deepEqual(effects, adoptionEffects);
      // During the marker's lifetime, other conversations/messages still ACK.
      await slack.acknowledge('C2', '1.0');
      await slack.acknowledge('C1', '2.0');
      assert.deepEqual(effects, [...adoptionEffects, 'add:C2:1.0', 'add:C1:2.0']);
      // The marker itself is short-lived.
      t.mock.timers.tick(1);
      await slack.acknowledge('C1', '1.0');
      assert.equal(effects.at(-1), 'add:C1:1.0');
      assert.equal(effects.length, adoptionEffects.length + 3);
    });
  }
}

for (const alreadyPresent of [false, true]) {
  test(`late adapter adoption after stop does not arm a marker (${alreadyPresent ? 'already_reacted' : 'success'})`, async t => {
    let release!: () => void;
    const web = { reactions: { add: async () => {
      await new Promise<void>(resolve => { release = resolve; });
      if (alreadyPresent) throw refusal('already_reacted');
    } } } as unknown as SlackWebLike;
    const slack = new SlackAdapter(web, { on() {}, async start() {}, async disconnect() {} }, 'UBOT', 'test',
      undefined, undefined, false, 'eyes');
    t.after(async () => { release?.(); await slack.stop(); });
    // No pending ACK: stop need not join this direct adapter call.
    const adding = slack.addReaction('C1', '1.0', 'eyes');
    const settled = Promise.allSettled([adding]);
    await flush();
    assert.ok(release);
    await slack.stop();
    release();
    const [result] = await settled;
    assert.equal(result!.status, alreadyPresent ? 'rejected' : 'fulfilled');
    assert.equal((slack as unknown as { ackAdopted: Map<string, unknown> }).ackAdopted.size, 0);
  });
}

for (const prior of ['none', 'cleaned', 'removing'] as const) {
  for (const agentLandsFirst of prior === 'removing' ? [false] : [false, true]) {
    test(`ACK during server adoption preserves reaction (${prior}, agent lands ${agentLandsFirst ? 'first' : 'last'})`, async t => {
      t.mock.timers.enable({ apis: ['setTimeout'] });
      let present = false;
      let adds = 0;
      let removes = 0;
      let releaseAdd: (() => void) | undefined;
      let releaseRemove: (() => void) | undefined;
      const agentAdd = prior === 'none' ? 1 : 2;
      const web = { reactions: {
        add: async () => {
          const isAgent = ++adds === agentAdd;
          const land = () => {
            const existed = present;
            present = true;
            return existed;
          };
          let existed = false;
          if (isAgent) {
            if (agentLandsFirst) existed = land();
            await new Promise<void>(resolve => { releaseAdd = resolve; });
            if (!agentLandsFirst) existed = land();
          } else existed = land();
          if (existed) throw refusal('already_reacted');
        },
        remove: async () => {
          removes++;
          if (prior === 'removing' && removes === 1) {
            await new Promise<void>(resolve => { releaseRemove = resolve; });
          }
          present = false;
        },
      } } as unknown as SlackWebLike;
      const slack = new SlackAdapter(web, { on() {}, async start() {}, async disconnect() {} }, 'UBOT', 'test',
        undefined, undefined, false, 'eyes');
      const h = connectHost(new SlackMcplServer(slack));
      t.after(async () => { releaseAdd?.(); releaseRemove?.(); await h.close(); await slack.stop(); });
      await initialize(h, false);
      if (prior !== 'none') await slack.acknowledge('C1', '1.0');
      let clearing: Promise<void> | undefined;
      if (prior === 'cleaned') await slack.clearAck('C1');
      if (prior === 'removing') {
        clearing = slack.clearAck('C1');
        await flush();
        assert.ok(releaseRemove);
      }
      const adding = call(h, 'add_reaction', args);
      await flush();
      if (prior === 'removing') {
        assert.equal(releaseAdd, undefined, 'adoption must wait for the old cleanup');
        releaseRemove!();
        await clearing;
        await flush();
      }
      assert.ok(releaseAdd, 'agent add must be in flight');
      await slack.acknowledge('C1', '1.0');
      releaseAdd();
      const result = await adding;
      assert.notEqual(result.isError, true);
      assert.match(result.content[0]!.text, agentLandsFirst ? /^Reaction added$/ : /ACK adopted;/);
      const removalsBeforeCleanup = removes;
      await slack.clearAck('C1');
      t.mock.timers.tick(10 * 60 * 1000);
      await flush();
      assert.equal(present, true, 'cleanup must not remove the adopted reaction');
      assert.equal(removes, removalsBeforeCleanup, 'no automatic removal after adoption');
      assert.equal(adds, agentAdd + 1);
    });
  }
}

test('adoption marker is armed only for a confirmed explicit configured ACK emoji', async t => {
  let error: string | undefined;
  const web = { reactions: { add: async () => { if (error) throw refusal(error); } } } as unknown as SlackWebLike;
  const slack = new SlackAdapter(web, { on() {}, async start() {}, async disconnect() {} }, 'UBOT', 'test',
    undefined, undefined, false, 'eyes');
  t.after(() => slack.stop());
  const markers = (slack as unknown as { ackAdopted: Map<string, Map<string, unknown>> }).ackAdopted;
  for (const emoji of ['thumbsup', 'eyes::skin-tone-2']) {
    await slack.addReaction('C1', '1.0', emoji);
    assert.equal(markers.size, 0, emoji);
  }
  error = 'ratelimited';
  await assert.rejects(slack.addReaction('C1', '1.0', ':eyes:'), /ratelimited/);
  assert.equal(markers.size, 0, 'failed add');
  error = undefined;
  await slack.addReaction('C1', '1.0', 'eyes', { automatic: true });
  assert.equal(markers.size, 0, 'automatic ACK');
  await slack.addReaction('C1', '1.0', ':eyes:');
  assert.deepEqual([...markers].map(([channel, messages]) => [channel, [...messages.keys()]]), [['C1', ['1.0']]]);
});

// An ACK installed during an explicit add joins that add's reservation, so no
// sequence these tests can drive confirms an adoption while a removal of the
// current entry is in flight. They confirm it directly to pin the guards kept
// for that case.
const confirmAdoption = (slack: SlackAdapter) =>
  (slack as unknown as { markAdopted(channelId: string, ts: string): void }).markAdopted('C1', '1.0');

test('adoption retires retry of concurrent failed removal', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let present = false, removes = 0;
  let releaseRemove!: () => void;
  const web = { reactions: {
    add: async () => { present = true; },
    remove: async () => {
      removes++;
      await new Promise<void>(r => { releaseRemove = r; });
      throw refusal('ratelimited');
    },
  } } as unknown as SlackWebLike;
  const slack = new SlackAdapter(web, { on() {}, async start() {}, async disconnect() {} }, 'UBOT', 'test',
    undefined, undefined, false, 'eyes');
  t.after(() => slack.stop());
  await slack.acknowledge('C1', '1.0');
  const clearing = slack.clearAck('C1');
  await flush();
  assert.ok(releaseRemove);
  confirmAdoption(slack);
  await slack.clearAck('C1');
  assert.equal(removes, 1, 'confirmed adoption blocks another cleanup while removal is in flight');
  releaseRemove();
  await clearing;
  await slack.clearAck('C1');
  await flush();
  t.mock.timers.tick(60_000);
  await flush();
  assert.equal(removes, 1);
  assert.equal(present, true);
});

for (const manual of [false, true]) test(`removal finalizer drops an entry adopted during its removal (manual=${manual})`, async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let adds = 0, removes = 0;
  let releaseRemove!: () => void, sent!: () => void;
  const removalSent = new Promise<void>(r => { sent = r; });
  const web = { reactions: {
    add: async () => { adds++; },
    remove: async () => {
      if (++removes > 1) return;
      sent();
      await new Promise<void>(r => { releaseRemove = r; });
      throw refusal('ratelimited');
    },
  } } as unknown as SlackWebLike;
  const slack = new SlackAdapter(web, { on() {}, async start() {}, async disconnect() {} }, 'UBOT', 'test',
    undefined, undefined, false, 'eyes');
  t.after(() => slack.stop());
  await slack.acknowledge('C1', '1.0');
  const removing = manual ? assert.rejects(slack.removeReaction('C1', '1.0', 'eyes'), /ratelimited/) : slack.clearAck('C1');
  await removalSent;
  confirmAdoption(slack);
  releaseRemove();
  await removing;
  // Once the adoption marker expires, a redelivery must install a fresh ACK;
  // a leftover agent-owned entry would suppress it.
  t.mock.timers.tick(10 * 60_000 + 1);
  await slack.acknowledge('C1', '1.0');
  assert.equal(adds, 2);
});

for (const outcome of ['applied', 'ratelimited'] as const) {
  test(`ACK installed during an explicit add with no pending ACK waits for its answer (${outcome})`, async t => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    let present = false, adds = 0, removes = 0;
    let release!: () => void;
    const web = { reactions: {
      add: async () => {
        if (++adds === 1) {
          // Slack applies the explicit add but answers late.
          if (outcome === 'applied') present = true;
          await new Promise<void>(r => { release = r; });
          if (outcome === 'ratelimited') throw refusal('ratelimited');
          return;
        }
        if (present) throw refusal('already_reacted');
        present = true;
      },
      remove: async () => { removes++; present = false; },
    } } as unknown as SlackWebLike;
    const slack = new SlackAdapter(web, { on() {}, async start() {}, async disconnect() {} }, 'UBOT', 'test',
      undefined, undefined, false, 'eyes');
    t.after(async () => { release?.(); await slack.stop(); });
    const adding = Promise.allSettled([slack.addReaction('C1', '1.0', 'eyes')]);
    await flush();
    assert.ok(release, 'the explicit add must be awaiting its Slack response');
    await slack.acknowledge('C1', '1.0');
    const clearing = slack.clearAck('C1'); // a confirmed post's cleanup
    await flush();
    const removesDuringAdd = removes;
    release();
    const [result] = await adding;
    await clearing;
    assert.equal(removesDuringAdd, 0, 'cleanup must wait for the explicit add');
    if (outcome === 'applied') {
      assert.equal(result!.status, 'fulfilled');
      await slack.clearAck('C1');
      // The adoption marker now covers a reaction that is still there.
      await slack.acknowledge('C1', '1.0');
      t.mock.timers.tick(10 * 60_000 - 1);
      await flush();
      assert.deepEqual([adds, removes, present], [2, 0, true], 'cleanup must not remove the adopted reaction');
    } else {
      // A failed adoption leaves the ACK's cleanup in place.
      assert.equal(result!.status, 'rejected');
      assert.equal(present, false);
      assert.equal(removes, 1);
    }
  });
}


test('manual removal retry does not inherit the expired host deadline', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  let attempts = 0;
  const f = adapterFixture({ onRemove: async () => {
    assertRequestFits('reactions.remove', 10_000);
    if (++attempts === 1) throw refusal('ratelimited');
  } });
  t.after(() => f.slack.stop());
  await f.slack.acknowledge('C1', '1.0');
  const arrived = Date.now();
  await assert.rejects(withCallTime(arrived, () => f.slack.removeReaction('C1', '1.0', 'eyes')));
  // A real timer fires in the context that armed it; mock timers fire in the
  // ticker's. Tick from the expired call so the retry must detach itself.
  await withCallTime(arrived, async () => { t.mock.timers.tick(60_000); await flush(); });
  assert.equal(attempts, 2);
});

test('unsent manual removal does not exhaust automatic cleanup attempts', async t => {
  let unsent = true;
  const f = adapterFixture({ onRemove: async () => { if (unsent) throw new OutOfCallTime('reactions.remove', 25); } });
  t.after(() => f.slack.stop());
  await f.slack.acknowledge('C1', '1.0');
  for (let i = 0; i < 5; i++) await assert.rejects(f.slack.removeReaction('C1', '1.0', 'eyes'));
  unsent = false;
  // The whole five-try budget remains: four transient failures, then success.
  f.setError('ratelimited');
  for (let i = 0; i < 4; i++) await f.slack.clearAck('C1');
  f.setError(undefined);
  await f.slack.clearAck('C1');
  await f.slack.clearAck('C1');
  assert.equal(f.calls.filter(c => c.startsWith('remove:')).length, 10);
});

test('malformed or duplicate reaction users do not establish absence', async t => {
  const h = harness({ historyMessages: [{ ts: '1.0', text: 'hello', reactions: [
    { name: 'one', count: 2, users: ['U2', 'U2'] },
    { name: 'two', count: 1, users: [''] },
  ] }] });
  t.after(() => h.close());
  await initialize(h, false);
  const result = await call(h, 'fetch_history', { channelId: 'C1' });
  const reactions = JSON.parse(result.content[0]!.text).messages[0].reactions;
  assert.ok(reactions.every((r: object) => !('own' in r)));
});

for (const shutdown of [false, true]) {
  for (const already of [false, true]) {
    test(`confirmed adoption cancels cleanup reserved behind automatic add (shutdown=${shutdown}, already=${already})`, async t => {
      let explicit!: () => void, automatic!: () => void;
      let adds = 0, removes = 0;
      const web = { reactions: {
        add: async () => {
          if (++adds === 1) {
            await new Promise<void>(r => { explicit = r; });
            if (already) throw refusal('already_reacted');
          } else await new Promise<void>(r => { automatic = r; });
        },
        remove: async () => { removes++; },
      } } as unknown as SlackWebLike;
      const slack = new SlackAdapter(web, { on() {}, async start() {}, async disconnect() {} }, 'UBOT', 'test',
        undefined, undefined, false, 'eyes');
      t.after(() => slack.stop());
      const adopting = slack.addReaction('C1', '1.0', 'eyes');
      const adopted = already ? assert.rejects(adopting, /already_reacted/) : adopting;
      await flush();
      assert.ok(explicit);
      const acknowledging = slack.acknowledge('C1', '1.0');
      await flush();
      assert.ok(automatic);
      const clearing = shutdown ? slack.stop() : slack.clearAck('C1');
      explicit();
      await adopted;
      automatic();
      await Promise.all([acknowledging, clearing]);
      await slack.clearAck('C1');
      assert.equal(removes, 0);
    });
  }
}

test('adopted entry keeps sent removal joinable and cannot start another automatic cleanup', async t => {
  let removal!: () => void;
  let removes = 0;
  const web = { reactions: {
    add: async () => {},
    remove: async () => { removes++; await new Promise<void>(r => { removal = r; }); },
  } } as unknown as SlackWebLike;
  const slack = new SlackAdapter(web, { on() {}, async start() {}, async disconnect() {} }, 'UBOT', 'test',
    undefined, undefined, false, 'eyes');
  t.after(() => slack.stop());
  await slack.acknowledge('C1', '1.0');
  const clearing = slack.clearAck('C1');
  await flush();
  assert.ok(removal);
  confirmAdoption(slack);
  const manual = slack.removeReaction('C1', '1.0', 'eyes');
  await slack.clearAck('C1');
  await flush();
  assert.equal(removes, 1, 'manual removal joins the sent operation after adoption');
  removal();
  await clearing;
  await flush();
  removal();
  assert.equal(await manual, true);
  await slack.clearAck('C1');
  assert.equal(removes, 2);
});

for (const wallStep of [-300_000, 0, 300_000]) {
  test(`unsent manual ACK removal preserves the original ten-minute expiry (wall step ${wallStep})`, async t => {
    t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1_000_000 });
    let elapsed = 0;
    t.mock.method(performance, 'now', () => elapsed);
    const tick = (ms: number) => { elapsed += ms; t.mock.timers.tick(ms); };
    let unsent = true;
    const f = adapterFixture({ onRemove: async () => {
      if (unsent) throw new OutOfCallTime('reactions.remove', 25);
    } });
    t.after(() => f.slack.stop());
    await f.slack.acknowledge('C1', '1.0');
    tick(30_000);
    t.mock.timers.setTime(Date.now() + wallStep);
    await assert.rejects(f.slack.removeReaction('C1', '1.0', 'eyes'), OutOfCallTime);
    unsent = false;
    tick(60_000);
    await flush();
    assert.equal(f.calls.filter(c => c.startsWith('remove:')).length, 1, 'no early cleanup');
    tick(510_000 - 1);
    await flush();
    assert.equal(f.calls.filter(c => c.startsWith('remove:')).length, 1);
    tick(1);
    await flush();
    assert.equal(f.calls.filter(c => c.startsWith('remove:')).length, 2, 'original expiry, not ten minutes after refusal');
});
}

test('unknown add advice does not invent configured ACK state', () => {
  const advice = explainSlackError(refusal('internal_error'), { tool: 'add_reaction', args });
  assert.doesNotMatch(advice, /ACK|cleanup|adopt/);
  assert.match(advice, /Adding it again will not duplicate/);
});

for (const error of ['channel_not_found', 'missing_scope', 'no_reaction']) {
  test(`effect-time policy refusal ${error} preserves pending ACK cleanup`, async t => {
    const f = adapterFixture();
    t.after(() => f.slack.stop());
    await f.slack.acknowledge('C1', '1.0');
    let checks = 0;
    Object.assign(Object.defineProperty(f.slack, 'hasAccessPolicy', { value: true }), {
      requireWritableConversation: async () => {
        if (++checks === 2) throw refusal(error);
      },
    });
    await assert.rejects(f.slack.removeReaction('C1', '1.0', 'eyes'));
    assert.deepEqual(f.calls, ['add'], 'no removal sent on policy refusal');
    await f.slack.clearAck('C1');
    assert.deepEqual(f.calls, ['add', 'remove:1.0:eyes'], 'automatic cleanup remains pending');
  });
}

for (const stopping of [false, true]) {
  for (const failure of ['policy', 'budget']) {
    test(`${stopping ? 'stop' : 'clearAck'} takes over an unsent manual ${failure} failure`, async t => {
      let release!: () => void;
      let budget = failure === 'budget';
      const f = adapterFixture({
        slowAdd: new Promise<void>(r => { release = r; }),
        onRemove: async () => {
          if (budget) {
            budget = false;
            throw new OutOfCallTime('reactions.remove', 25);
          }
        },
      });
      t.after(() => f.slack.stop());
      let checks = 0;
      if (failure === 'policy') Object.assign(Object.defineProperty(f.slack, 'hasAccessPolicy', { value: true }), {
        requireWritableConversation: async () => {
          if (++checks === 2) throw refusal('missing_scope');
        },
      });
      const ack = f.slack.acknowledge('C1', '1.0');
      const manual = assert.rejects(f.slack.removeReaction('C1', '1.0', 'eyes'));
      await flush();
      const clear = stopping ? f.slack.stop() : f.slack.clearAck('C1');
      await flush();
      release();
      await Promise.all([ack, manual, clear]);
      assert.equal(f.calls.filter(c => c.startsWith('remove:')).length, failure === 'budget' ? 2 : 1);
      await f.slack.clearAck('C1');
      assert.equal(f.calls.filter(c => c.startsWith('remove:')).length, failure === 'budget' ? 2 : 1);
    });
  }
}

for (const wallStep of [-300_000, 0, 300_000]) {
  test(`unsent manual refusal preserves an armed retry deadline (wall step ${wallStep})`, async t => {
    t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1_000_000 });
    let elapsed = 0;
    t.mock.method(performance, 'now', () => elapsed);
    const tick = (ms: number) => { elapsed += ms; t.mock.timers.tick(ms); };
    let unsent = false;
    const f = adapterFixture({ error: 'internal_error', onRemove: async () => {
      if (unsent) throw new OutOfCallTime('reactions.remove', 25);
    } });
    t.after(() => f.slack.stop());
    await f.slack.acknowledge('C1', '1.0');
    await f.slack.clearAck('C1');
    tick(20_000);
    f.setError();
    unsent = true;
    t.mock.timers.setTime(Date.now() + wallStep);
    await assert.rejects(f.slack.removeReaction('C1', '1.0', 'eyes'), OutOfCallTime);
    unsent = false;
    tick(39_999);
    await flush();
    assert.equal(f.calls.filter(c => c.startsWith('remove:')).length, 2);
    tick(1);
    await flush();
    assert.equal(f.calls.filter(c => c.startsWith('remove:')).length, 3);
});
}

test('two manual ACK removals serialize after a transient automatic failure', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let releaseAutomatic!: () => void;
  let releaseManual!: () => void;
  const automatic = new Promise<void>(r => { releaseAutomatic = r; });
  const manual = new Promise<void>(r => { releaseManual = r; });
  let attempts = 0;
  let present = true;
  const f = adapterFixture({ onRemove: async () => {
    if (++attempts === 1) {
      await automatic;
      throw refusal('internal_error');
    }
    await manual;
    if (!present) throw refusal('no_reaction');
    present = false;
  } });
  t.after(async () => { releaseAutomatic(); releaseManual(); await f.slack.stop(); });
  await f.slack.acknowledge('C1', '1.0');
  t.mock.timers.tick(10 * 60 * 1000);
  await flush();
  // A single server serializes requests; exercise concurrent adapter callers directly.
  const first = f.slack.removeReaction('C1', '1.0', 'eyes');
  const second = f.slack.removeReaction('C1', '1.0', 'eyes');
  const resultsPending = Promise.all([first, second]);
  await flush();
  assert.equal(attempts, 1, 'both callers join the automatic attempt');
  releaseAutomatic();
  await flush();
  releaseManual();
  const results = await resultsPending;
  assert.deepEqual(results, [true, false], 'the joined caller reports already removed, not no_reaction');
  assert.equal(attempts, 2, 'one automatic failure and one shared manual removal');
  t.mock.timers.tick(20 * 60 * 1000);
  await flush();
  assert.equal(attempts, 2, 'successful removal retires the retry timer');
});

for (const authorized of [true, false]) {
  test(`manual ACK removal retains cleanup across pending authorization (${authorized ? 'allowed' : 'denied'})`, async t => {
    let release!: () => void;
    const authorization = new Promise<void>(r => { release = r; });
    let holdNextInfo = false;
    let present = true;
    const calls: string[] = [];
    const web = {
      conversations: { info: async () => {
        calls.push('info');
        const held = holdNextInfo;
        holdNextInfo = false;
        if (held) await authorization;
        return { channel: { id: 'C1', is_im: false, is_mpim: false, is_private: false, is_member: held ? authorized : true } };
      } },
      reactions: {
        add: async () => ({}),
        remove: async () => {
          calls.push('remove');
          if (!present) throw refusal('no_reaction');
          present = false;
          return {};
        },
      },
    } as unknown as SlackWebLike;
    const slack = new SlackAdapter(web, { on() {}, async start() {}, async disconnect() {} }, 'UBOT', 'test',
      undefined, undefined, false, 'eyes', ['channels:read', 'reactions:write'],
      new SlackAccessPolicy(parseAccessPolicy({ writeChannels: ['C1'], dmUsers: [], readJoinedChannels: true })));
    const h = connectHost(new SlackMcplServer(slack));
    t.after(async () => { release(); await slack.stop(); await h.close(); });
    await initialize(h, false);
    await slack.acknowledge('C1', '1.0');
    calls.length = 0;
    holdNextInfo = true;
    const removed = call(h, 'remove_reaction', args);
    await flush();
    assert.deepEqual(calls, ['info'], 'manual call waits for its fresh access check');
    await slack.clearAck('C1', '1.0');
    assert.deepEqual(calls, ['info', 'info', 'remove']);
    release();
    const result = await removed;
    assert.equal(result.isError === true, !authorized);
    if (authorized) assert.equal(result.content[0]!.text, 'Nothing changed: message 1.0 has no :eyes: reaction from this bot');
    else assert.match(result.content[0]!.text, /^No reaction was removed: The bot is not in conversation 'C1'/);
    assert.deepEqual(calls, ['info', 'info', 'remove'], 'no duplicate removal, and no authorization bypass');
  });
}

// R1-1: an ACK redelivered while a manual removal waits on its access check
// replaces the entry the removal captured, and the removal acts on the new one.
for (const variant of ['confirmed', 'retired'] as const) {
  test(`manual ACK removal uses an ACK installed during its access check (earlier cleanup ${variant})`, async t => {
    let releaseInfo!: () => void;
    const info = new Promise<void>(r => { releaseInfo = r; });
    let releaseAdd!: () => void;
    const add = new Promise<void>(r => { releaseAdd = r; });
    let holdInfo = false, holdAdd = false, refuseRemove = false, present = false;
    const web = {
      conversations: { info: async () => {
        if (holdInfo) { holdInfo = false; await info; }
        return { channel: { id: 'C1', is_im: false, is_mpim: false, is_private: false, is_member: true } };
      } },
      reactions: {
        add: async () => {
          if (holdAdd) { holdAdd = false; await add; }
          present = true;
          return {};
        },
        remove: async () => {
          if (refuseRemove) { refuseRemove = false; throw refusal('message_not_found'); }
          if (!present) throw refusal('no_reaction');
          present = false;
          return {};
        },
      },
    } as unknown as SlackWebLike;
    const slack = new SlackAdapter(web, { on() {}, async start() {}, async disconnect() {} }, 'UBOT', 'test',
      undefined, undefined, false, 'eyes', ['channels:read', 'reactions:write'],
      new SlackAccessPolicy(parseAccessPolicy({ writeChannels: ['C1'], dmUsers: [], readJoinedChannels: true })));
    t.after(async () => { releaseInfo(); releaseAdd(); await slack.stop(); });
    const pending = (slack as unknown as { ackPending: Map<string, Map<string, unknown>> }).ackPending;
    await slack.acknowledge('C1', '1.0');
    assert.equal(present, true);
    holdInfo = true;
    const removed = slack.removeReaction('C1', '1.0', 'eyes');
    await flush();
    // The first entry ends while the manual call waits: its cleanup confirms
    // removal, or Slack refuses it for good and the reaction stays.
    refuseRemove = variant === 'retired';
    await slack.clearAck('C1', '1.0');
    assert.equal(present, variant === 'retired');
    assert.equal(pending.get('C1')?.get('1.0'), undefined, 'the first entry is dropped');
    // A redelivered mention installs a second entry; its add is still pending.
    holdAdd = true;
    const acknowledged = slack.acknowledge('C1', '1.0');
    await flush();
    assert.ok(pending.get('C1')?.get('1.0'), 'a second entry is pending');
    releaseInfo();
    await flush();
    releaseAdd();
    await acknowledged;
    assert.equal(await removed, true, 'the ACK the second entry added is removed');
    assert.equal(present, false, 'no ACK is left on the message');
    assert.equal(pending.get('C1')?.get('1.0'), undefined, 'no cleanup is left pending');
  });
}

// R1-7: cleanup that confirmed removal after an adoption doesn't end a manual
// removal that waited on its access check; the adopted reaction is removed.
test('manual ACK removal still removes a reaction adopted while cleanup removed it', async t => {
  let releaseInfo!: () => void;
  const info = new Promise<void>(r => { releaseInfo = r; });
  let releaseRemove: (() => void) | undefined;
  let holdInfo = false, holdRemove = false, present = false;
  const web = {
    conversations: { info: async () => {
      if (holdInfo) { holdInfo = false; await info; }
      return { channel: { id: 'C1', is_im: false, is_mpim: false, is_private: false, is_member: true } };
    } },
    reactions: {
      add: async () => { present = true; return {}; },
      remove: async () => {
        if (holdRemove) { holdRemove = false; await new Promise<void>(r => { releaseRemove = r; }); }
        if (!present) throw refusal('no_reaction');
        present = false;
        return {};
      },
    },
  } as unknown as SlackWebLike;
  const slack = new SlackAdapter(web, { on() {}, async start() {}, async disconnect() {} }, 'UBOT', 'test',
    undefined, undefined, false, 'eyes', ['channels:read', 'reactions:write'],
    new SlackAccessPolicy(parseAccessPolicy({ writeChannels: ['C1'], dmUsers: [], readJoinedChannels: true })));
  t.after(async () => { releaseInfo(); releaseRemove?.(); await slack.stop(); });
  await slack.acknowledge('C1', '1.0');
  holdInfo = true;
  const removed = slack.removeReaction('C1', '1.0', 'eyes');
  await flush();
  holdRemove = true;
  const clearing = slack.clearAck('C1', '1.0');
  await flush();
  assert.ok(releaseRemove, 'cleanup removal is in flight');
  // The agent's add lands and is confirmed while that removal is in flight.
  confirmAdoption(slack);
  releaseRemove!();
  await clearing;
  present = true;
  releaseInfo();
  assert.equal(await removed, true);
  assert.equal(present, false, 'the adopted reaction is removed');
});

for (const name of ['fetch_history', 'fetch_thread']) {
  test(`${name} separates invalid entries from valid reaction overflow`, async t => {
    const h = harness({ historyMessages: [{ ts: '1.0', reactions: [
      null, 'eyes', {}, { name: '' }, { name: '  ' },
      ...Array.from({ length: 23 }, (_, i) => ({ name: `emoji_${i}`, count: 1, users: ['UBOT'] })),
    ] }] });
    t.after(() => h.close());
    await initialize(h, false);
    const result = await call(h, name, { channelId: 'C1', ...(name === 'fetch_thread' ? { threadTs: '1.0' } : {}) });
    assert.notEqual(result.isError, true);
    const message = JSON.parse(result.content[0]!.text).messages[0];
    assert.equal(message.reactionsIncomplete, true);
    assert.equal(message.reactions.length, 20);
    assert.deepEqual(message.reactions[0], { name: 'emoji_0', count: 1, own: true });
    assert.equal(message.reactionsOmitted, 3, 'only valid reactions count as overflow');
  });
}
