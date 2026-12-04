import test from 'node:test';
import assert from 'node:assert/strict';
import { retryAfterSeconds as parseHeaderRetryAfter, MAX_ADVISED_WAIT_SECONDS } from '../src/content.js';
import {
  FAILED_WAIT_SECONDS,
  MAX_TIMER_MS,
  SLACK_ERROR_CODES,
  clampSleepMs,
  computeWaitToAskAgain,
  parseRetryAfterError,
  socketReconnectDelayMs,
} from '../src/retry-after.js';

const NOW = Date.UTC(2026, 9, 21, 7, 27, 0); // Wed, 21 Oct 2026 07:27:00 GMT

test('retryAfterSeconds (header) parses valid numeric seconds and rejects overflow/negative/malformed values', () => {
  assert.equal(parseHeaderRetryAfter('0', NOW), 0);
  assert.equal(parseHeaderRetryAfter('0.0', NOW), 0);
  assert.equal(parseHeaderRetryAfter('0.1', NOW), 1);
  assert.equal(parseHeaderRetryAfter('  45  ', NOW), 45);
  assert.equal(parseHeaderRetryAfter('12.3', NOW), 13);
  assert.equal(parseHeaderRetryAfter(String(MAX_ADVISED_WAIT_SECONDS), NOW), 3600);
  assert.equal(parseHeaderRetryAfter(String(Number.MAX_SAFE_INTEGER), NOW), Number.MAX_SAFE_INTEGER);

  // Overflowing and unsafe integers must not become Infinity or lose precision.
  assert.equal(parseHeaderRetryAfter('9'.repeat(400), NOW), undefined);
  assert.equal(parseHeaderRetryAfter('100000000000000000000', NOW), undefined);

  // Negative, scientific notation, blank, and non-numeric values are rejected.
  for (const bad of [null, undefined, '', '   ', '-1', '-0', '1e3', 'NaN', 'Infinity', 'soon', '10s']) {
    assert.equal(parseHeaderRetryAfter(bad, NOW), undefined, `expected undefined for ${JSON.stringify(bad)}`);
  }
});

test('retryAfterSeconds (header) parses strict RFC 9110 IMF-fixdate and guards non-finite clocks', () => {
  // 60 seconds in the future
  assert.equal(parseHeaderRetryAfter('Wed, 21 Oct 2026 07:28:00 GMT', NOW), 60);
  // Fractional sub-second remainder rounds up
  assert.equal(parseHeaderRetryAfter('Wed, 21 Oct 2026 07:27:01 GMT', NOW + 100), 1);
  // Exact match and past dates clamp to 0
  assert.equal(parseHeaderRetryAfter('Wed, 21 Oct 2026 07:27:00 GMT', NOW), 0);
  assert.equal(parseHeaderRetryAfter('Wed, 21 Oct 2026 07:26:00 GMT', NOW), 0);
  // Valid leap day (2024-02-29 is Thursday) vs invalid leap day (2025-02-29)
  assert.equal(parseHeaderRetryAfter('Thu, 29 Feb 2024 00:00:00 GMT', Date.UTC(2024, 1, 28, 23, 59, 50)), 10);
  assert.equal(parseHeaderRetryAfter('Sat, 29 Feb 2025 00:00:00 GMT', NOW), undefined);

  // Non-finite `now` must never produce NaN.
  assert.equal(parseHeaderRetryAfter('Wed, 21 Oct 2026 07:28:00 GMT', Number.NaN), undefined);
  assert.equal(parseHeaderRetryAfter('Wed, 21 Oct 2026 07:28:00 GMT', Number.POSITIVE_INFINITY), undefined);

  // Obsolete RFC 850, asctime, wrong weekday, and non-GMT forms are rejected.
  for (const bad of [
    'Thu, 21 Oct 2026 07:28:00 GMT', // wrong weekday
    'Wed, 21 Oct 2026 07:28:00 UTC', // non-GMT
    'Wednesday, 21-Oct-26 07:28:00 GMT', // RFC 850
    'Wed Oct 21 07:28:00 2026', // asctime
    'Wed, 32 Oct 2026 07:28:00 GMT', // impossible day
  ]) {
    assert.equal(parseHeaderRetryAfter(bad, NOW), undefined, `expected undefined for ${bad}`);
  }
});

test('parseRetryAfterError extracts numeric, string, HTTP-date header, and HTTP-200 metadata Retry-After', () => {
  assert.equal(parseRetryAfterError({ code: SLACK_ERROR_CODES.RateLimitedError, retryAfter: 30 }, NOW), 30);
  assert.equal(parseRetryAfterError({ code: SLACK_ERROR_CODES.RateLimitedError, retryAfter: 0 }, NOW), 0);
  assert.equal(
    parseRetryAfterError({ code: SLACK_ERROR_CODES.RateLimitedError, retryAfter: Number.MAX_SAFE_INTEGER }, NOW),
    Number.MAX_SAFE_INTEGER,
  );

  // Negative, NaN, Infinity, unsafe integers without a valid raw header -> undefined.
  for (const bad of [-1, Number.NaN, Number.POSITIVE_INFINITY, 1e20, 1.5]) {
    assert.equal(parseRetryAfterError({ code: SLACK_ERROR_CODES.RateLimitedError, retryAfter: bad }, NOW), undefined);
  }

  // String retryAfter on RateLimitedError (decimal or IMF-fixdate).
  assert.equal(parseRetryAfterError({ code: SLACK_ERROR_CODES.RateLimitedError, retryAfter: '12.2' }, NOW), 13);
  assert.equal(
    parseRetryAfterError({ code: SLACK_ERROR_CODES.RateLimitedError, retryAfter: 'Wed, 21 Oct 2026 07:28:00 GMT' }, NOW),
    60,
  );

  // When @slack/web-api parses an HTTP-date Retry-After with parseInt -> NaN, recover from raw header.
  assert.equal(
    parseRetryAfterError({
      code: SLACK_ERROR_CODES.RateLimitedError,
      retryAfter: Number.NaN,
      headers: { 'Retry-After': 'Wed, 21 Oct 2026 07:28:00 GMT' },
    }, NOW),
    60,
  );
  assert.equal(
    parseRetryAfterError({
      code: SLACK_ERROR_CODES.RateLimitedError,
      retryAfter: Number.NaN,
      original: { response: { headers: { 'retry-after': ['42'] } } },
    }, NOW),
    42,
  );
  assert.equal(
    parseRetryAfterError({
      code: SLACK_ERROR_CODES.RateLimitedError,
      retryAfter: Number.NaN,
      headers: new Headers({ 'Retry-After': '15' }),
    }, NOW),
    15,
  );

  // HTTP 200 ratelimited refusal metadata.
  assert.equal(parseRetryAfterError({ data: { error: 'ratelimited', response_metadata: { retryAfter: 8 } } }, NOW), 8);
  assert.equal(parseRetryAfterError({ data: { error: 'ratelimited', response_metadata: { retryAfter: '9' } } }, NOW), 9);
  assert.equal(parseRetryAfterError({ data: { error: 'ratelimited', response_metadata: { retryAfter: -2 } } }, NOW), undefined);
  assert.equal(parseRetryAfterError(null, NOW), undefined);
});

test('computeWaitToAskAgain guards against NaN, negative, and overflowing RateLimitedError values', () => {
  // Valid integer and fractional waits stay `limited`.
  assert.deepEqual(
    computeWaitToAskAgain({ code: SLACK_ERROR_CODES.RateLimitedError, retryAfter: 0 }, 'chat.postMessage'),
    { method: 'chat.postMessage', seconds: 0, why: 'limited' },
  );
  assert.deepEqual(
    computeWaitToAskAgain({ code: SLACK_ERROR_CODES.RateLimitedError, retryAfter: 0.05 }, 'conversations.info'),
    { method: 'conversations.info', seconds: 0.05, why: 'limited' },
  );
  assert.deepEqual(
    computeWaitToAskAgain({ code: SLACK_ERROR_CODES.RateLimitedError, retryAfter: 1.5 }, 'conversations.info'),
    { method: 'conversations.info', seconds: 1.5, why: 'limited' },
  );

  // Malformed RateLimitedError values fall back to `failed` with FAILED_WAIT_SECONDS instead of NaN/negative/Infinity spin loops.
  for (const bad of [Number.NaN, -1, -100, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, 1e308, undefined]) {
    assert.deepEqual(
      computeWaitToAskAgain({ code: SLACK_ERROR_CODES.RateLimitedError, retryAfter: bad }, 'conversations.list'),
      { method: 'conversations.list', seconds: FAILED_WAIT_SECONDS, why: 'failed' },
      `expected safe failed fallback for retryAfter=${String(bad)}`,
    );
  }

  // RateLimitedError with NaN retryAfter but valid IMF-fixdate header recovers as `limited`.
  assert.deepEqual(
    computeWaitToAskAgain(
      {
        code: SLACK_ERROR_CODES.RateLimitedError,
        retryAfter: Number.NaN,
        headers: { 'Retry-After': 'Wed, 21 Oct 2026 07:28:00 GMT' },
      },
      'conversations.list',
      { now: NOW },
    ),
    { method: 'conversations.list', seconds: 60, why: 'limited' },
  );

  // HTTP 200 ratelimited: legacy mode treats as `failed` (30s), policy mode treats as `limited` with Retry-After.
  const bodyLimited = { code: SLACK_ERROR_CODES.PlatformError, data: { error: 'ratelimited', response_metadata: { retryAfter: 8 } } };
  assert.deepEqual(
    computeWaitToAskAgain(bodyLimited, 'conversations.list', { policy: false, slackRefusal: 'ratelimited' }),
    { method: 'conversations.list', seconds: FAILED_WAIT_SECONDS, why: 'failed' },
  );
  assert.deepEqual(
    computeWaitToAskAgain(bodyLimited, 'conversations.list', { policy: true, slackRefusal: 'ratelimited' }),
    { method: 'conversations.list', seconds: 8, why: 'limited' },
  );

  // OutOfCallTime, plain Error (429 without Retry-After), and permanent refusals keep exact semantics.
  assert.deepEqual(
    computeWaitToAskAgain(new Error('deadline'), 'conversations.list', { isOutOfCallTime: true }),
    { method: 'conversations.list', seconds: 0, why: 'failed' },
  );
  assert.equal(computeWaitToAskAgain(new Error('429 without header'), 'conversations.info'), undefined);
  assert.equal(
    computeWaitToAskAgain({ code: SLACK_ERROR_CODES.PlatformError }, 'conversations.info', { slackRefusal: 'channel_not_found' }),
    undefined,
  );
});

test('clampSleepMs prevents negative, NaN, and 32-bit timer overflow values', () => {
  assert.equal(clampSleepMs(0), 0);
  assert.equal(clampSleepMs(-500), 0);
  assert.equal(clampSleepMs(Number.NaN), 0);
  assert.equal(clampSleepMs(Number.NEGATIVE_INFINITY), 0);
  assert.equal(clampSleepMs(2500), 2500);
  assert.equal(clampSleepMs(MAX_TIMER_MS), MAX_TIMER_MS);
  assert.equal(clampSleepMs(MAX_TIMER_MS + 1), MAX_TIMER_MS);
  assert.equal(clampSleepMs(Number.POSITIVE_INFINITY), MAX_TIMER_MS);
  assert.equal(clampSleepMs(Number.MAX_SAFE_INTEGER * 1000), MAX_TIMER_MS);
});

test('socketReconnectDelayMs computes bounded exponential backoff and respects Retry-After floor', () => {
  // Pure exponential progression (jitter = 0)
  assert.equal(socketReconnectDelayMs(1, { jitter: 0 }), 1_000);
  assert.equal(socketReconnectDelayMs(2, { jitter: 0 }), 2_000);
  assert.equal(socketReconnectDelayMs(3, { jitter: 0 }), 4_000);
  assert.equal(socketReconnectDelayMs(4, { jitter: 0 }), 8_000);
  assert.equal(socketReconnectDelayMs(10, { jitter: 0 }), 60_000);
  assert.equal(socketReconnectDelayMs(1000, { jitter: 0 }), 60_000);

  // Retry-After floor overrides shorter exponential delay (e.g. 429 on apps.connections.open).
  assert.equal(socketReconnectDelayMs(1, { retryAfterSeconds: 25, jitter: 0 }), 25_000);
  assert.equal(socketReconnectDelayMs(1, { retryAfterSeconds: 90, jitter: 0 }), 90_000);

  // Jitter adds positive spread without exceeding ceiling or dropping below Retry-After.
  const withJitter = socketReconnectDelayMs(2, { retryAfterSeconds: 10, jitter: 1 });
  assert.ok(withJitter >= 10_000 && withJitter <= 12_500, `unexpected jittered delay: ${withJitter}`);

  // Boundary/malformed inputs stay finite and clamped.
  assert.equal(socketReconnectDelayMs(0, { jitter: 0 }), 1_000);
  assert.equal(socketReconnectDelayMs(-5, { jitter: 0 }), 1_000);
  assert.equal(socketReconnectDelayMs(Number.NaN, { jitter: Number.NaN }), 1_000);
  assert.equal(socketReconnectDelayMs(Number.POSITIVE_INFINITY, { retryAfterSeconds: Number.POSITIVE_INFINITY, jitter: 0 }), 1_000);
  assert.equal(socketReconnectDelayMs(1, { retryAfterSeconds: 1e12, jitter: 0 }), MAX_TIMER_MS);
});
