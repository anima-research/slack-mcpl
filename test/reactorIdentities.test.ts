/** The output contract is exercised through the production adapter and server over JSON-RPC. */
import test from 'node:test';
import assert from 'node:assert/strict';
import { SlackAdapter, type SlackWebLike } from '../src/slack-adapter.js';
import { SlackMcplServer } from '../src/server.js';
import { connectHost, initialize } from './harness.js';

async function fixture(t: { after(fn: () => unknown): void }, tool: string,
  messages: Array<Record<string, unknown>>, cache: Array<[string, unknown]> = [], bot: string | null = 'UBOT') {
  const calls: string[] = [];
  const page = async (args: { oldest?: string; latest?: string }) => {
    calls.push(tool === 'fetch_history' ? 'history' : 'replies');
    return { messages: messages.filter(m => (!args.oldest || Number(m.ts) > Number(args.oldest)) &&
      (!args.latest || Number(m.ts) < Number(args.latest))) };
  };
  const web = {
    conversations: { list: async () => { calls.push('list'); return { channels: [] }; }, history: page, replies: page },
    users: { info: async ({ user }: { user: string }) => {
      calls.push(`users.info:${user}`); return { user: { profile: { display_name: 'Author' } } };
    } },
  } as unknown as SlackWebLike;
  const slack = new SlackAdapter(web, { on() {}, async start() {}, async disconnect() {} }, bot, 'test');
  // Seed only the existing cache; no production cache population path is added.
  const userNameCache = (slack as any).userNameCache as Map<string, unknown>;
  for (const [id, name] of cache) userNameCache.set(id, name);
  const h = connectHost(new SlackMcplServer(slack));
  t.after(() => h.close());
  await initialize(h, false);
  const read = async (extra: Record<string, unknown> = {}) => {
    const result = await h.host.sendRequest('tools/call', { name: tool,
      arguments: { channelId: 'C1', ...(tool === 'fetch_thread' ? { threadTs: '1.0' } : {}), reactors: true, ...extra } }) as
      { isError?: boolean; content: Array<{ text: string }> };
    return { result, text: result.content[0]!.text, value: result.isError ? undefined : JSON.parse(result.content[0]!.text) };
  };
  return { read, calls, cache: userNameCache, slack };
}
const ids = ['U2', 'W3', 'UBOT'];
// Unless a test says otherwise, reads below pass reactors: true.

for (const tool of ['fetch_history', 'fetch_thread']) {
  for (const [label, cache, users] of [
    ['warm', [['U2', 'Alice'], ['W3', 'Bea'], ['UBOT', 'Bot']], [{ id: 'U2', name: 'Alice' }, { id: 'W3', name: 'Bea' }, { id: 'UBOT', name: 'Bot' }]],
    ['cold', [], ids.map(id => ({ id }))],
    ['partial', [['W3', 'Bea']], [{ id: 'U2' }, { id: 'W3', name: 'Bea' }, { id: 'UBOT' }]],
  ] as Array<[string, Array<[string, unknown]>, unknown[]]>) {
    test(`${tool}: ${label} cache decorates authoritative IDs without reactor profile calls`, async t => {
      const h = await fixture(t, tool, [{ ts: '1.0', user: 'UAUTHOR', text: 'ordinary',
        reactions: [{ name: 'eyes', count: 7, users: ids }] }], cache);
      const out = await h.read();
      assert.notEqual(out.result.isError, true);
      assert.deepEqual(out.value.messages[0].reactions, [{ name: 'eyes', count: 7, own: true, users, usersUnknown: 4 }]);
      assert.equal(out.value.messages[0].reactionsIncomplete, undefined);
      assert.deepEqual(h.calls, [tool === 'fetch_history' ? 'history' : 'replies', 'users.info:UAUTHOR']);
      assert.equal(h.cache.size, cache.length + 1, 'only the baseline author lookup populates the cache');
    });
  }

  test(`${tool}: hostile cached decoration is omitted at the server output boundary`, async t => {
    const names: unknown[] = ['', 'U0', null, 42, {}, 'line\u2028separator', 'paragraph\u2029separator',
      'c0\u0000', 'c0\u001f', 'del\u007f', 'c1\u0085', 'c1\u009f', 'high\ud800', 'low\udfff', 'x'.repeat(81),
      'x'.repeat(80), '😀', ' Alice '];
    const cache: Array<[string, unknown]> = names.map((name, i) => [`U${i}`, i === 1 ? 'U1' : name]);
    const h = await fixture(t, tool, [{ ts: '1.0', text: 'ordinary', reactions: [{ name: 'eyes', count: names.length, users: cache.map(([id]) => id) }] }], cache);
    const out = await h.read();
    assert.notEqual(out.result.isError, true);
    assert.equal(/[\u2028\u2029]/u.test(out.text), false, 'ordinary text plus unsafe cached names adds no raw line/paragraph separator');
    assert.deepEqual(out.value.messages[0].reactions[0].users, cache.map(([id, name], i) => ({ id, ...(i >= 15 ? { name } : {}) })));
    assert.deepEqual(h.calls, [tool === 'fetch_history' ? 'history' : 'replies']);
  });

  test(`${tool}: missing, invalid, duplicate and contradictory counts do not claim exact completeness`, async t => {
    const badCounts: unknown[] = [undefined, -1, 1.5, '3', null, Infinity, Number.MAX_SAFE_INTEGER + 1, 1];
    const reactions = badCounts.map((count, i) => ({ name: `bad${i}`, ...(count !== undefined ? { count } : {}), users: ['U2', 'W3'] }));
    reactions.push({ name: 'duplicate', count: 4, users: ['U2', 'U2'] });
    const h = await fixture(t, tool, [{ ts: '1.0', reactions }]);
    const out = await h.read();
    assert.equal(out.value.messages[0].reactionsIncomplete, true);
    // Valid IDs remain visible, but incomplete is explicit and no usersUnknown is claimed.
    assert.deepEqual(out.value.messages[0].reactions, [
      ...badCounts.map((count, i) => ({ name: `bad${i}`, ...(count === 1 ? { count } : {}), users: [{ id: 'U2' }, { id: 'W3' }] })),
      { name: 'duplicate', count: 4, users: [{ id: 'U2' }, { id: 'U2' }] },
    ]);
  });

  test(`${tool}: malformed users omit the entire list but preserve count and baseline ownership`, async t => {
    const malformed: unknown[] = [null, 'U2', {}, 12, ['U2', 3], ['UBOT', 'bad'], ['u2'], ['U'], ['B123'], ['U2\n'], undefined, Array(1), ['bad'], [...Array.from({ length: 50 }, (_, i) => `U${i}`), 'bad']];
    const h = await fixture(t, tool, [{ ts: '1.0', reactions: malformed.map((users, i) => ({ name: `emoji${i}`, count: 2, users })) }]);
    const out = await h.read();
    assert.equal(out.value.messages[0].reactionsIncomplete, true);
    assert.deepEqual(out.value.messages[0].reactions.map((r: any) => r.name), malformed.map((_, i) => `emoji${i}`));
    out.value.messages[0].reactions.forEach((r: any, i: number) => {
      assert.equal(r.users, undefined); assert.equal(r.usersUnknown, undefined); assert.equal(r.count, 2);
      // Even malformed Slack IDs do not redefine the legacy own calculation.
      assert.equal(r.own, i === 5 ? true : undefined);
    });
  });

  for (const [label, users, count] of [
    ['missing count', ['U2'], undefined], ['contradictory count', ['U2', 'W3'], 1],
    ['duplicate IDs', ['U2', 'U2'], 2], ['invalid count', ['U2'], -1],
  ] as Array<[string, string[], number | undefined]>) {
    test(`${tool}: isolated ${label} marks incomplete without exact unknown arithmetic`, async t => {
      const h = await fixture(t, tool, [{ ts: '1.0', reactions: [{ name: 'e', users, count }] }]);
      const out = await h.read(); const m = out.value.messages[0];
      assert.equal(m.reactionsIncomplete, true); assert.equal(m.reactions[0].usersUnknown, undefined);
      assert.deepEqual(m.reactions[0].users, users.map(id => ({ id })));
    });
  }

  for (const [label, tail] of [
    ['duplicate IDs', { name: 'tail', count: 2, users: ['U1', 'U1'] }],
    ['malformed users', { name: 'tail', count: 2, users: 'U1' }],
    ['contradictory count', { name: 'tail', count: 1, users: ['U1', 'U2'] }],
    ['structurally malformed entry', null],
  ] as Array<[string, unknown]>) {
    test(`${tool}: ${label} past the 20-reaction cap still sets reactionsIncomplete`, async t => {
      const valid = Array.from({ length: 20 }, (_, i) => ({ name: `e${i}`, count: 1, users: ['U1'] }));
      const h = await fixture(t, tool, [{ ts: '1.0', reactions: [...valid, tail] }]);
      const m = (await h.read()).value.messages[0];
      assert.deepEqual(m.reactions, valid.map(({ name }) => ({ name, count: 1, own: false, users: [{ id: 'U1' }] })));
      assert.equal(m.reactionsOmitted, tail === null ? undefined : 1);
      assert.equal(m.reactionsIncomplete, true);
    });
  }

  test(`${tool}: local actor cap, Slack truncation and emoji cap stay distinct; own uses the uncapped list`, async t => {
    const source = [...Array.from({ length: 52 }, (_, i) => `U${i}`), 'UBOT'];
    const h = await fixture(t, tool, [{ ts: '1.0', reactions: [
      { name: 'eyes', count: 60, users: source },
      ...Array.from({ length: 21 }, (_, i) => ({ name: `e${i}`, count: 0, users: [] })),
    ] }]);
    const out = await h.read(); const m = out.value.messages[0];
    assert.equal(m.reactionsOmitted, 2); assert.equal(m.reactionsIncomplete, undefined);
    assert.deepEqual(m.reactions, [
      { name: 'eyes', count: 60, own: true, users: source.slice(0, 50).map(id => ({ id })), usersOmitted: 3, usersUnknown: 7 },
      ...Array.from({ length: 19 }, (_, i) => ({ name: `e${i}`, count: 0, own: false, users: [] })),
    ]);
  });

  test(`${tool}: own false and unknown retain baseline semantics independent of names`, async t => {
    const h = await fixture(t, tool, [{ ts: '1.0', reactions: [
      { name: 'complete', count: 1, users: ['U2'] }, { name: 'partial', count: 2, users: ['U2'] },
      { name: 'missing', count: 2 }, { name: 'invalid_count', count: -1, users: ['UBOT'] },
      { name: 'legacy_bad_id', count: 1, users: ['bad'] }, { name: 'legacy_duplicates', count: 2, users: ['U2', 'U2'] },
    ] }], [['U2', 'UBOT'], ['UBOT', 'U2']]);
    const out = await h.read();
    // Without the bot's ID in the list, invalid or duplicate IDs leave own unknown;
    // a listed bot ID still gives own: true (the ['UBOT', 'bad'] malformed-users case above).
    assert.deepEqual(out.value.messages[0].reactions.map((r: any) => r.own), [false, undefined, undefined, true, undefined, undefined]);
    // An unknown bot ID leaves own absent for complete, truncated and malformed lists alike.
    const unknown = await fixture(t, tool, [{ ts: '1.0', reactions: [{ name: 'e', count: 1, users: ['UBOT'] },
      { name: 'truncated', count: 2, users: ['U2'] }, { name: 'malformed', count: 1, users: ['bad'] }] }], [], null);
    assert.deepEqual((await unknown.read()).value.messages[0].reactions.map((r: any) => 'own' in r), [false, false, false]);
  });

  for (const reactions of [undefined, []]) {
    test(`${tool}: no-reaction byte parity ${reactions === undefined ? 'absent' : 'empty'}`, async t => {
      const h = await fixture(t, tool, [{ ts: '1.0', text: 'hello', ...(reactions ? { reactions } : {}) }]);
      const out = await h.read();
      assert.equal(out.text, JSON.stringify({
        messages: [{ id: '1.0', author: 'bot', timestamp: '1970-01-01T00:00:01.000Z', content: 'hello', rootTs: '1.0' }],
        channel: { id: 'C1', writable: true },
        pagination: { scanned: 1, matched: 1, returned: 1, pages: 1, scanComplete: true, stopReason: 'exhausted',
          threadRepliesSearched: tool === 'fetch_thread', scope: tool === 'fetch_history' ? 'channel_messages' : 'single_thread' },
      }));
    });
  }

  test(`${tool}: actor bytes hold back a whole record with a usable continuation and oversized-first error`, async t => {
    const users = Array.from({ length: 50 }, (_, i) => `U${i}`);
    const cache: Array<[string, unknown]> = users.map(id => [id, 'n'.repeat(80)]);
    const big = { ts: '2.0', text: 'ordinary', reactions: [{ name: 'eyes', count: 50, users }] };
    const small = { ts: '1.0', text: 'ordinary' };
    // History selects newest first then presents oldest first; replies selects oldest first.
    const messages = tool === 'fetch_history' ? [big, { ...small, ts: '3.0' }] : [small, big];
    const h = await fixture(t, tool, messages, cache);
    const out = await h.read({ maxBytes: 2048 });
    assert.notEqual(out.result.isError, true);
    assert.ok(Buffer.byteLength(out.text) <= 2048); assert.equal(out.value.messages.length, 1);
    assert.equal(out.value.pagination.stopReason, 'byte_limit'); assert.ok(out.value.pagination.nextCursor);
    const next = await h.read({ maxBytes: 16384, cursor: out.value.pagination.nextCursor });
    assert.notEqual(next.result.isError, true); assert.ok(Buffer.byteLength(next.text) <= 16384);
    assert.deepEqual(next.value.messages.map((m: any) => m.id), ['2.0']);
    assert.equal(next.value.messages[0].reactions[0].users.length, 50);
    const onlyBig = await fixture(t, tool, [big], cache);
    const error = await onlyBig.read({ maxBytes: 2048 });
    assert.equal(error.result.isError, true); assert.match(error.text, /call again with maxBytes of at least/);
    const needed = Number(error.text.match(/maxBytes of at least ([\d,]+)/)![1]!.replaceAll(',', ''));
    const recovered = await onlyBig.read({ maxBytes: needed });
    assert.notEqual(recovered.result.isError, true); assert.ok(Buffer.byteLength(recovered.text) <= needed);
    assert.equal(recovered.value.messages[0].reactions[0].users.length, 50);
  });

  test(`${tool}: reactor lists are opt-in; without reactors, reactions keep #57's fields`, async t => {
    const messages = [
      { ts: '1.0', text: 'a', reactions: [{ name: 'eyes', count: 3, users: ['U2', 'UBOT'] }, { name: 'dup', count: 2, users: ['U2', 'U2'] }] },
      { ts: '2.0', text: 'b', reactions: [{ name: 'ok', count: 1, users: ['U2'] }] },
    ];
    const h = await fixture(t, tool, messages, [['U2', 'Alice']]);
    for (const reactors of [undefined, false]) {
      const out = await h.read({ reactors });
      assert.notEqual(out.result.isError, true);
      const m = out.value.messages.find((x: any) => x.id === '1.0');
      assert.deepEqual(m.reactions, [{ name: 'eyes', count: 3, own: true }, { name: 'dup', count: 2 }]);
      // The flag describes Slack's data, so it does not depend on reactors.
      assert.equal(m.reactionsIncomplete, true);
      assert.equal(/users|Alice/.test(out.text), false);
    }
    // reactors is not part of the query a cursor belongs to.
    const first = await h.read({ reactors: undefined, limit: 1 });
    assert.ok(first.value.pagination.nextCursor);
    const next = await h.read({ limit: 1, cursor: first.value.pagination.nextCursor });
    assert.notEqual(next.result.isError, true, next.text);
    assert.ok(next.value.messages[0].reactions[0].users);
    const refused = await h.read({ reactors: 'yes' });
    assert.equal(refused.result.isError, true);
    assert.match(refused.text, /reactors must be a boolean/);
  });

  test(`${tool}: usersOmitted appears past 50 IDs, not at 50`, async t => {
    const list = (n: number) => Array.from({ length: n }, (_, i) => `U${i}`);
    const h = await fixture(t, tool, [{ ts: '1.0', reactions: [
      { name: 'fifty', count: 50, users: list(50) }, { name: 'fiftyone', count: 51, users: list(51) },
    ] }]);
    const [fifty, fiftyOne] = (await h.read()).value.messages[0].reactions;
    assert.deepEqual(fifty, { name: 'fifty', count: 50, own: false, users: list(50).map(id => ({ id })) });
    assert.equal(fiftyOne.users.length, 50); assert.equal(fiftyOne.usersOmitted, 1);
  });

  test(`${tool}: the name bound counts UTF-16 units, not code points`, async t => {
    const h = await fixture(t, tool, [{ ts: '1.0', reactions: [{ name: 'e', count: 2, users: ['U1', 'U2'] }] }],
      [['U1', '😀'.repeat(40)], ['U2', '😀'.repeat(41)]]);
    assert.deepEqual((await h.read()).value.messages[0].reactions[0].users, [{ id: 'U1', name: '😀'.repeat(40) }, { id: 'U2' }]);
  });

  test(`${tool}: an invalid count without users is flagged`, async t => {
    const h = await fixture(t, tool, [{ ts: '1.0', reactions: [{ name: 'eyes', count: -1 }] }]);
    const m = (await h.read({ reactors: undefined })).value.messages[0];
    assert.deepEqual(m.reactions, [{ name: 'eyes' }]);
    assert.equal(m.reactionsIncomplete, true);
    const absent = await fixture(t, tool, [{ ts: '1.0', reactions: [{ name: 'eyes' }] }]);
    assert.equal((await absent.read()).value.messages[0].reactionsIncomplete, undefined, 'an absent count is not malformed');
  });
}

test('backscroll builds no reactor lists', async t => {
  const h = await fixture(t, 'fetch_history', [{ ts: '1.0', text: 'a', reactions: [{ name: 'eyes', count: 2, users: ['U2', 'UBOT'] }] }]);
  const { messages } = await h.slack.fetchHistory('C1');
  assert.deepEqual(messages[0]!.reactions, [{ name: 'eyes', count: 2, own: true }]);
});
