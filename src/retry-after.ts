/**
 * Rate-limit Retry-After parsing, wait classification, sleep clamping, and
 * Socket Mode reconnect backoff helpers.
 *
 * Pure module (no @slack/web-api or @slack/socket-mode runtime dependency) so
 * both the adapter and standalone tests can import it directly.
 */

import { retryAfterSeconds as parseRetryAfterHeader, SLACK_FAILED } from './content.js';

/** Node.js 32-bit signed setTimeout ceiling (~24.8 days). Values past this
 *  overflow in Node's timers and fire in 1 ms unless clamped. */
export const MAX_TIMER_MS = 2_147_483_647;

/** How long work no call waits on waits before asking Slack again after a
 *  failure that gives no Retry-After. */
export const FAILED_WAIT_SECONDS = 30;

export const SOCKET_RECONNECT_BASE_MS = 1_000;
export const SOCKET_RECONNECT_MAX_MS = 60_000;

/** Matches @slack/web-api ErrorCode values without importing the SDK here. */
export const SLACK_ERROR_CODES = {
  RateLimitedError: 'slack_webapi_rate_limited_error',
  RequestError: 'slack_webapi_request_error',
  HTTPError: 'slack_webapi_http_error',
  PlatformError: 'slack_webapi_platform_error',
} as const;

export interface RetryWait {
  method: string;
  seconds: number;
  why: 'limited' | 'failed';
  /** Independent candidate admission budget, when applicable. */
  attempts?: number;
}

/** Clamp a sleep duration in milliseconds into `[0, MAX_TIMER_MS]` so `NaN`,
 *  negative values, `Infinity`, or >32-bit delays never cause 1 ms timer
 *  overflow spin loops. */
export function clampSleepMs(ms: number): number {
  if (Number.isNaN(ms) || ms <= 0) return 0;
  if (!Number.isFinite(ms) || ms > MAX_TIMER_MS) return MAX_TIMER_MS;
  return ms;
}

function readRetryAfterHeader(headers: unknown): string | undefined {
  if (!headers || typeof headers !== 'object') return undefined;
  if (typeof (headers as { get?: unknown }).get === 'function') {
    const val = (headers as { get(name: string): unknown }).get('retry-after');
    return typeof val === 'string' ? val : undefined;
  }
  for (const [k, v] of Object.entries(headers as Record<string, unknown>)) {
    if (k.toLowerCase() !== 'retry-after') continue;
    if (typeof v === 'string') return v;
    if (Array.isArray(v) && typeof v[0] === 'string') return v[0];
  }
  return undefined;
}

/**
 * Extract the integer Retry-After delay (in seconds, >= 0, safe integer) from
 * a Slack Web API error:
 * - A 429 `RateLimitedError`: numeric `retryAfter` if safe integer >= 0,
 *   string `retryAfter` (decimal seconds or RFC 9110 IMF-fixdate), or a raw
 *   `retry-after` header carried on `headers` / `original.response.headers`
 *   (covers proxies/servers sending HTTP-date headers where `parseInt` yielded
 *   `NaN`).
 * - An HTTP 200 `ratelimited` refusal: `data.response_metadata.retryAfter`
 *   (safe integer >= 0 or string seconds/IMF-fixdate).
 */
export function parseRetryAfterError(err: unknown, now = Date.now()): number | undefined {
  const e = err as {
    code?: unknown;
    retryAfter?: unknown;
    headers?: unknown;
    original?: { response?: { headers?: unknown } };
    data?: { response_metadata?: { retryAfter?: unknown } };
  } | null;
  if (!e || typeof e !== 'object') return undefined;

  if (e.code === SLACK_ERROR_CODES.RateLimitedError) {
    if (typeof e.retryAfter === 'number') {
      if (Number.isSafeInteger(e.retryAfter) && e.retryAfter >= 0) return e.retryAfter;
      // If parseInt on an HTTP-date yielded NaN, fall back to any raw header.
    } else if (typeof e.retryAfter === 'string') {
      const parsed = parseRetryAfterHeader(e.retryAfter, now);
      if (parsed !== undefined) return parsed;
    }
    const rawHeader = readRetryAfterHeader(e.headers) ?? readRetryAfterHeader(e.original?.response?.headers);
    if (rawHeader !== undefined) return parseRetryAfterHeader(rawHeader, now);
    return undefined;
  }

  const metaRetry = e.data?.response_metadata?.retryAfter;
  if (typeof metaRetry === 'number') {
    return Number.isSafeInteger(metaRetry) && metaRetry >= 0 ? metaRetry : undefined;
  }
  if (typeof metaRetry === 'string') {
    return parseRetryAfterHeader(metaRetry, now);
  }
  return undefined;
}

/**
 * Compute the wait before asking Slack again after `err` from `method`.
 *
 * Guards against malformed `RateLimitedError.retryAfter` values (`NaN`,
 * negative, `Infinity`, or ms-overflowing numbers): valid non-negative finite
 * numbers (including fractional waits) and valid HTTP-date/string fallbacks
 * yield `why: 'limited'`; malformed/unusable `RateLimitedError` values fall
 * back to `why: 'failed'` with `FAILED_WAIT_SECONDS` so foreground calls fail
 * fast rather than sleeping bogus durations and background loops back off
 * cleanly instead of spinning.
 */
export function computeWaitToAskAgain(
  err: unknown,
  method: string,
  opts: { policy?: boolean; isOutOfCallTime?: boolean; slackRefusal?: string; now?: number } = {},
): RetryWait | undefined {
  const policy = opts.policy ?? false;
  const refused = opts.slackRefusal;
  if (policy && refused === 'ratelimited') {
    const seconds = parseRetryAfterError(err, opts.now);
    if (seconds !== undefined) return { method, seconds, why: 'limited' };
  }
  const e = err as { code?: unknown; retryAfter?: unknown } | null;
  if (e?.code === SLACK_ERROR_CODES.RateLimitedError) {
    if (
      typeof e.retryAfter === 'number' &&
      Number.isFinite(e.retryAfter) &&
      e.retryAfter >= 0 &&
      Number.isFinite(e.retryAfter * 1000)
    ) {
      return { method, seconds: e.retryAfter, why: 'limited' };
    }
    const parsed = parseRetryAfterError(err, opts.now);
    if (parsed !== undefined) return { method, seconds: parsed, why: 'limited' };
    return { method, seconds: FAILED_WAIT_SECONDS, why: 'failed' };
  }
  if (opts.isOutOfCallTime) return { method, seconds: 0, why: 'failed' };
  if (policy && refused === 'ratelimited') {
    return { method, seconds: parseRetryAfterError(err, opts.now) ?? FAILED_WAIT_SECONDS, why: 'limited' };
  }
  const failedAtSlack = refused !== undefined && SLACK_FAILED.has(refused);
  const unreadable = e?.code === SLACK_ERROR_CODES.PlatformError && refused === undefined;
  if (
    e?.code === SLACK_ERROR_CODES.RequestError ||
    e?.code === SLACK_ERROR_CODES.HTTPError ||
    failedAtSlack ||
    unreadable
  ) {
    return { method, seconds: FAILED_WAIT_SECONDS, why: 'failed' };
  }
  return undefined;
}

/**
 * Bounded exponential backoff for Socket Mode reconnect attempts (in ms).
 * Respects an optional positive `retryAfterSeconds` floor (e.g. from a 429 on
 * `apps.connections.open`), applies bounded positive jitter in `[0, 1]`, and
 * clamps non-finite/negative/excessive values into `[0, MAX_TIMER_MS]`.
 */
export function socketReconnectDelayMs(
  attempt: number,
  opts: { retryAfterSeconds?: number; baseMs?: number; maxMs?: number; jitter?: number } = {},
): number {
  const baseMs = typeof opts.baseMs === 'number' && Number.isFinite(opts.baseMs) && opts.baseMs > 0
    ? opts.baseMs
    : SOCKET_RECONNECT_BASE_MS;
  const maxMs = typeof opts.maxMs === 'number' && Number.isFinite(opts.maxMs) && opts.maxMs >= baseMs
    ? Math.min(opts.maxMs, MAX_TIMER_MS)
    : Math.max(baseMs, SOCKET_RECONNECT_MAX_MS);
  const safeAttempt = Number.isFinite(attempt) && attempt > 0 ? Math.floor(attempt) : 1;
  const exp = Math.min(maxMs, baseMs * Math.pow(2, Math.min(safeAttempt - 1, 30)));

  const retryMs =
    typeof opts.retryAfterSeconds === 'number' && Number.isFinite(opts.retryAfterSeconds) && opts.retryAfterSeconds > 0
      ? clampSleepMs(opts.retryAfterSeconds * 1000)
      : 0;
  const floor = Math.max(exp, retryMs);
  const jitterFraction = typeof opts.jitter === 'number' && Number.isFinite(opts.jitter)
    ? Math.min(1, Math.max(0, opts.jitter))
    : 0;
  const jitterMs = Math.round(Math.min(floor, maxMs) * 0.25 * jitterFraction);
  const ceiling = Math.max(maxMs, retryMs);
  return clampSleepMs(Math.min(floor + jitterMs, ceiling));
}
