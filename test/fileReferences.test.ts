import assert from 'node:assert/strict';
import { method } from '@animalabs/mcpl-core';
import { policyFileRefs, policyFileNote } from '../src/file-access.js';
import { SlackMcplServer, backscrollLine, backscrollBlock } from '../src/server.js';
import { FULL_GRANT, connectHost, initialize, until } from './harness.js';
import { accessTest as test, accessFixture, accessScopes, joined } from './adapterAccessFixture.js';

// In-process servers read SLACK_SUBSCRIPTIONS_FILE when a mention or a
// subscription tool reaches subscription state: keep a contributor's own file
// out of these tests whatever their shell exports.
delete process.env.SLACK_SUBSCRIPTIONS_FILE;

const files = [
  { mode: 'hosted', id: 'F1', name: 'note.txt', mimetype: 'text/plain', url_private: 'https://files.slack.com/do-not-use' },
  { mode: 'hosted', id: 'FSTUB', file_access: 'check_file_info' },
  { mode: 'hosted', name: 'FINVENTED.txt', url_private: 'https://files.slack.com/no-id' },
  { mode: 'hosted', id: 'FIMAGE', name: 'picture.png', mimetype: 'image/png' },
];
const message = { ts: '1.0', user: 'U1', text: 'prior', files };

for (const kind of ['history', 'thread', 'backscroll'] as const) {
  test(`policy ${kind} references are usable ID hints, not URLs or file lookups`, async (t) => {
    const f = accessFixture();
    f.state.messages = [message];
    const h = connectHost(new SlackMcplServer(f.adapter));
    t.after(() => h.close());
    await initialize(h, false);
    let text: string;
    if (kind === 'backscroll') {
      const result = await f.adapter.fetchHistory('C1');
      assert.deepEqual(result.messages[0].attachments[1], { channelId: 'C1', fileId: 'FSTUB', name: 'attachment', isImage: false });
      text = JSON.stringify(result);
    } else {
      const result = await h.host.sendRequest('tools/call', { name: kind === 'history' ? 'fetch_history' : 'fetch_thread',
        arguments: { channelId: 'C1', ...(kind === 'thread' ? { threadTs: '1.0' } : {}) } }) as { content: { text: string }[]; isError?: boolean };
      assert.notEqual(result.isError, true);
      text = JSON.parse(result.content[0].text).messages[0].attachments.join('\n');
      assert.match(text, /fetch_attachment\(\{"channelId":"C1","fileId":"F1"\}\)/);
      assert.match(text, /FINVENTED.txt.*not downloadable/);
    }
    assert.ok(text.includes('FSTUB'));
    assert.ok(!text.includes('https://'));
    assert.ok(!text.includes('"fileId":"FINVENTED"'));
    assert.ok(!f.methods().includes('fileInfo'));
  });
}

for (const open of [false, true]) {
  test(`protected refs survive backscroll and ${open ? 'channels/incoming text/metadata' : 'push/event text'}`, async (t) => {
    const f = accessFixture();
    f.state.messages = [message];
    f.state.listed = [joined()];
    const h = connectHost(new SlackMcplServer(f.adapter));
    t.after(() => h.close());
    await initialize(h, true);
    await h.host.sendRequest(method.FEATURE_SETS_UPDATE, { effectiveCapabilities: FULL_GRANT });
    await until(() => h.hostSaw.some((r) => r.method === method.CHANNELS_REGISTER), 'registration');
    if (open) await h.host.sendRequest(method.CHANNELS_OPEN, { type: 'slack', address: { channelId: 'C1' } });
    await f.emit({ type: 'message', channel: 'C1', channel_type: 'channel', user: 'U1', ts: '2.0', text: '<@UBOT> files', files });
    const route = open ? method.CHANNELS_INCOMING : method.PUSH_EVENT;
    await until(() => h.hostSaw.some((r) => r.method === route), 'file delivery');
    const params = h.hostSaw.find((r) => r.method === route)!.params as any;
    const delivered = open ? params.messages[0] : params.payload;
    const text = delivered.content.map((c: { text: string }) => c.text).join('\n');
    assert.match(text, /<backscroll[\s\S]*fetch_attachment\(\{"channelId":"C1","fileId":"F1"\}\)[\s\S]*<\/backscroll>/);
    assert.ok(text.includes('FSTUB'));
    assert.match(text, /FINVENTED.txt.*not downloadable/);
    if (open) assert.equal(delivered.metadata.attachments[0].fileId, 'F1');
    if (open) assert.equal(delivered.metadata.attachments[0].path, undefined);
    assert.ok(!JSON.stringify(params).includes('https://'));
    assert.ok((open ? delivered.tags : params.tags).includes('chat:has-image'));
    assert.ok(!f.methods().includes('fileInfo'));
  });
}

test('policy history and thread references honour a disabled fetch_attachment', async (t) => {
  const f = accessFixture();
  f.state.messages = [message];
  const h = connectHost(new SlackMcplServer(f.adapter, { disabledTools: ['fetch_attachment'] }));
  t.after(() => h.close());
  await initialize(h, false);
  const tools = await h.host.sendRequest('tools/list', {}) as { tools: { name: string }[] };
  assert.ok(!tools.tools.some((tool) => tool.name === 'fetch_attachment'));
  for (const name of ['fetch_history', 'fetch_thread']) {
    const result = await h.host.sendRequest('tools/call', { name, arguments: { channelId: 'C1', ...(name === 'fetch_thread' ? { threadTs: '1.0' } : {}) } }) as { content: { text: string }[]; isError?: boolean };
    assert.notEqual(result.isError, true);
    const attachments: string[] = JSON.parse(result.content[0].text).messages[0].attachments;
    assert.equal(attachments.length, files.length);
    for (const note of attachments) {
      assert.doesNotMatch(note, /fetch_attachment|re-read/);
      assert.match(note, /content unavailable through this server/);
    }
    assert.match(attachments[0], /^note\.txt \(text\/plain\)/);
    assert.ok(!attachments.join('\n').includes('https://'));
  }
  assert.ok(!f.methods().includes('fileInfo'));
});

test('live policy references and their backscroll honour a disabled fetch_attachment', async (t) => {
  const f = accessFixture();
  f.state.messages = [message];
  f.state.listed = [joined()];
  const h = connectHost(new SlackMcplServer(f.adapter, { disabledTools: ['fetch_attachment'] }));
  t.after(() => h.close());
  await initialize(h, true);
  await h.host.sendRequest(method.FEATURE_SETS_UPDATE, { effectiveCapabilities: FULL_GRANT });
  await until(() => h.hostSaw.some((r) => r.method === method.CHANNELS_REGISTER), 'registration');
  await f.emit({ type: 'message', channel: 'C1', channel_type: 'channel', user: 'U1', ts: '2.0', text: '<@UBOT> files', files });
  await until(() => h.hostSaw.some((r) => r.method === method.PUSH_EVENT), 'file delivery');
  const params = h.hostSaw.find((r) => r.method === method.PUSH_EVENT)!.params as any;
  const text = params.payload.content.map((c: { text: string }) => c.text).join('\n');
  assert.doesNotMatch(text, /fetch_attachment/);
  assert.match(text, /<backscroll[\s\S]*note\.txt \(text\/plain\) — content unavailable through this server[\s\S]*<\/backscroll>/);
  assert.match(text, /\[attachments: 4\]\n- note\.txt \(text\/plain\) — content unavailable through this server/);
  assert.ok(!JSON.stringify(params).includes('https://'));
  assert.ok(!f.methods().includes('fileInfo'));
});

test('missing files:read withholds refs without withholding admitted text', async () => {
  const f = accessFixture({ scopes: accessScopes.filter((scope) => scope !== 'files:read') });
  f.state.messages = [message];
  const withheld = files.map(file => ({ channelId: 'C1', name: 'attachment (download unavailable)', downloadUnavailable: 'files:read', isImage: file.mimetype?.startsWith('image/') ?? false }));
  assert.deepEqual((await f.adapter.fetchHistory('C1')).messages[0].attachments, withheld);
  const received: { attachments: unknown; content: unknown }[] = [];
  f.adapter.onMessage((msg) => { received.push({ attachments: msg.attachments, content: msg.content }); });
  await f.emit({ type: 'message', channel: 'C1', user: 'U1', ts: '2.0', text: 'text', files });
  assert.deepEqual(received, [{ attachments: withheld, content: 'text' }]);
  for (const ref of (await f.adapter.fetchHistory('C1')).messages[0].attachments) {
    assert.match(policyFileNote(ref as import('../src/file-access.js').PolicyFileRef), /file access.*host.*restore.*re-read.*current attachment reference/);
  }
});

test('file hints participate in bounded history accounting and continuation rechecks', async () => {
  const f = accessFixture();
  f.state.messages = Array.from({ length: 12 }, (_, i) => ({ ts: `${20 - i}.0`, text: 'x', files }));
  f.state.more = true;
  const result = await f.adapter.readHistory('C1', { maxBytes: 2048 });
  assert.equal(result.pagination.stopReason, 'byte_limit');
  assert.ok(result.messages.length < 12);
  assert.ok(result.pagination.nextCursor);
  f.state.conversation = { ...joined(), is_member: false };
  await assert.rejects(f.adapter.readHistory('C1', { maxBytes: 2048, cursor: result.pagination.nextCursor }));
});

test('legacy references retain URLs and no new file metadata requests', async () => {
  const f = accessFixture({ legacy: true });
  f.state.messages = [message];
  const result = await f.adapter.fetchHistory('C1');
  assert.deepEqual(result.messages[0].attachments[0], { name: 'note.txt', mimeType: 'text/plain', url: files[0].url_private });
  assert.deepEqual(f.methods(), ['history', 'user']);
});


test('non-visible markers other than check_file_info offer no download ID or lookup', () => {
  for (const file_access of ['hidden', '', null, false]) {
    const [ref] = policyFileRefs([{ mode: 'hosted', id: 'F1', file_access }], 'C1');
    assert.equal(ref.fileId, undefined);
    assert.match(policyFileNote(ref), /not downloadable/);
    assert.ok(!policyFileNote(ref).includes('fetch_attachment'));
  }
  for (const file of [{ mode: 'hosted', id: 'F1' }, { mode: 'hosted', id: 'F1', file_access: 'visible' }]) {
    assert.equal(policyFileRefs([file], 'C1')[0].fileId, 'F1');
  }
});

test('unavailable file markers do not invent a missing-ID diagnosis', () => {
  for (const file of [{ id: 'F1', mode: 'external' }]) {
    const note = policyFileNote(policyFileRefs([file], 'C1')[0]);
    assert.match(note, /unavailable or unverified/);
    assert.doesNotMatch(note, /is missing/);
  }
});

test('check_file_info stub preserves an ID hint, never byte authorization', () => {
  const ref = policyFileRefs([{ id: 'F2', file_access: 'check_file_info' }], 'C1')[0];
  assert.equal(ref.fileId, 'F2');
  assert.match(policyFileNote(ref), /fetch_attachment/);
});


test('check_file_info hints never override explicit unavailable states', () => {
  for (const state of [{ deleted: true }, { is_tombstoned: true }, { is_external: true },
    { mode: 'external' }, { mode: 'unknown' }]) {
    const [ref] = policyFileRefs([{ id: 'F1', file_access: 'check_file_info', ...state }], 'C1');
    assert.equal(ref.fileId, undefined);
    assert.doesNotMatch(policyFileNote(ref), /fetch_attachment/);
  }
});

test('legacy attachment URL/path wins over an unrelated channelId property', async () => {
  const { isPolicyFileRef } = await import('../src/file-access.js');
  assert.equal(isPolicyFileRef({ channelId: 'C1', path: 'https://files.slack.com/old' }), false);
  assert.equal(isPolicyFileRef({ channelId: 'C1', url: 'https://files.slack.com/old' }), false);
  assert.equal(isPolicyFileRef({ channelId: 'C1' }), true);
});


test('unset policy renders null-ID files as legacy URLs; policy never emits a null identity', async () => {
  const file = { id: null, mode: 'hosted', name: 'note.txt', mimetype: 'text/plain', url_private: files[0].url_private };
  const f = accessFixture({ legacy: true });
  f.state.messages = [{ ts: '1.0', user: 'U1', text: 'prior', files: [file] }];
  const result = await f.adapter.fetchHistory('C1');
  assert.deepEqual(result.messages[0].attachments, [{ name: 'note.txt', mimeType: 'text/plain', url: file.url_private }]);
  assert.deepEqual(f.methods(), ['history', 'user']);
  const [ref] = policyFileRefs([file], 'C1');
  assert.equal(ref.fileId, undefined);
  assert.match(policyFileNote(ref), /not downloadable/);
});


test('policy file hints reject malformed string IDs and classify image extensions', () => {
  assert.equal(policyFileRefs([{ id: 'not-a-file-id', mode: 'hosted' }], 'C1')[0].fileId, undefined);
  assert.equal(policyFileRefs([{ id: 'F1', mode: 'hosted', name: 'photo.png' }], 'C1')[0].isImage, true);
  assert.equal(policyFileRefs([{ id: 'F1', mode: 'hosted', name: 'photo.png', mimetype: 'text/plain' }], 'C1')[0].isImage, false);
});


test('backscroll file rendering is explicitly policy-only, not selected by legacy extra metadata', () => {
  const message = { id: '1.0', timestamp: new Date(0), authorName: 'Ann', content: 'hi',
    attachments: [{ name: 'note', channelId: 'C1' } as { name: string }] };
  assert.equal(backscrollLine(message), '[1970-01-01T00:00:00.000Z id=1.0] Ann [attachments: note]: hi');
  const policy = { ...message, attachments: policyFileRefs([{ id: 'F1', name: 'note', mode: 'hosted' }], 'C1') };
  assert.doesNotMatch(backscrollLine(policy), /fetch_attachment/);
  assert.match(backscrollLine({ ...policy, policyAttachments: true }), /fetch_attachment/);
  assert.match(backscrollBlock([policy], { isDM: false, policyAttachments: true }), /fetch_attachment/);
});
