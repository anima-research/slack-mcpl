import test from 'node:test';
import assert from 'node:assert/strict';
import {
  extractSlackUserIds,
  fetchSlackHistory,
  formatSlackText,
  resolveSlackUserNames,
  type SlackHistoryClient,
  type SlackUserInfoClient,
} from '../src/content.js';
import { policyFileRefs } from '../src/file-access.js';

test('extractSlackUserIds handles bulk mentions, duplicates, adjacent tokens, and malformed refs', () => {
  const bulk = Array.from({ length: 120 }, (_, i) => `<@U${i % 40}${i % 3 === 0 ? `|user${i}` : ''}>`).join(' ');
  const ids = extractSlackUserIds(bulk);
  assert.equal(ids.length, 40);
  assert.equal(ids[0], 'U0');
  assert.equal(ids[39], 'U39');

  // Adjacent mentions and empty fallback syntax.
  assert.deepEqual(extractSlackUserIds('<@U1><@U2|><@U1|dup><@U3>'), ['U1', 'U2', 'U3']);

  // Boundary / malformed tokens are ignored cleanly.
  assert.deepEqual(extractSlackUserIds(''), []);
  assert.deepEqual(extractSlackUserIds('<@> <@u123> <@U123 <#C1|gen> <!here> <https://example.com>'), []);
});

test('formatSlackText handles bulk references, empty link labels, and hostile display names without re-expansion', () => {
  const names = new Map<string, string>([
    ['U1', 'alice'],
    ['U2', 'bob <#C999|evil> <!channel>'],
    ['U3', 'R&D <https://evil.test|click>'],
  ]);
  const raw = 'hi <@U1>, <@U2>, <@U3>, <@U4|fallback &amp; co>, <@U5>, <#C1|general>, <#C2>, <!here>, <https://a.test|docs>, <https://b.test|>, <https://c.test|   >, <https://d.test>';
  const out = formatSlackText(raw, names);

  assert.equal(
    out,
    'hi @alice (uid:U1), @"bob \\u003c#C999|evil\\u003e \\u003c!channel\\u003e" (uid:U2), ' +
      '@"R&D \\u003chttps://evil.test|click\\u003e" (uid:U3), @"fallback & co" (uid:U4), @U5 (uid:U5), ' +
      '#general, #C2, @here, docs (https://a.test), https://b.test, https://c.test, https://d.test',
  );
  // Ensure empty-label links never leave stray leading space or empty parens.
  assert.equal(formatSlackText('<https://example.com|>', new Map()), 'https://example.com');
  assert.equal(formatSlackText('<https://example.com|   >', new Map()), 'https://example.com');
  assert.equal(formatSlackText('', new Map()), '');
});

test('resolveSlackUserNames batches bulk lookups, normalizes/dedupes IDs, and separates permanent vs transient errors', async () => {
  const called: string[] = [];
  let inFlight = 0;
  let maxInFlight = 0;

  const client: SlackUserInfoClient = {
    users: {
      async info({ user }) {
        called.push(user);
        inFlight++;
        maxInFlight = Math.max(maxInFlight, inFlight);
        await new Promise((r) => setTimeout(r, 1));
        inFlight--;

        if (user === 'U_MISSING') {
          throw Object.assign(new Error('user_not_found'), { data: { error: 'user_not_found' } });
        }
        if (user === 'U_LIMITED') {
          throw Object.assign(new Error('ratelimited'), { data: { error: 'ratelimited' } });
        }
        if (user === 'U_MALFORMED') {
          return undefined as unknown as { user?: { name?: string } };
        }
        if (user === 'U_BLANK_DISPLAY') {
          return { user: { profile: { display_name: '   ' }, real_name: 'Real Name', name: 'handle' } };
        }
        if (user === 'U_SPACED') {
          return { user: { profile: { display_name: ' spaced ' } } };
        }
        return { user: { profile: { display_name: `name-${user}` } } };
      },
    },
  };

  const cache = new Map<string, string>([['U_CACHED', 'Already Cached']]);
  const bulkIds = [
    ...Array.from({ length: 18 }, (_, i) => `U${i}`),
    'U0', ' U1 ', '', '   ', 'U_CACHED', 'U_MISSING', 'U_LIMITED', 'U_MALFORMED', 'U_BLANK_DISPLAY', 'U_SPACED',
  ];

  const failed = await resolveSlackUserNames(client, cache, bulkIds);

  // Concurrency is bounded to 8.
  assert.ok(maxInFlight <= 8, `expected <= 8 concurrent users.info calls, saw ${maxInFlight}`);
  // Cached, empty, whitespace-only, and duplicate IDs were skipped.
  assert.equal(called.includes('U_CACHED'), false);
  assert.equal(called.includes(''), false);
  assert.equal(called.includes('   '), false);
  assert.equal(called.filter((id) => id === 'U0').length, 1);
  assert.equal(called.filter((id) => id === 'U1').length, 1);

  // Permanent refusal cached as raw ID; transient errors stay uncached and reported in `failed`.
  assert.equal(cache.get('U_MISSING'), 'U_MISSING');
  assert.equal(failed.has('U_MISSING'), false);
  assert.equal(cache.has('U_LIMITED'), false);
  assert.equal(failed.has('U_LIMITED'), true);

  // Malformed empty payload falls back to ID cleanly instead of crashing.
  assert.equal(cache.get('U_MALFORMED'), 'U_MALFORMED');
  // Whitespace-only display_name falls back to real_name; non-blank display_name keeps its characters.
  assert.equal(cache.get('U_BLANK_DISPLAY'), 'Real Name');
  assert.equal(cache.get('U_SPACED'), ' spaced ');
});

test('fetchSlackHistory handles zero/negative maxMessages, oversized pages, and malformed page containers', async () => {
  let calls = 0;
  const noopClient: SlackHistoryClient = {
    conversations: {
      async history() {
        calls++;
        return { messages: [] };
      },
    },
  };
  assert.deepEqual(await fetchSlackHistory(noopClient, { channel: 'C1', maxMessages: 0 }), { messages: [], truncated: false });
  assert.deepEqual(await fetchSlackHistory(noopClient, { channel: 'C1', maxMessages: -5 }), { messages: [], truncated: false });
  assert.deepEqual(await fetchSlackHistory(noopClient, { channel: 'C1', maxMessages: Number.NaN }), { messages: [], truncated: false });
  assert.equal(calls, 0, 'non-positive maxMessages must not issue a limit <= 0 API call');

  // Server returns more rows than requested limit without a next_cursor -> must cap and mark truncated.
  const oversizedClient: SlackHistoryClient = {
    conversations: {
      async history() {
        return {
          messages: [
            { ts: '10.0', text: 'newest' },
            { ts: '9.0', text: 'ninth' },
            { ts: '8.0', text: 'eighth' },
            { ts: '7.0', text: 'seventh' },
          ],
          response_metadata: {},
        };
      },
    },
  };
  const capped = await fetchSlackHistory(oversizedClient, { channel: 'C1', maxMessages: 2 });
  assert.equal(capped.truncated, true);
  assert.equal(capped.stopReason, 'message_limit');
  assert.deepEqual(capped.messages.map((m) => m.ts), ['9.0', '10.0'], 'retains newest 2 in oldest-first order');

  // Null/undefined page container under rejectCursorCycles throws policy refusal instead of raw TypeError.
  const nullClient: SlackHistoryClient = {
    conversations: {
      async history() {
        return null as unknown as { messages?: unknown[] };
      },
    },
  };
  await assert.rejects(
    fetchSlackHistory(nullClient, { channel: 'C1', maxMessages: 10, rejectCursorCycles: true }),
    /No backscroll context was returned: Slack returned a malformed history page/,
  );

  // Page limit stops cleanly with page_limit stopReason.
  let pageNum = 0;
  const pagedClient: SlackHistoryClient = {
    conversations: {
      async history() {
        pageNum++;
        return {
          messages: [{ ts: `${100 - pageNum}.0`, text: `p${pageNum}` }],
          response_metadata: { next_cursor: `cur_${pageNum}` },
        };
      },
    },
  };
  const pageCapped = await fetchSlackHistory(pagedClient, { channel: 'C1', maxMessages: 100, maxPages: 2, rejectCursorCycles: true });
  assert.equal(pageCapped.truncated, true);
  assert.equal(pageCapped.stopReason, 'page_limit');
  assert.deepEqual(pageCapped.messages.map((m) => m.ts), ['98.0', '99.0']);
});

test('policyFileRefs handles bulk, empty, malformed, and mixed-state attachment arrays cleanly', () => {
  assert.deepEqual(policyFileRefs(null, 'C1'), []);
  assert.deepEqual(policyFileRefs(undefined, 'C1'), []);
  assert.deepEqual(policyFileRefs('not-an-array', 'C1'), []);
  assert.deepEqual(policyFileRefs([], 'C1'), []);

  const refs = policyFileRefs([
    null,
    42,
    ['nested'],
    { id: 'F1', mode: 'hosted', name: 'ok.png', mimetype: 'image/png' },
    { id: 'F2', mode: 'hosted', deleted: true, name: 'gone.txt' },
    { id: 'F3', file_access: 'check_file_info', name: 'stub.csv' },
    { id: 'bad-id', mode: 'hosted', name: 'bad.txt' },
    { id: 'F4', mode: 'external', is_external: true, name: 'ext.pdf' },
  ], 'C1');

  assert.equal(refs.length, 5);
  assert.deepEqual(refs[0], { channelId: 'C1', fileId: 'F1', name: 'ok.png', mimeType: 'image/png', isImage: true });
  assert.equal(refs[1].fileId, undefined, 'deleted file offers no download fileId');
  assert.equal(refs[2].fileId, 'F3', 'check_file_info stub preserves valid fileId');
  assert.equal(refs[3].fileId, undefined, 'invalid file ID format offers no fileId');
  assert.equal(refs[4].fileId, undefined, 'external file offers no fileId');
});
