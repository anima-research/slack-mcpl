/**
 * The operator controls seen from the host: what the server registers, tells
 * the agent, delivers and posts. The real server over the in-memory harness.
 *
 * Run: node --import tsx --test test/operatorControls.test.ts
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { cliInvocation } from './cliHarness.js';
import { SlackMcplServer } from '../src/server.js';
import { toolDefinitions } from '../src/tools.js';
import { McplConnection, method } from '@animalabs/mcpl-core';
import { FULL_GRANT, MENTION_EVENT, connectHost, fakeSlack, freshServerModule, harness, initialize, until, type Harness } from './harness.js';

// In-process servers read SLACK_SUBSCRIPTIONS_FILE when a mention or a
// subscription tool reaches subscription state: keep a contributor's own file
// out of these tests whatever their shell exports.
delete process.env.SLACK_SUBSCRIPTIONS_FILE;

const pushes = (h: Harness) => h.hostSaw.filter((r) => r.method === method.PUSH_EVENT);
const pushText = (h: Harness, i: number) =>
  (pushes(h)[i].params as { payload: { content: { text: string }[] } }).payload.content.map((b) => b.text).join('\n');

async function ready(h: Harness) {
  await initialize(h, true);
  await h.host.sendRequest(method.FEATURE_SETS_UPDATE, { effectiveCapabilities: FULL_GRANT });
  await until(() => h.hostSaw.some((r) => r.method === method.CHANNELS_REGISTER), 'channels/register');
}

for (const limit of [0, 7, undefined]) {
  test(`backscroll limit ${limit} controls automatic history without disabling explicit reads`, async (t) => {
    // Unset: the default, independent of the caller's environment and of any
    // earlier read of the process-wide fallback.
    const previous = process.env.SLACK_BACKSCROLL_LIMIT;
    delete process.env.SLACK_BACKSCROLL_LIMIT;
    t.after(() => { if (previous !== undefined) process.env.SLACK_BACKSCROLL_LIMIT = previous; });
    const Server = limit === undefined ? (await freshServerModule()).SlackMcplServer : undefined;
    const h = harness({ backscrollLimit: limit, Server, historyMessages: [{ ts: '100.1', user: 'U2', text: 'earlier context' }] });
    t.after(() => h.close());
    await ready(h);

    await h.socket.emitMessage(MENTION_EVENT);
    await until(() => pushes(h).length === 1, 'push/event');
    assert.deepEqual(h.reads, limit === 0 ? [] : ['history:C1']);
    assert.deepEqual(h.historyCalls, limit === 0 ? [] : [
      { channel: 'C1', limit: limit ?? 50, latest: MENTION_EVENT.ts },
    ]);
    if (limit === 0) assert.doesNotMatch(pushText(h, 0), /<backscroll/);
    else assert.match(pushText(h, 0), /earlier context/);

    const result = await h.host.sendRequest('tools/call', {
      name: 'fetch_history', arguments: { channelId: 'C1' },
    }) as { isError?: boolean; content: { text: string }[] };
    assert.notEqual(result.isError, true);
    assert.match(result.content[0].text, /earlier context/);
    assert.deepEqual(h.reads, limit === 0 ? ['history:C1'] : ['history:C1', 'history:C1']);
  });
}

test('zero backscroll delivers a first addressed DM without reading its history', async (t) => {
  const h = harness({ backscrollLimit: 0, dms: [{ id: 'D2', user: 'U2' }],
    historyMessages: [{ ts: '100.1', user: 'U2', text: 'earlier context' }] });
  t.after(() => h.close());
  await ready(h);

  await h.socket.emitMessage({ type: 'message', channel: 'D2', channel_type: 'im', user: 'U2', text: 'first dm', ts: '5.0' });
  await until(() => pushes(h).length === 1, 'push/event');
  assert.match(pushText(h, 0), /first dm/);
  assert.doesNotMatch(pushText(h, 0), /<backscroll/);
  assert.deepEqual(h.reads, []);
  assert.deepEqual(h.historyCalls, []);
});

test('zero backscroll keeps the auto-subscribe conversation name after an outbound write', async (t) => {
  const h = harness({ backscrollLimit: 0 });
  t.after(() => h.close());
  await ready(h);

  // An outbound write sets the current conversation without taking its
  // first inbound message, so the next delivery won't need a new header.
  const sent = await h.host.sendRequest('tools/call', {
    name: 'send_message', arguments: { channelId: 'C1', content: 'hello' },
  }) as { isError?: boolean };
  assert.notEqual(sent.isError, true);
  assert.equal(h.posts.length, 1);

  await h.socket.emitMessage(MENTION_EVENT);
  await until(() => pushes(h).length === 1, 'push/event');
  assert.deepEqual(h.reads, []);
  assert.match(pushText(h, 0), /Auto-subscribed to #general because you were mentioned/);
});

test('a conversation outside the write allow-list is registered inbound, listed as not writable, and the agent is told', async () => {
  const h = harness({ sendChannels: ['C9'] });
  await ready(h);

  const registered = h.hostSaw.find((r) => r.method === method.CHANNELS_REGISTER)!.params as {
    channels: { id: string; direction: string }[];
  };
  assert.equal(registered.channels.find((c) => c.id === 'slack:C1')!.direction, 'inbound');

  const listed = (await h.host.sendRequest('tools/call', { name: 'list_channels', arguments: {} })) as {
    content: { text: string }[];
  };
  assert.match(listed.content[0].text, /"writable":false/);

  await h.socket.emitMessage(MENTION_EVENT);
  await until(() => pushes(h).length === 1, 'push/event');
  assert.match(pushText(h, 0), /cannot write to conversation C1/);

  await h.close();
});

test('a writable conversation is bidirectional and carries no read-only note', async () => {
  const h = harness({ sendChannels: ['C1'] });
  await ready(h);
  const registered = h.hostSaw.find((r) => r.method === method.CHANNELS_REGISTER)!.params as {
    channels: { id: string; direction: string }[];
  };
  assert.equal(registered.channels[0].direction, 'bidirectional');
  await h.socket.emitMessage(MENTION_EVENT);
  await until(() => pushes(h).length === 1, 'push/event');
  assert.doesNotMatch(pushText(h, 0), /cannot write/);
  await h.close();
});

test('channels/publish outside the allow-list is refused and posts nothing', async () => {
  const h = harness({ sendChannels: ['C9'] });
  await ready(h);
  await assert.rejects(
    h.host.sendRequest(method.CHANNELS_PUBLISH, { channelId: 'slack:C1', content: [{ type: 'text', text: 'hi' }] }),
  );
  assert.equal(h.posts.length, 0);
  await h.close();
});

test('channels/publish to a DM is refused when DMs are disabled', async () => {
  const h = harness({ disableDms: true });
  await ready(h);
  await assert.rejects(
    h.host.sendRequest(method.CHANNELS_PUBLISH, { channelId: 'slack:D1', content: [{ type: 'text', text: 'hi' }] }),
    /Nothing was posted: D1 is a direct message or group DM, and this bot works only in channels here, since direct messages are turned off\. list_channels shows the ones it can use\.$/,
  );
  assert.equal(h.posts.length, 0);
  await h.close();
});

test('unsubscribe_channel silences a member channel for real', async () => {
  const h = harness({ subscribeMemberChannels: true });
  await ready(h);
  const ambient = (ts: string) => ({ type: 'message', channel: 'C1', user: 'U2', text: 'chatter', ts });

  await h.socket.emitMessage(ambient('1.1'));
  await until(() => pushes(h).length === 1, 'the first ambient message');

  await h.host.sendRequest('tools/call', { name: 'unsubscribe_channel', arguments: { channelId: 'C1' } });
  await h.socket.emitMessage(ambient('1.2'));
  assert.equal(pushes(h).length, 1, 'muted: nothing new arrives');

  const pushed = (eventId: string) => pushes(h).some((r) => (r.params as { eventId?: string }).eventId === eventId);
  await h.socket.emitMessage({ ...ambient('1.3'), channel: 'C2' });
  await until(() => pushed('slack_msg_C2_1.3'), 'the other channel');
  assert.equal(pushes(h).length, 2);

  // A mention still comes through.
  await h.socket.emitMessage({ ...MENTION_EVENT, ts: '1.4' });
  await until(() => pushed('slack_msg_C1_1.4'), 'the mention');
  assert.equal(pushes(h).length, 3);
  assert.equal(pushed('slack_msg_C1_1.2'), false, 'the muted message never arrived');

  await h.close();
});

test('the reaction is taken off when the host does not accept the message', async () => {
  const h = harness({ ackReaction: 'eyes', pushAccepted: false });
  await ready(h);
  await h.socket.emitMessage(MENTION_EVENT);
  await until(() => h.reactions.length >= 2, 'add then remove');
  assert.deepEqual(h.reactions, ['add:C1:111.1:eyes', 'remove:C1:111.1:eyes']);
  await h.close();
});

test('the reaction stays while the host has the message', async () => {
  const h = harness({ ackReaction: 'eyes' });
  await ready(h);
  await h.socket.emitMessage(MENTION_EVENT);
  await until(() => pushes(h).length === 1, 'push/event');
  await new Promise((r) => setTimeout(r, 50)); // a wrong removal would land here
  assert.deepEqual(h.reactions, ['add:C1:111.1:eyes']);
  await h.close();
});

test('the read-only note comes with the first message, even when that one is ambient', async () => {
  const h = harness({ sendChannels: ['C9'], subscribeMemberChannels: true });
  await ready(h);
  await h.socket.emitMessage({ type: 'message', channel: 'C1', user: 'U2', text: 'chatter', ts: '1.1' });
  await until(() => pushes(h).length === 1, 'the ambient message');
  await h.socket.emitMessage({ ...MENTION_EVENT, ts: '1.2' });
  await until(() => pushes(h).length === 2, 'the mention');
  assert.match(pushText(h, 0), /cannot write to conversation C1/);
  assert.doesNotMatch(pushText(h, 1), /cannot write/, 'told once');
  await h.close();
});

test('a mention does not undo a mute', async () => {
  const h = harness({ subscribeMemberChannels: true });
  await ready(h);
  await h.host.sendRequest('tools/call', { name: 'unsubscribe_channel', arguments: { channelId: 'C1' } });
  await h.socket.emitMessage(MENTION_EVENT); // first message from C1: the auto-subscribe path
  await until(() => pushes(h).length === 1, 'the mention');
  await h.socket.emitMessage({ type: 'message', channel: 'C1', user: 'U2', text: 'chatter', ts: '2.1' });
  // Drain preparation and then forwarding: elapsed time cannot prove absence.
  await (h.server as any).slack.inbound.get('C1');
  await (h.server as any).forwarding.get('C1');
  assert.equal(pushes(h).length, 1, 'still muted');
  await h.close();
});

test('send_dm is not offered when DMs are disabled', async () => {
  const h = harness({ disableDms: true });
  await initialize(h, true);
  const { tools } = (await h.host.sendRequest('tools/list')) as { tools: { name: string }[] };
  assert.equal(tools.some((t) => t.name === 'send_dm'), false);
  assert.equal(tools.some((t) => t.name === 'send_message'), true);
  await h.close();
});

test('the read-only note is given again when the host did not take the message that carried it', async () => {
  const h = harness({ sendChannels: ['C9'], pushAccepted: false });
  await ready(h);
  await h.socket.emitMessage(MENTION_EVENT);
  await h.socket.emitMessage({ ...MENTION_EVENT, ts: '111.2' });
  await until(() => pushes(h).length === 2, 'two pushes');
  assert.match(pushText(h, 0), /cannot write/);
  assert.match(pushText(h, 1), /cannot write/);
  await h.close();
});

test('send_dm is not offered when the write list names no DM', async () => {
  const h = harness({ sendChannels: ['C9'] });
  await initialize(h, true);
  const { tools } = (await h.host.sendRequest('tools/list')) as { tools: { name: string }[] };
  assert.equal(tools.some((t) => t.name === 'send_dm'), false);
  await h.close();
});

for (const mcpl of [false, true]) {
  test(`disabled tools are hidden and refused without changing other tools (${mcpl ? 'MCPL' : 'MCP'})`, async t => {
    const fake = fakeSlack();
    const disabledTools = ['send_message', 'fetch_history', 'subscribe_channel'];
    const server = new SlackMcplServer(fake.slack, { disabledTools });
    const h = connectHost(server);
    t.after(() => h.close());
    await initialize(h, mcpl);
    if (mcpl) await h.host.sendRequest(method.FEATURE_SETS_UPDATE, { effectiveCapabilities: FULL_GRANT });
    const control = connectHost(new SlackMcplServer(fakeSlack().slack));
    t.after(() => control.close());
    await initialize(control, mcpl);
    if (mcpl) await control.host.sendRequest(method.FEATURE_SETS_UPDATE, { effectiveCapabilities: FULL_GRANT });
    const baseline = await control.host.sendRequest('tools/list') as { tools: { name: string }[] };
    const listed = await h.host.sendRequest('tools/list') as typeof baseline;
    assert.deepEqual(listed.tools, baseline.tools.filter(tool => !disabledTools.includes(tool.name)));

    for (const name of disabledTools) {
      const result = await h.host.sendRequest('tools/call', {
        name, arguments: { channelId: 'C1', content: 'must not post' },
      }) as { isError?: boolean; content: { text: string }[] };
      assert.equal(result.isError, true);
      assert.equal(result.content[0].text, `Tool '${name}' is disabled by operator configuration, so nothing ran. Calling again won't change that; whoever runs this host decides which tools are available.`);
    }
    assert.deepEqual(fake.posts, []);
    assert.deepEqual(fake.reads, []);
    const subscriptions = await h.host.sendRequest('tools/call', { name: 'list_subscriptions', arguments: {} });
    assert.deepEqual(subscriptions, await control.host.sendRequest('tools/call', { name: 'list_subscriptions', arguments: {} }));
    const reply = await h.host.sendRequest('tools/call', {
      name: 'reply_message', arguments: { channelId: 'C1', messageId: '1.1', content: 'enabled' },
    }) as { isError?: boolean };
    assert.notEqual(reply.isError, true);
    assert.equal(fake.posts.length, 1);
    if (mcpl) {
      // Disabling a tool is not an operation-wide ban or a new feature-set grant.
      await h.host.sendRequest(method.CHANNELS_PUBLISH, { channelId: 'slack:C1', content: [{ type: 'text', text: 'publish' }] });
      assert.equal(fake.posts.length, 2);
      await h.host.sendRequest(method.FEATURE_SETS_UPDATE, { effectiveCapabilities: [] });
      await assert.rejects(h.host.sendRequest('tools/call', { name: 'send_message', arguments: {} }), /capability/i);
    }
  });

  test(`every tool can be disabled, including always-available tools (${mcpl ? 'MCPL' : 'MCP'})`, async t => {
    const h = connectHost(new SlackMcplServer(fakeSlack().slack, { disabledTools: toolDefinitions.map(tool => tool.name) }));
    t.after(() => h.close());
    await initialize(h, mcpl);
    if (mcpl) await h.host.sendRequest(method.FEATURE_SETS_UPDATE, { effectiveCapabilities: FULL_GRANT });
    assert.deepEqual(await h.host.sendRequest('tools/list'), { tools: [] });
    for (const { name } of toolDefinitions) {
      const result = await h.host.sendRequest('tools/call', { name, arguments: {} }) as { isError?: boolean; content: { text: string }[] };
      assert.equal(result.isError, true);
      assert.equal(result.content[0].text, `Tool '${name}' is disabled by operator configuration, so nothing ran. Calling again won't change that; whoever runs this host decides which tools are available.`);
    }
  });
}

test('disabled-tool options are validated and copied at construction', async t => {
  for (const name of ['misspelled', 'bad\nname']) {
    assert.throws(() => new SlackMcplServer(fakeSlack().slack, { disabledTools: [name] }), {
      message: `disabledTools names an unknown tool: ${JSON.stringify(name)}; tools are ${toolDefinitions.map(tool => tool.name).join(', ')}`,
    });
  }
  const opts = { disabledTools: ['send_message'] };
  const h = connectHost(new SlackMcplServer(fakeSlack().slack, opts));
  t.after(() => h.close());
  opts.disabledTools.splice(0, 1, 'reply_message');
  opts.disabledTools = ['fetch_history'];
  await initialize(h, false);
  const { tools } = await h.host.sendRequest('tools/list') as { tools: { name: string }[] };
  assert.equal(tools.some(tool => tool.name === 'send_message'), false);
  assert.equal(tools.some(tool => tool.name === 'reply_message'), true);
  assert.equal(tools.some(tool => tool.name === 'fetch_history'), true);
  const result = await h.host.sendRequest('tools/call', { name: 'send_message', arguments: {} }) as { isError?: boolean; content: { text: string }[] };
  assert.equal(result.isError, true);
  assert.match(result.content[0].text, /disabled by operator configuration/);
});

test('index wires SLACK_DISABLED_TOOLS through to the stdio server', { timeout: 30_000 }, async t => {
  const { args, options } = cliInvocation({ SLACK_DISABLED_TOOLS: 'send_message, fetch_history,send_message' }, true);
  const child = spawn(process.execPath, args, { ...options, stdio: ['pipe', 'pipe', 'pipe'] });
  const exited = once(child, 'close');
  let stderr = '';
  child.stderr.setEncoding('utf8').on('data', chunk => { stderr += chunk; });
  const host = McplConnection.fromStreams(child.stdout, child.stdin);
  t.after(async () => { host.close(); child.kill(); await exited; });
  await initialize({ host }, false);
  const { tools } = await host.sendRequest('tools/list') as { tools: { name: string }[] };
  assert.equal(tools.some(tool => tool.name === 'send_message'), false);
  assert.equal(tools.some(tool => tool.name === 'find_user'), true);
  assert.equal(tools.some(tool => tool.name === 'fetch_history'), false);
  const denied = await host.sendRequest('tools/call', { name: 'send_message', arguments: {} }) as { isError?: boolean; content: { text: string }[] };
  assert.equal(denied.isError, true);
  assert.match(denied.content[0].text, /disabled by operator configuration/);
  const allowed = await host.sendRequest('tools/call', { name: 'find_user', arguments: { query: 'nobody' } }) as { isError?: boolean };
  assert.notEqual(allowed.isError, true);
  child.stdin.end();
  assert.deepEqual(await exited, [0, null], stderr);
  assert.match(stderr, /writes: anywhere; DMs: on; backscroll: 50; tools off: send_message, fetch_history\n/);
});

test('disabled reaction and deletion tools do not block automatic acknowledgements or host rollback', async t => {
  const fake = fakeSlack({ ackReaction: 'eyes' });
  const h = connectHost(new SlackMcplServer(fake.slack, { disabledTools: ['add_reaction', 'delete_message'] }));
  t.after(async () => { await h.close(); await fake.slack.stop(); });
  await initialize(h, true);
  await h.host.sendRequest(method.FEATURE_SETS_UPDATE, { effectiveCapabilities: FULL_GRANT });
  for (const name of ['add_reaction', 'delete_message']) {
    const result = await h.host.sendRequest('tools/call', {
      name, arguments: { channelId: 'C1', messageId: '111.1', emoji: 'eyes' },
    }) as { isError?: boolean; content: { text: string }[] };
    assert.equal(result.isError, true);
    assert.equal(result.content[0].text, `Tool '${name}' is disabled by operator configuration, so nothing ran. Calling again won't change that; whoever runs this host decides which tools are available.`);
  }
  assert.deepEqual(fake.reactions, []);
  assert.deepEqual(fake.deletedMessages, []);
  await fake.socket.emitMessage(MENTION_EVENT);
  await until(() => fake.reactions.includes('add:C1:111.1:eyes'), 'automatic acknowledgement');
  const sent = await h.host.sendRequest('tools/call', {
    name: 'send_message', arguments: { channelId: 'C1', content: 'to roll back' },
  }) as { state: { parent: string } };
  assert.deepEqual(await h.host.sendRequest(method.STATE_ROLLBACK, {
    featureSet: 'slack.messaging', checkpoint: sent.state.parent,
  }), { checkpoint: sent.state.parent, success: true });
  assert.deepEqual(fake.deletedMessages, [{ channel: 'C1', ts: '100.1' }]);
});
