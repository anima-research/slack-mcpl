import assert from 'node:assert/strict';
import { method } from '@animalabs/mcpl-core';
import { SlackMcplServer } from '../src/server.js';
import type { SlackMessageData } from '../src/slack-adapter.js';
import { accessTest as test, accessFixture, joined } from './adapterAccessFixture.js';
import { connectHost, FULL_GRANT, initialize, until } from './harness.js';
import { virtualClock } from './virtualClock.js';

test('opt-in bot delivery omits shared attachments only under an access policy', async () => {
  for (const legacy of [false, true]) {
    const f = accessFixture({ legacy, botMessages: ['BOTHER'] });
    const received: SlackMessageData[] = [];
    f.adapter.onMessage(msg => received.push(msg));
    assert.equal(await f.emit({
      type: 'message', subtype: 'bot_message', bot_id: 'BOTHER', username: 'integration',
      channel: 'C1', channel_type: 'channel', ts: '1.0', text: 'status',
      attachments: [
        { is_share: true, channel_id: 'C2', text: 'copied body' },
        { is_msg_unfurl: true, channel_id: 'C2', fallback: 'copied preview' },
      ],
    }), true);

    assert.equal(received.length, 1);
    assert.equal(received[0].authorBotId, 'BOTHER');
    const expected = legacy
      ? 'status\n[shared message from unknown, #C2]\n> copied body\n[shared message from unknown, #C2]\n> copied preview'
      : 'status\n[shared message omitted]\n[shared message omitted]';
    assert.equal(received[0].cleanContent, expected);
  }
});

for (const open of [false, true]) {
  const lane = open ? method.CHANNELS_INCOMING : method.PUSH_EVENT;
  test(`policy admission and final membership checks apply to bot messages on ${lane}`, async t => {
    virtualClock(t);
    const f = accessFixture({ botMessages: ['BOTHER'] });
    f.state.listed = [joined()];
    const server = new SlackMcplServer(f.adapter);
    const h = connectHost(server);
    t.after(() => h.close());
    await initialize(h, true);
    await h.host.sendRequest(method.FEATURE_SETS_UPDATE, { effectiveCapabilities: FULL_GRANT });
    await until(() => h.hostSaw.some(r => r.method === method.CHANNELS_REGISTER), 'registration');
    if (open) await h.host.sendRequest(method.CHANNELS_OPEN, { channelId: 'slack:C1' });

    // Isolate inbound and final admission from optional backscroll lookups.
    t.mock.method(f.adapter, 'fetchHistory', async () => ({ messages: [] }));
    let membership: boolean[] = [];
    let observed: boolean[] = [];
    t.mock.method(f.web.conversations, 'info', async () => {
      const is_member = membership.shift();
      assert.notEqual(is_member, undefined, 'unexpected membership lookup');
      observed.push(is_member!);
      return { channel: { ...joined(), is_member } };
    });
    const send = (ts: string) => f.emit({
      type: 'message', subtype: 'bot_message', bot_id: 'BOTHER', username: 'integration',
      text: '<@UBOT> status', channel: 'C1', channel_type: 'channel', ts,
      files: [{ mode: 'hosted', id: 'F1', url_private: 'https://files.slack.com/private' }],
    });
    const deliveries = () => h.hostSaw.filter(r => r.method === lane);
    for (const [ts, sequence] of [['2.0', [false]], ['3.0', [true, false]], ['4.0', [true, true]]] as const) {
      membership = [...sequence];
      observed = [];
      assert.equal(await send(ts), true);
      assert.deepEqual(observed, sequence, 'bot reached the same fresh membership checks');
      assert.equal(deliveries().length, ts === '4.0' ? 1 : 0);
    }
    const params = deliveries()[0].params as any;
    const message = open ? params.messages[0] : params;
    const identity = open ? message.metadata : message.origin;
    assert.equal(identity.isBot, true);
    assert.equal(identity.authorBotId, 'BOTHER');
    assert.ok(message.tags.includes('chat:from-bot'));
    assert.match(JSON.stringify(params), /fileId/);
    assert.doesNotMatch(JSON.stringify(params), /files\.slack\.com/);
  });
}

test('an allow-listed bot still needs the policy-admitted user identity in a one-to-one DM', async t => {
  virtualClock(t);
  const f = accessFixture({ botMessages: ['BOTHER'] });
  f.state.conversation = { id: 'D1', is_im: true, is_mpim: false, user: 'U1' };
  const received: SlackMessageData[] = [];
  f.adapter.onMessage(msg => received.push(msg));
  const send = (ts: string, user?: string) => f.emit({
    type: 'message', subtype: 'bot_message', bot_id: 'BOTHER', channel: 'D1', channel_type: 'im',
    text: 'status', ts, user,
  });
  await send('1.0'); // Bot ID alone is not a DM peer.
  await send('2.0', 'U2'); // Not a policy-admitted peer.
  assert.deepEqual(f.methods(), []);
  await send('3.0', 'W1'); // Policy admits W1, but it is not this conversation's peer.
  assert.deepEqual(f.methods(), ['info']);
  assert.equal(received.length, 0);
  await send('4.0', 'U1');
  assert.deepEqual(received.map(m => [m.id, m.isBot, m.isDM]), [['4.0', true, true]]);
});

test('a verified unlisted user-only bot is refused before policy admission work', async t => {
  virtualClock(t);
  const f = accessFixture({ botMessages: ['BOTHER'] });
  f.web.users.info = async () => ({ user: { name: 'other', is_bot: true } });
  const received: SlackMessageData[] = [];
  f.adapter.onMessage(msg => received.push(msg));
  const send = (ts: string, text = '<@UBOT> hi') => f.emit({
    type: 'message', user: 'UDENIED', channel: 'C1', channel_type: 'channel', text, ts,
  });
  await send('1.0'); // The first event classifies UDENIED.
  assert.deepEqual(f.methods(), ['info']);
  await send('2.0');
  await send('3.0', 'ambient'); // Nor does it take a slot in the ambient backlog.
  assert.deepEqual(f.methods(), ['info'], 'a known unlisted bot spends no further admission lookup');
  assert.equal(received.length, 0);
});

const botDmRefused = 'Nothing was sent: this is a Slack bot ID, not a user ID for send_dm.';
for (const [disabled, alternatives] of [
  [[], ' If the source conversation is writable, use reply_message for a thread reply or send_message for a top-level ' +
    'post. If the host grant offers fetch_history, it can filter by this bot author ID.'],
  [['reply_message'], ' If the source conversation is writable, use send_message for a top-level post. If the host ' +
    'grant offers fetch_history, it can filter by this bot author ID.'],
  [['send_message', 'fetch_history'], ' If the source conversation is writable, use reply_message for a thread reply.'],
  [['reply_message', 'send_message'], ' If the host grant offers fetch_history, it can filter by this bot author ID.'],
  [['reply_message', 'send_message', 'fetch_history'], ''],
] as const) {
  test(`send_dm's bot-ID refusal names only enabled alternatives (disabled: ${disabled.join(', ') || 'none'})`, async () => {
    for (const legacy of [false, true]) {
      const f = accessFixture({ legacy, botMessages: 'all' });
      f.adapter.toolEnabled = name => !(disabled as readonly string[]).includes(name);
      assert.equal(f.adapter.toolEnabled('fetch_thread'), true);
      await assert.rejects(f.adapter.sendDM('BOTHER', 'hi'), (err: Error) => {
        assert.equal(err.message, botDmRefused + alternatives);
        for (const tool of disabled) assert.doesNotMatch(err.message, new RegExp(`\\b${tool}\\b`));
        assert.doesNotMatch(err.message, /No tool/);
        return true;
      });
      assert.deepEqual(f.methods(), [], 'nothing reaches Slack');
    }
  });
}
