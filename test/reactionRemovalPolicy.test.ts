import { ownedTest as test } from './adapterAccessFixture.js';
import assert from 'node:assert/strict';
import { ErrorCode } from '@slack/web-api';
import { existsSync } from 'node:fs';
import { connectHost, fakeSlack, initialize } from './harness.js';
import { SlackMcplServer } from '../src/server.js';

// #57 remains independently buildable; policy cases activate on composition.
const policyPresent = existsSync(new URL('./adapterAccessFixture.ts', import.meta.url));
async function fixture(options = {}) {
  const module = './adapterAccessFixture.js';
  return (await import(module)).accessFixture(options);
}

for (const denial of ['revoked membership', 'missing reaction scope', 'missing read scope', 'non-write channel', 'lookup failure']) {
  test(`policy composition: reaction removal denies ${denial} without an effect`, { skip: !policyPresent }, async t => {
    const f = await fixture(denial === 'missing reaction scope' ? { scopes: ['channels:read', 'chat:write'] }
      : denial === 'missing read scope' ? { scopes: ['reactions:write'] }
      : denial === 'non-write channel' ? { config: { readJoinedChannels: true, writeChannels: [], dmUsers: [] } } : {});
    t.after(() => f.adapter.stop());
    if (denial === 'revoked membership') f.state.conversation.is_member = false;
    if (denial === 'lookup failure') f.state.infoError = new Error('offline');
    await assert.rejects(f.adapter.removeReaction('C1', '1.0', ':eyes:'));
    assert.ok(!f.methods().includes('unreact'));
  });
}

test('policy composition: allowed reaction removal uses fresh info and reactions:write, not chat:write', { skip: !policyPresent }, async t => {
  const f = await fixture({ scopes: ['channels:read', 'reactions:write'] });
  t.after(() => f.adapter.stop());
  assert.equal(await f.adapter.removeReaction('C1', '1.0', ':eyes:'), true);
  assert.deepEqual(f.calls, [
    { method: 'info', args: { channel: 'C1' } },
    { method: 'unreact', args: { channel: 'C1', timestamp: '1.0', name: 'eyes' } },
  ]);
  f.state.conversation.is_member = false;
  await assert.rejects(f.adapter.removeReaction('C1', '1.0', ':eyes:'));
  assert.deepEqual(f.methods(), ['info', 'unreact', 'info']);
});

test('policy composition: reaction removal rechecks after a pending ACK add', { skip: !policyPresent }, async t => {
  const f = await fixture({ ack: 'eyes' });
  t.after(() => f.adapter.stop());
  let release!: () => void;
  f.web.reactions.add = async () => new Promise<void>(resolve => { release = resolve; });
  const adding = f.adapter.acknowledge('C1', '1.0');
  for (let i = 0; i < 20 && !release; i++) await new Promise(resolve => setImmediate(resolve));
  assert.ok(release, 'automatic cleanup must reach Slack');
  const removing = f.adapter.removeReaction('C1', '1.0', 'eyes');
  // The reservation is installed only after admission and before awaiting add.
  const pending = f.adapter as { ackPending: Map<string, Map<string, { removing?: Promise<void> }>> };
  for (let i = 0; i < 20 && !pending.ackPending.get('C1')?.get('1.0')?.removing; i++) {
    await new Promise(resolve => setImmediate(resolve));
  }
  assert.ok(pending.ackPending.get('C1')?.get('1.0')?.removing, 'removal passed admission and is waiting on add');
  f.state.conversation.is_member = false;
  release();
  await adding;
  await assert.rejects(removing);
  assert.ok(!f.methods().includes('unreact'));
});

test('legacy reaction removal effect and result bytes remain unchanged', async t => {
  const f = fakeSlack();
  t.after(() => f.slack.stop());
  const result = await f.slack.removeReaction('C1', '1.0', ':eyes:');
  assert.equal(JSON.stringify({ result, effects: f.reactions, reads: f.reads }),
    '{"result":true,"effects":["remove:C1:1.0:eyes"],"reads":[]}');
});

// Exercise the optional composition surface even before #56's fixture lands.
test('policy composition: revoked membership denies joining successful ACK cleanup', async t => {
  const f = fakeSlack({ ackReaction: 'eyes' });
  const policy = f.slack as unknown as {
    hasAccessPolicy: boolean;
    requireWritableConversation(id: string, scope: string, notDone: string): Promise<void>;
    web: { reactions: { remove(): Promise<void> } };
  };
  let admitted = true;
  const checks: unknown[] = [];
  Object.defineProperty(policy, 'hasAccessPolicy', { value: true });
  policy.requireWritableConversation = async (id, scope, notDone) => {
    if (notDone === 'No reaction was removed') checks.push({ id, scope, notDone });
    if (!admitted) throw new Error('No reaction was removed: membership revoked');
  };
  let release!: () => void;
  let effects = 0;
  policy.web.reactions.remove = async () => { effects++; await new Promise<void>(r => { release = r; }); };
  t.after(async () => { release?.(); await f.slack.stop(); });
  await f.slack.acknowledge('C1', '1.0');
  const clearing = f.slack.clearAck('C1');
  for (let i = 0; i < 20 && !release; i++) await new Promise(resolve => setImmediate(resolve));
  assert.ok(release, 'automatic cleanup must reach Slack');
  admitted = false;
  const denied = assert.rejects(f.slack.removeReaction('C1', '1.0', 'eyes'), /membership revoked/);
  await new Promise(resolve => setImmediate(resolve));
  release();
  await Promise.all([clearing, denied]);
  assert.deepEqual(checks, [{ id: 'C1', scope: 'reactions:write', notDone: 'No reaction was removed' }]);
  assert.equal(effects, 1, 'only the already-running automatic cleanup reaches Slack');
});

test('policy composition: server refuses revocation while joined ACK cleanup is in flight', async t => {
  const f = fakeSlack({ ackReaction: 'eyes' });
  const policy = f.slack as unknown as {
    requireWritableConversation(id: string, scope: string, notDone: string): Promise<void>;
    web: { reactions: { remove(): Promise<void> } };
  };
  let admitted = true;
  const checks: unknown[] = [];
  Object.defineProperty(policy, 'hasAccessPolicy', { value: true });
  policy.requireWritableConversation = async (id, scope, notDone) => {
    if (notDone === 'No reaction was removed') checks.push({ id, scope, notDone });
    if (!admitted) throw new Error(`${notDone}: membership revoked`);
  };
  let release!: () => void;
  let effects = 0;
  policy.web.reactions.remove = async () => { effects++; await new Promise<void>(r => { release = r; }); };
  const h = connectHost(new SlackMcplServer(f.slack));
  t.after(async () => { release?.(); await h.close(); await f.slack.stop(); });
  await initialize(h, false);
  await f.slack.acknowledge('C1', '1.0');
  const clearing = f.slack.clearAck('C1');
  await new Promise(resolve => setImmediate(resolve));
  assert.ok(release);
  const removing = h.host.sendRequest('tools/call', {
    name: 'remove_reaction', arguments: { channelId: 'C1', messageId: '1.0', emoji: 'eyes' },
  });
  for (let i = 0; i < 10; i++) await new Promise(resolve => setImmediate(resolve));
  assert.equal(checks.length, 1, 'the call passed initial admission and is joining cleanup');
  admitted = false;
  release();
  await clearing;
  const result = await removing as { isError?: boolean; content: Array<{ text: string }> };
  assert.equal(result.isError, true);
  assert.match(result.content[0]!.text, /No reaction was removed: membership revoked/);
  assert.deepEqual(checks, Array(2).fill({ id: 'C1', scope: 'reactions:write', notDone: 'No reaction was removed' }));
  assert.equal(effects, 1, 'only the already-running automatic cleanup reaches Slack');
});


for (const waitingFor of ['add', 'removal']) {
  test(`policy composition: adoption rechecks after pending ACK ${waitingFor}`, async t => {
    const f = fakeSlack({ ackReaction: 'eyes' });
    const policy = f.slack as unknown as {
      requireWritableConversation(id: string, scope: string, notDone: string): Promise<void>;
      web: { reactions: { add(): Promise<void>; remove(): Promise<void> } };
    };
    let admitted = true;
    const checks: unknown[] = [];
    Object.defineProperty(policy, 'hasAccessPolicy', { value: true });
    policy.requireWritableConversation = async (id, scope, notDone) => {
      if (notDone === 'No reaction was added') checks.push({ id, scope, notDone });
      if (!admitted) throw new Error(`${notDone}: membership revoked`);
    };
    let release!: () => void;
    let adds = 0;
    policy.web.reactions.add = async () => {
      adds++;
      if (waitingFor === 'add' && adds === 1) await new Promise<void>(r => { release = r; });
    };
    let removes = 0;
    policy.web.reactions.remove = async () => {
      if (waitingFor === 'removal' && ++removes === 1) await new Promise<void>(r => { release = r; });
    };
    t.after(async () => { release?.(); await f.slack.stop(); });
    const acknowledging = f.slack.acknowledge('C1', '1.0');
    if (waitingFor === 'removal') await acknowledging;
    const clearing = waitingFor === 'removal' ? f.slack.clearAck('C1') : undefined;
    for (let i = 0; i < 20 && !release; i++) await new Promise(resolve => setImmediate(resolve));
    assert.ok(release, 'the automatic operation must reach Slack');
    const adopting = f.slack.addReaction('C1', '1.0', 'eyes');
    const denied = assert.rejects(adopting, /No reaction was added: membership revoked/);
    for (let i = 0; i < 10; i++) await new Promise(resolve => setImmediate(resolve));
    const before = checks.length;
    admitted = false;
    release();
    await Promise.all([acknowledging, clearing, denied]);
    assert.deepEqual(checks.slice(before), [{ id: 'C1', scope: 'reactions:write', notDone: 'No reaction was added' }]);
    assert.equal(adds, 1, 'revocation prevents the adoption effect');
  });
}


test('policy composition: non-ACK removal checks admission only once', async t => {
  const f = fakeSlack({ ackReaction: 'eyes' });
  t.after(() => f.slack.stop());
  const policy = f.slack as unknown as {
    requireWritableConversation(id: string, scope: string, notDone: string): Promise<void>;
  };
  const checks: unknown[] = [];
  Object.defineProperty(policy, 'hasAccessPolicy', { value: true });
  policy.requireWritableConversation = async (id, scope, notDone) => { checks.push({ id, scope, notDone }); };
  assert.equal(await f.slack.removeReaction('C1', '1.0', 'wave'), true);
  assert.deepEqual(checks, [{ id: 'C1', scope: 'reactions:write', notDone: 'No reaction was removed' }]);
  assert.deepEqual(f.reactions, ['remove:C1:1.0:wave']);
});

test('effect-time policy refusals do not exhaust ACK cleanup attempts', async t => {
  const f = fakeSlack({ ackReaction: 'eyes' });
  t.after(() => f.slack.stop());
  const policy = f.slack as unknown as {
    requireWritableConversation(id: string, scope: string, notDone: string): Promise<void>;
  };
  Object.defineProperty(policy, 'hasAccessPolicy', { value: true });
  let checks = 0;
  policy.requireWritableConversation = async () => {
    if (++checks % 2 === 0) throw new Error('No reaction was removed: membership revoked');
  };
  await f.slack.acknowledge('C1', '1.0');
  for (let i = 0; i < 5; i++) {
    await assert.rejects(f.slack.removeReaction('C1', '1.0', 'eyes'), /membership revoked/);
  }
  assert.equal(checks, 10, 'each removal passes admission but fails the effect check');
  assert.deepEqual(f.reactions, ['add:C1:1.0:eyes']);
  // The whole five-try budget remains: four transient failures, then success.
  const web = (f.slack as unknown as { web: { reactions: { remove(args: unknown): Promise<void> } } }).web;
  const remove = web.reactions.remove;
  let removes = 0;
  web.reactions.remove = async (args) => {
    if (++removes < 5) throw Object.assign(new Error('An API error occurred: ratelimited'), { code: ErrorCode.PlatformError, data: { ok: false, error: 'ratelimited' } });
    return remove(args);
  };
  for (let i = 0; i < 6; i++) await f.slack.clearAck('C1');
  assert.equal(removes, 5);
  assert.deepEqual(f.reactions, ['add:C1:1.0:eyes', 'remove:C1:1.0:eyes']);
});

test('policy composition: ACK cleanup held at admission does not remove a reaction adopted meanwhile', async t => {
  const f = await fixture({ ack: 'eyes' });
  t.after(() => f.adapter.stop());
  const tick = () => new Promise(resolve => setImmediate(resolve));
  let adds = 0, releaseExplicit!: () => void;
  f.web.reactions.add = async () => {
    if (++adds === 1) await new Promise<void>(r => { releaseExplicit = r; });
    return {};
  };
  const info = f.web.conversations.info;
  let holdInfo = false, releaseInfo: (() => void) | undefined;
  f.web.conversations.info = async (args: Parameters<typeof info>[0]) => {
    if (holdInfo) { holdInfo = false; await new Promise<void>(r => { releaseInfo = r; }); }
    return info(args);
  };
  const adopting = f.adapter.addReaction('C1', '1.0', 'eyes');
  for (let i = 0; i < 20 && !releaseExplicit; i++) await tick();
  assert.ok(releaseExplicit, 'explicit add must be in flight before the ACK entry exists');
  await f.adapter.acknowledge('C1', '1.0');
  holdInfo = true;
  const clearing = f.adapter.clearAck('C1');
  for (let i = 0; i < 20 && !releaseInfo; i++) await tick();
  assert.ok(releaseInfo, 'cleanup must be waiting on its conversation admission');
  releaseExplicit();
  await adopting;
  releaseInfo();
  await clearing;
  await f.adapter.clearAck('C1');
  assert.ok(!f.methods().includes('unreact'), 'cleanup must not remove the adopted reaction');
});
