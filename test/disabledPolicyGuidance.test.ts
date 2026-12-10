import assert from 'node:assert/strict';
import { ErrorCode } from '@slack/web-api';
import { method } from '@animalabs/mcpl-core';
import { SlackMcplServer, backscrollBlock } from '../src/server.js';
import { explainSlackError } from '../src/slack-errors.js';
import { FULL_GRANT, connectHost, initialize } from './harness.js';
import { accessTest as test, accessFixture, accessScopes } from './adapterAccessFixture.js';

// In-process servers read SLACK_SUBSCRIPTIONS_FILE when a mention or a
// subscription tool reaches subscription state: keep a contributor's own file
// out of these tests whatever their shell exports.
delete process.env.SLACK_SUBSCRIPTIONS_FILE;

const lookups = ['list_channels', 'find_user', 'fetch_history', 'fetch_thread'];
const toolText = async (h: ReturnType<typeof connectHost>, name: string, args: object) =>
  ((await h.host.sendRequest('tools/call', { name, arguments: args })) as { content: { text: string }[] }).content[0].text;

test('policy refusals omit disabled list_channels, find_user and history tools', async t => {
  const f = accessFixture();
  const h = connectHost(new SlackMcplServer(f.adapter, { disabledTools: lookups }));
  t.after(() => h.close());
  await initialize(h, false);
  const cases: Array<[string, object, RegExp]> = [
    // Each input refusal must keep its replacement guidance, not just drop the disabled pointer.
    ['send_message', { channelId: 'bad', content: 'hi' }, /Invalid Slack conversation ID "bad"; copy channelId from an incoming channel message/],
    ['send_message', { channelId: 'C9', content: 'hi' }, /not allowed/],
    ['send_dm', { userId: 'bad', content: 'hi' }, /Invalid Slack user ID .*; ask someone with Slack access for the user ID/],
    ['fetch_attachment', { channelId: 'bad', fileId: 'F1' }, /Invalid Slack conversation ID "bad"; copy channelId from an incoming channel message/],
    ['fetch_attachment', { channelId: 'C1', fileId: 'bad' }, /Invalid Slack file ID "bad"; use a fileId shown by a delivered message/],
  ];
  for (const [name, args, expected] of cases) {
    const text = await toolText(h, name, args);
    assert.match(text, expected);
    for (const tool of lookups) assert.ok(!text.includes(tool), `${name}: ${text}`);
  }
  (f.adapter as unknown as { scopes: unknown }).scopes = undefined;
  const unverified = await toolText(h, 'add_reaction', { channelId: 'C1', messageId: '1.0', emoji: 'x' });
  assert.match(unverified, /scope metadata/);
  assert.doesNotMatch(unverified, /list_channels/);
  (f.adapter as unknown as { scopes: unknown }).scopes = [1];
  const malformed = await toolText(h, 'send_dm', { userId: 'U1', content: 'hi' });
  assert.match(malformed, /scope metadata/);
  assert.doesNotMatch(malformed, /list_channels/);
});

test('policy refusals keep enabled list_channels and find_user pointers', async t => {
  const f = accessFixture();
  const h = connectHost(new SlackMcplServer(f.adapter));
  t.after(() => h.close());
  await initialize(h, false);
  assert.match(await toolText(h, 'send_message', { channelId: 'bad', content: 'hi' }), /list_channels/);
  assert.match(await toolText(h, 'send_dm', { userId: 'bad', content: 'hi' }), /find_user/);
  assert.match(await toolText(h, 'fetch_attachment', { channelId: 'C1', fileId: 'bad' }), /fetch_history or fetch_thread/);
});

test('uncertain policy DM and upload outcomes omit disabled history checks', async t => {
  const f = accessFixture();
  f.state.conversation = { id: 'D1', is_im: true, is_mpim: false, user: 'U1' };
  f.web.chat.postMessage = async () => { throw Object.assign(new Error('post timeout'), { code: ErrorCode.RequestError }); };
  const enabled = (name: string) => name !== 'fetch_history' && name !== 'fetch_thread';
  await assert.rejects(f.adapter.sendDM('U1', 'hi'), err => {
    const text = explainSlackError(err, { tool: 'send_dm', args: { userId: 'U1' }, toolEnabled: enabled });
    assert.match(text, /^DM D1 was opened:/);
    assert.match(text, /ask the recipient or whoever runs this host to inspect Slack/);
    assert.doesNotMatch(text, /fetch_history/);
    return true;
  });
  t.mock.method(globalThis, 'fetch', async () => new Response('OK'));
  const g = accessFixture(); g.state.uploadUrl = 'https://files.example.invalid/upload';
  g.web.files.completeUploadExternal = async () => null as never;
  for (const messageId of [undefined, '1.0']) {
    await assert.rejects(g.adapter.uploadFile('C1', { filename: 'x', data: Buffer.from('x') }), err => {
      const text = explainSlackError(err, { tool: 'upload_file', args: { channelId: 'C1', messageId }, toolEnabled: enabled });
      assert.match(text, /Upload outcome is unknown/);
      assert.match(text, /ask whoever runs this host to inspect Slack/);
      assert.doesNotMatch(text, /fetch_history|fetch_thread/);
      return true;
    });
  }
});

test('rollback admission explanations omit disabled list_channels', async t => {
  const f = accessFixture();
  const h = connectHost(new SlackMcplServer(f.adapter, { disabledTools: ['list_channels'] }));
  t.after(() => h.close());
  await initialize(h, true);
  await h.host.sendRequest(method.FEATURE_SETS_UPDATE, { effectiveCapabilities: FULL_GRANT });
  const sent = await h.host.sendRequest('tools/call', {
    name: 'send_message', arguments: { channelId: 'C1', content: 'hello' },
  }) as { state: { parent: string } };
  f.state.infoError = Object.assign(new Error('An API error occurred: channel_not_found'), {
    code: ErrorCode.PlatformError, data: { ok: false, error: 'channel_not_found' },
  });
  const result = await h.host.sendRequest(method.STATE_ROLLBACK, {
    featureSet: 'slack.messaging', checkpoint: sent.state.parent,
  }) as { reason: string };
  assert.match(result.reason, /Cleanup was not attempted/);
  assert.doesNotMatch(result.reason, /list_channels/);
});

test('backscroll markers follow fetch_history availability, not only the history grant', () => {
  const rows = Array.from({ length: 3 }, (_, i) => ({
    id: `${i}.0`, authorName: 'A', content: 'x'.repeat(20_000), timestamp: new Date(i * 1000), attachments: [],
  }));
  for (const truncated of [false, true]) {
    const block = backscrollBlock(rows, { isDM: false, truncated, historyToolDisabled: true }, true);
    assert.doesNotMatch(block, /fetch_history|feature set/);
    assert.match(block, /history unavailable through this server/);
  }
  assert.match(backscrollBlock(rows, { isDM: false }, true), /try fetch_history/);
});

test('a short incomplete backscroll only drops the fetch_history pointer when the tool is disabled', () => {
  const short = [{ id: '1.0', authorName: 'A', content: 'hi', timestamp: new Date(0), attachments: [] }];
  const disabled = backscrollBlock(short, { isDM: false, truncated: true, historyToolDisabled: true }, true);
  assert.ok(disabled.endsWith('Backscroll is incomplete; older messages may be missing.\n</backscroll>'), disabled);
  assert.doesNotMatch(disabled, /fetch_history|unavailable/);
  assert.match(backscrollBlock(short, { isDM: false, truncated: true }, true), /Use fetch_history to inspect earlier history\./);
});

test('uncertain policy DM blames the disabled reader, not send_dm scopes, when DM history is readable', async () => {
  for (const disabled of [[], ['fetch_history']]) {
    const f = accessFixture();
    f.state.conversation = { id: 'D1', is_im: true, is_mpim: false, user: 'U1' };
    f.web.chat.postMessage = async () => { throw Object.assign(new Error('post timeout'), { code: ErrorCode.RequestError }); };
    await assert.rejects(f.adapter.sendDM('U1', 'hi'), err => {
      const text = explainSlackError(err, { tool: 'send_dm', args: { userId: 'U1' }, toolEnabled: name => !disabled.includes(name) });
      if (disabled.length === 0) {
        assert.match(text, /check with fetch_history on D1/, 'fixture DM history is readable');
        return true;
      }
      assert.match(text, /^DM D1 was opened: the message may have been sent\./);
      assert.doesNotMatch(text, /send_dm's scopes|fetch_history/);
      assert.match(text, /operator has disabled/);
      assert.match(text, /ask the recipient or whoever runs this host to inspect Slack for this message; do not resend until they confirm it is absent\./);
      return true;
    });
  }
});

test('an uncertain threaded policy post without the history grant names neither reader when one is disabled', async t => {
  const main = 'Slack went 10 seconds without answering, or the connection to it failed, so whether the message was posted is unknown. ' +
    'Check Slack directly, or ask someone in conversation C1 or whoever runs this host to (this bot lacks the history grant fetch_history needs) ' +
    "before posting again, so it isn't posted twice.";
  const manual = 'Slack went 10 seconds without answering, or the connection to it failed, so whether the message was posted is unknown. ' +
    "Check the conversation in Slack (ask someone with access) before posting again, so it isn't posted twice.";
  for (const disabled of [[], ['fetch_history'], ['fetch_thread']]) {
    const f = accessFixture({ scopes: accessScopes.filter(s => s !== 'channels:history') });
    f.web.chat.postMessage = async () => { throw Object.assign(new Error('timeout'), { code: ErrorCode.RequestError }); };
    const h = connectHost(new SlackMcplServer(f.adapter, { disabledTools: disabled }));
    t.after(() => h.close());
    await initialize(h, false);
    const text = await toolText(h, 'reply_message', { channelId: 'C1', messageId: '100.1', content: 'hi' });
    assert.ok(text.endsWith(disabled.length === 0 ? main : manual), `${disabled.join(',') || 'none'} disabled: ${text}`);
  }
});

test('policy invalid user ID names each enabled reader when find_user is disabled', async t => {
  for (const disabled of ['fetch_history', 'fetch_thread']) {
    const reader = disabled === 'fetch_history' ? 'fetch_thread' : 'fetch_history';
    const f = accessFixture();
    const h = connectHost(new SlackMcplServer(f.adapter, { disabledTools: ['find_user', disabled] }));
    t.after(() => h.close());
    await initialize(h, false);
    const text = await toolText(h, 'send_dm', { userId: 'bad', content: 'hi' });
    assert.match(text, /Invalid Slack user ID/);
    assert.ok(text.includes(`authorId from ${reader} results`), text);
    assert.ok(!text.includes(disabled) && !text.includes('find_user'), text);
  }
});
