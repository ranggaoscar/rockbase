/**
 * "Posted today?" per account for the Phones & Accounts board. Pure, no DB.
 *   npx ts-node --transpile-only src/scripts/phone-today-status-test.ts
 */
import assert from 'assert';
import { todayStatus, TodayJob } from '../services/PhoneTodayStatus';

// 16 Dec 2026 15:00 WIB = 08:00 UTC. The WIB day started at 15 Dec 17:00 UTC.
const now = new Date('2026-12-16T08:00:00Z');
const today = (hhmmWib: string) => new Date(`2026-12-16T${hhmmWib}:00+07:00`);
const yesterday = new Date('2026-12-15T21:00:00+07:00');
const job = (over: Partial<TodayJob>): TodayJob => ({ status: 'QUEUED', verificationResult: null, result: null, notBefore: null,
  createdAt: today('07:00'), startedAt: null, finishedAt: null, publishBoundaryAt: null, ...over });

assert.deepStrictEqual(todayStatus([], 'HEALTHY', now), { state: 'idle', at: null, detail: null });

const posted = job({ status: 'COMPLETED', verificationResult: 'SUCCESS', publishBoundaryAt: today('09:12'), finishedAt: today('09:13'), startedAt: today('09:08') });
assert.deepStrictEqual(todayStatus([posted], 'HEALTHY', now), { state: 'posted', at: today('09:13').toISOString(), detail: 'SUCCESS' });
// Posted wins over everything, including a later login problem or another queued job.
assert.strictEqual(todayStatus([posted, job({ notBefore: today('16:00') })], 'LOGIN_REQUIRED', now).state, 'posted');
// Yesterday's publication is not today's.
const old = job({ status: 'COMPLETED', verificationResult: 'SUCCESS', publishBoundaryAt: yesterday, finishedAt: yesterday, createdAt: yesterday });
assert.strictEqual(todayStatus([old], 'HEALTHY', now).state, 'idle');
// Re-check confirmed today a post crossed yesterday: still yesterday's post.
assert.strictEqual(todayStatus([{ ...old, verificationResult: 'RECONCILED', finishedAt: today('08:30') }], 'HEALTHY', now).state, 'idle');
// A manual post RockBase confirmed read-only counts (no Share boundary of its own).
const manualDone = job({ status: 'COMPLETED', verificationResult: 'MANUAL_CONFIRMED', startedAt: today('10:00'), finishedAt: today('12:20') });
assert.strictEqual(todayStatus([manualDone], 'HEALTHY', now).state, 'posted');
// Publish OFF rehearsal is not a post.
assert.deepStrictEqual(todayStatus([job({ status: 'READY_FOR_REAL_POST', startedAt: today('09:00') })], 'HEALTHY', now),
  { state: 'scheduled', at: null, detail: 'PUBLISH_OFF' });
console.log('PASS posted: verified today only; yesterday, late re-check of yesterday and rehearsal are not today');

assert.strictEqual(todayStatus([job({ status: 'RUNNING', startedAt: today('14:58') })], 'HEALTHY', now).state, 'posting');
assert.strictEqual(todayStatus([job({ status: 'AMBIGUOUS', publishBoundaryAt: today('14:00') })], 'HEALTHY', now).state, 'checking');
const kept = job({ status: 'NEEDS_ATTENTION', verificationResult: 'REEL_MANUAL_REVIEW', result: { draftDiscarded: false }, finishedAt: today('11:00') });
assert.strictEqual(todayStatus([kept], 'HEALTHY', now).state, 'manual');
const discarded = { ...kept, result: { draftDiscarded: true } };
assert.deepStrictEqual(todayStatus([discarded], 'HEALTHY', now), { state: 'failed', at: today('11:00').toISOString(), detail: 'REEL_MANUAL_REVIEW' });
console.log('PASS in flight: posting, checking (never re-shared), kept draft = manual, discarded draft = failed');

const queued = job({ notBefore: today('16:40') });
assert.deepStrictEqual(todayStatus([queued], 'HEALTHY', now), { state: 'scheduled', at: today('16:40').toISOString(), detail: null });
assert.strictEqual(todayStatus([job({ status: 'PAUSED', notBefore: today('16:40') })], 'HEALTHY', now).detail, 'PAUSED');
// Earliest of several queued jobs is shown.
assert.strictEqual(todayStatus([job({ notBefore: today('18:00') }), queued], 'HEALTHY', now).at, today('16:40').toISOString());
assert.strictEqual(todayStatus([queued], 'LOGIN_REQUIRED', now).state, 'login', 'queued post will be skipped: say so');
assert.strictEqual(todayStatus([], 'LOGIN_REQUIRED', now).state, 'login');
const skipped = job({ status: 'SKIPPED', verificationResult: 'ACCOUNT_MISSING', finishedAt: today('09:00') });
assert.deepStrictEqual(todayStatus([skipped], 'HEALTHY', now), { state: 'failed', at: today('09:00').toISOString(), detail: 'ACCOUNT_MISSING' });
assert.strictEqual(todayStatus([skipped, queued], 'HEALTHY', now).state, 'scheduled', 'a retry queued after a skip is what matters now');
console.log('PASS waiting: scheduled with time (earliest), paused, login hides scheduled, skipped/failed with reason');
console.log('PASS phone-today-status');
