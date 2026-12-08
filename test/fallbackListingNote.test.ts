import test from 'node:test';
import assert from 'node:assert/strict';
import { leftOutNote } from '../src/slack-adapter.js';

/** The fallback advice a listing note gives only when fallback pins are configured. */
const FALLBACK_ADVICE = /Some public conversations can be checked separately/;
const FALLBACK_RETRY = /Calling again cannot discover unpinned public channels/;

test('fallback exception requires an explicit configured-fallback flag', () => {
  const legacy = leftOutNote(['public_channel']);
  assert.doesNotMatch(legacy, FALLBACK_ADVICE);
  assert.doesNotMatch(legacy, FALLBACK_RETRY);
  assert.match(legacy, /Calling again won't list them until then\.$/);
  assert.equal(leftOutNote(['public_channel'], false, false), legacy);
  const withFallback = leftOutNote(['public_channel'], false, true);
  assert.match(withFallback, FALLBACK_ADVICE);
  assert.match(withFallback, FALLBACK_RETRY);
});
