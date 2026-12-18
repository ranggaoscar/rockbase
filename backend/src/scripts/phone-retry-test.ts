/** Retry contract test: when the operator may queue a failed phone post again. No DB, no phone. */
import assert from 'assert/strict';
import { retryBlock, retryMaxPerDay, RetryFacts } from '../services/PhoneCampaignService';

const free: RetryFacts = { sharesToday: 0, held: false, inFlight: false, retriesToday: 0 };
const failed = { status: 'NEEDS_ATTENTION', publishBoundaryAt: null, verificationResult: 'SCREEN_EXPECTATION_FAILED' };
const skipped = { status: 'SKIPPED', publishBoundaryAt: null, verificationResult: 'SECURITY_LOGIN_REQUIRED' };

// A post that stopped before Share, with a clean account, may be sent again.
assert.equal(retryBlock(failed, free), null);
assert.equal(retryBlock(skipped, free), null);
assert.equal(retryBlock({ ...failed, status: 'FAILED' }, free), null);
assert.equal(retryBlock({ ...failed, status: 'INTERRUPTED' }, free), null);
console.log('PASS may retry: NEEDS_ATTENTION, SKIPPED, FAILED, INTERRUPTED without a crossed Share');

// Every guard rail has its own refusal, in plain operator words.
assert.match(retryBlock({ ...failed, status: 'COMPLETED' }, free)!, /belum berhenti/);
assert.match(retryBlock({ ...failed, status: 'QUEUED' }, free)!, /belum berhenti/);
assert.match(retryBlock({ ...failed, status: 'AMBIGUOUS', publishBoundaryAt: new Date() }, free)!, /belum berhenti/, 'an ambiguous post is never retried from here');
assert.match(retryBlock({ ...failed, publishBoundaryAt: new Date() }, free)!, /Bagikan pernah ditekan/);
assert.match(retryBlock({ ...failed, verificationResult: 'BATCH_PAUSED' }, free)!, /draf di HP/);
assert.match(retryBlock(failed, { ...free, held: true })!, /draf di HP/);
assert.match(retryBlock(failed, { ...free, sharesToday: 1 })!, /jatah Share hari ini/);
assert.match(retryBlock(failed, { ...free, inFlight: true })!, /masih punya postingan di antrean/);
assert.match(retryBlock(failed, { ...free, retriesToday: 3 })!, /Batas kirim ulang hari ini \(3\)/);
assert.equal(retryBlock(failed, { ...free, retriesToday: 2 }), null, 'under the cap still passes');
assert.match(retryBlock(failed, { ...free, retriesToday: 1 }, 1)!, /\(1\)/);
console.log('PASS blocked: still running, Share crossed, draft kept, Share used today, work in flight, retry cap');

// Order matters: a crossed Share outranks a held draft, and a kept draft is never bypassed by a retry.
assert.match(retryBlock({ ...failed, publishBoundaryAt: new Date() }, { ...free, held: true, inFlight: true })!, /Bagikan pernah ditekan/);
assert.match(retryBlock(failed, { ...free, held: true, inFlight: true, sharesToday: 1 })!, /draf di HP/);
console.log('PASS precedence: crossed Share > kept draft > Share used > in flight > retry cap');

// The cap is configurable and falls back to 3 on nonsense values.
const before = process.env.PHONE_RETRY_MAX_PER_DAY;
process.env.PHONE_RETRY_MAX_PER_DAY = '5';
assert.equal(retryMaxPerDay(), 5);
for (const bad of ['0', '-2', 'abc', '1.5']) {
  process.env.PHONE_RETRY_MAX_PER_DAY = bad;
  assert.equal(retryMaxPerDay(), 3, `${bad} falls back to the default`);
}
if (before === undefined) delete process.env.PHONE_RETRY_MAX_PER_DAY; else process.env.PHONE_RETRY_MAX_PER_DAY = before;
console.log('PASS cap: env override, nonsense falls back to 3');

console.log('PASS phone-retry');
