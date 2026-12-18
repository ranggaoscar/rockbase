/**
 * Paced phone posts: plan, run-time gate and the human session around a post.
 *
 *  1. Pure: planPhoneQueue / decidePacing for the three paces, active hours and daily limits.
 *  2. Scheduler gate on a scratch DB: future slot → WAITING with retryAt, daily limit → SKIPPED,
 pause after the previous account, daily limit even without pacing.
 *  3. Worker: a paced job scrolls the feed before building the post and after a confirmed post;
 *     an unpaced job does not. Scripted adapter, no device.
 *
 * Scratch DB must be migrated first:  npx prisma migrate deploy
 * Run: ROCKBASE_MODE=local DATABASE_URL=file:<scratch>/pacing.db npm run test:android-phone-pacing
 */
import assert from 'assert/strict';
import { createHash } from 'crypto';
import { promises as fsp } from 'fs';
import * as os from 'os';
import * as path from 'path';
import { PrismaClient } from '@prisma/client';
import { accountScanDecision, AndroidScheduler } from '../services/AndroidScheduler';
import { decidePacing, gapForJob, MIN_POST_SPACING_MS, orderPhoneQueue, parseBatchOrder, PHONE_PACES, planPhoneQueue, wibDayStart } from '../services/PhonePostPacing';
import { InstagramAndroidWorker } from '../services/instagram/InstagramAndroidWorker';
import { InstagramPublishExpectation, InstagramSecurityState, InstagramUiAdapter } from '../services/instagram/InstagramUiAdapter';

const MIN = 60_000;
/** 2026-12-15 at hh:mm WIB as a UTC Date. */
const wib = (hh: number, mm = 0, day = 15) => new Date(Date.UTC(2026, 11, day, hh - 7, mm));
const seq = (values: number[]) => { let i = 0; return () => values[i++ % values.length]; };

function pureTests() {
  // cepat: 10 posts from 09:00 WIB → every step is the 4 min session estimate + a 20–60 s pause.
  const plan = planPhoneQueue(10, { pace: 'cepat', start: wib(9), random: seq([0, 0.5, 1, 0.25, 0.75]) });
  assert.equal(plan.length, 10);
  for (let i = 1; i < plan.length; i++) {
    const step = plan[i].getTime() - plan[i - 1].getTime();
    assert.ok(step >= 4 * MIN + 20_000 && step <= 5 * MIN, `cepat step ${step / MIN} min`);
  }
  const span = (plan[9].getTime() - plan[0].getTime()) / MIN;
  assert.ok(span >= 38 && span <= 46, `10 accounts span ${span} min (≈ 45 min)`);
  const normal = planPhoneQueue(18, { pace: 'normal', start: wib(9), random: () => 0.5 });
  assert.ok((normal[17].getTime() - normal[0].getTime()) / MIN <= 3.5 * 60, '18 accounts on normal fit in ~3 hours');

  // Never before 08:00, never after 22:00: an evening batch rolls into the next morning.
  assert.ok(planPhoneQueue(1, { pace: 'cepat', start: wib(5) })[0] >= wib(8), 'a 05:00 request starts at 08:00 WIB');
  const late = planPhoneQueue(6, { pace: 'cepat', start: wib(21, 40), random: () => 0.5 });
  for (const at of late) {
    const hour = (at.getUTCHours() + 7) % 24;
    assert.ok(hour >= 8 && hour < 22, `planned ${at.toISOString()} inside 08–22 WIB`);
  }
  assert.ok(late[late.length - 1] >= wib(8, 0, 16), 'the rest of a late batch moves to tomorrow morning');
  console.log('PASS plan: cepat ≈ 4.5–5 min per account, 10 accounts ≈ 45 min, active hours respected, evening spill to next morning');

  // Queue order per phone: 'slot' groups accounts by app slot (IG main → IG Dual → TikTok), random inside.
  assert.equal(parseBatchOrder('slot'), 'slot'); assert.equal(parseBatchOrder('random'), 'random'); assert.equal(parseBatchOrder('anything'), null);
  const mixed = [
    { id: 'tt1', platform: 'TikTok', androidUserId: 0 }, { id: 'ig1', platform: 'Instagram', androidUserId: 0 },
    { id: 'dual1', platform: 'Instagram', androidUserId: 999 }, { id: 'ig2', platform: 'Instagram', androidUserId: 0 },
    { id: 'tt2', platform: 'TikTok', androidUserId: 0 }, { id: 'dual2', platform: 'Instagram', androidUserId: 999 },
  ];
  const before = mixed.map(x => x.id).join(',');
  const grouped = orderPhoneQueue(mixed, 'slot', seq([0.1, 0.9, 0.3])).map(x => x.id);
  assert.equal(mixed.map(x => x.id).join(','), before, 'the input list is not mutated');
  assert.deepEqual([...grouped.slice(0, 2)].sort(), ['ig1', 'ig2'], 'Instagram main app first');
  assert.deepEqual([...grouped.slice(2, 4)].sort(), ['dual1', 'dual2'], 'then the Instagram Dual app');
  assert.deepEqual([...grouped.slice(4)].sort(), ['tt1', 'tt2'], 'then TikTok');
  assert.deepEqual([...orderPhoneQueue(mixed, 'random', seq([0.5, 0.25])).map(x => x.id)].sort(), ['dual1', 'dual2', 'ig1', 'ig2', 'tt1', 'tt2'], 'random keeps every account');
  console.log('PASS slot order: grouped IG main → IG Dual → TikTok, shuffled only inside each group');

  const pace = PHONE_PACES.cepat;
  const base = { jobId: 'job-a', pace, notBefore: null, lastSessionEndAt: null, lastPublishAt: null, accountPostsToday: 0 };
  assert.deepEqual(decidePacing({ ...base, now: wib(10) }), { action: 'run' });
  assert.equal(decidePacing({ ...base, now: wib(23) }).action, 'wait', 'outside active hours waits');
  const night = decidePacing({ ...base, now: wib(23) });
  assert.ok(night.action === 'wait' && night.until.getTime() === wib(8, 0, 16).getTime(), 'until 08:00 WIB next day');
  const slot = decidePacing({ ...base, now: wib(10), notBefore: wib(10, 20) });
  assert.ok(slot.action === 'wait' && slot.until.getTime() === wib(10, 20).getTime() && /10:20 WIB/.test(slot.reason));
  assert.equal(decidePacing({ ...base, now: wib(10), accountPostsToday: 1 }).action, 'skip', 'one attempt per day');
  const gap = gapForJob('job-a', pace);
  assert.equal(gap, gapForJob('job-a', pace), 'a waiting job keeps its pause (no re-roll)');
  assert.ok(gap >= pace.gapMs[0] && gap <= pace.gapMs[1]);
  const afterSession = decidePacing({ ...base, now: wib(10), lastSessionEndAt: new Date(wib(10).getTime() - 10_000) });
  assert.ok(afterSession.action === 'wait' && afterSession.until.getTime() === wib(10).getTime() - 10_000 + gap, 'pause after the previous account on this phone');
  const spacing = decidePacing({ ...base, now: wib(10), lastSessionEndAt: new Date(wib(10).getTime() - 10 * MIN), lastPublishAt: new Date(wib(10).getTime() - MIN) });
  assert.ok(spacing.action === 'wait' && spacing.until.getTime() === wib(10).getTime() - MIN + MIN_POST_SPACING_MS, 'hard floor between two posts from one phone');
  assert.equal(wibDayStart(wib(0, 30)).getTime(), wib(0, 0).getTime(), 'WIB day boundary is 00:00 WIB');
  console.log('PASS gate: active hours, scheduled slot, 1/day limit, stable per-job pause, 4-minute floor between posts');

  // Account scan before a phone's first post of the window (accounts added/removed by hand).
  const t = wib(8).getTime();
  const H = 3_600_000;
  const decide = (lastScanAt: Date | null, scan: { state: string; startedAt: string } | null, maxAgeHours = 6) => accountScanDecision({ lastScanAt, scan, now: t, maxAgeHours });
  assert.equal(decide(null, null), 'start', 'never scanned: scan first');
  assert.equal(decide(new Date(t - 7 * H), null), 'start', 'yesterday\'s scan is stale');
  assert.equal(decide(new Date(t - 1 * H), null), 'fresh');
  assert.equal(decide(null, { state: 'running', startedAt: new Date(t - 30_000).toISOString() }), 'scanning');
  assert.equal(decide(null, { state: 'failed', startedAt: new Date(t - 10 * MIN).toISOString() }), 'attempted', 'a failed scan does not loop or block posting');
  assert.equal(decide(null, { state: 'failed', startedAt: new Date(t - 7 * H).toISOString() }), 'start', 'next window tries again');
  assert.equal(decide(null, null, 0), 'fresh', '0 hours turns the scan off');
  console.log('PASS account scan gate: stale/never → scan, running → wait, one attempt per window, can be turned off');
}

// ── DB-backed: scheduler gate + worker session ──
const prisma = new PrismaClient();
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64');
let deviceId = '';
let mediaPath = '';
let mediaSha = '';

async function reset() {
  await prisma.activityLog.deleteMany({});
  await prisma.androidJob.deleteMany({});
  await prisma.socialAccount.deleteMany({});
  await prisma.androidDevice.deleteMany({});
  await prisma.workspace.upsert({ where: { id: 'workspace-default' }, update: {}, create: { id: 'workspace-default', name: 'Default' } });
  deviceId = (await prisma.androidDevice.create({ data: { name: 'HP-Pacing', avdName: 'phone-pacing', status: 'READY' } })).id;
}
const account = (username: string) => prisma.socialAccount.create({ data: {
  workspaceId: 'workspace-default', platform: 'Instagram', username, executionEngine: 'android', homeDeviceId: deviceId,
  androidHealth: 'HEALTHY', androidVerifiedUsername: username, androidLastVerifiedAt: new Date() } });
const job = (accountId: string, key: string, extra: Record<string, unknown> = {}) => prisma.androidJob.create({ data: {
  accountId, deviceId, type: 'ANDROID_IMAGE_POST', status: 'QUEUED', caption: 'Pacing test caption', mediaPath, mediaSha256: mediaSha,
  idempotencyKey: `android-image:pacing:${key}`, approvedAt: new Date(), ...extra } });

async function schedulerTests() {
  await reset();
  const calls: string[] = [];
  const devices = { start: async () => { calls.push('start'); throw new Error('no device work expected'); },
    stop: async () => { calls.push('stop'); throw new Error('no device work expected'); }, refresh: async () => { calls.push('refresh'); throw new Error('no device work expected'); } };
  const runtime = { resolveSerial: async () => { calls.push('resolveSerial'); return null; }, health: async () => false,
    screenshot: async () => PNG, connected: async () => [] };
  const scheduler = new AndroidScheduler(prisma, devices as any, runtime as any, undefined, () => ({ run: async () => { calls.push('instagram'); return { status: 'COMPLETED' as const }; } }), undefined, null);

  const now = new Date();
  const inWindow = (() => { const h = (now.getUTCHours() + 7) % 24; return h >= 8 && h < 22; })();
  const a = await account('pace_a');
  const future = await job(a.id, 'future', { pace: 'cepat', notBefore: new Date(now.getTime() + 30 * MIN) });
  const waiting = await scheduler.run(future.id);
  assert.equal(waiting.status, 'WAITING');
  assert.ok(waiting.retryAt && waiting.retryAt.getTime() > now.getTime(), 'retryAt tells the queue when to look again');
  assert.equal((await prisma.androidJob.findUnique({ where: { id: future.id } }))!.status, 'QUEUED', 'a waiting job stays queued');

  const b = await account('pace_b');
  await job(b.id, 'uncertain', { status: 'AMBIGUOUS', publishBoundaryAt: new Date(Math.max(wibDayStart(now).getTime() + 1000, now.getTime() - 1000)), startedAt: new Date(now.getTime() - 2 * MIN), finishedAt: new Date(now.getTime() - 2 * MIN) });
  const secondToday = await job(b.id, 'secondToday', { pace: 'cepat' });
  const limited = await scheduler.run(secondToday.id);
  assert.equal(limited.status, 'SKIPPED');
  assert.match(limited.reason || '', /Daily limit reached/);
  assert.equal((await prisma.androidJob.findUnique({ where: { id: secondToday.id } }))!.status, 'SKIPPED');

  const unpacedRepeat = await job(b.id, 'unpaced-repeat');
  assert.equal((await scheduler.run(unpacedRepeat.id)).status, 'SKIPPED');
  if (inWindow) {
    const c = await account('pace_c');
    const next = await job(c.id, 'next', { pace: 'cepat' });
    const paused = await scheduler.run(next.id);
    assert.equal(paused.status, 'WAITING', 'the previous account on this phone just finished: pause first');
    assert.match(paused.reason || '', /Pause between accounts|Minimum spacing/);
  } else {
    const c = await account('pace_c');
    const next = await job(c.id, 'next', { pace: 'cepat' });
    const night = await scheduler.run(next.id);
    assert.equal(night.status, 'WAITING');
    assert.match(night.reason || '', /Outside active hours/);
  }
  assert.ok(!calls.length, `paced gates never touch the device (${calls.join(',')})`);

  // Unpaced jobs (operator drafts, older callers) keep their old behaviour: no delay for the first attempt.
  const d = await account('pace_d');
  const unpaced = await job(d.id, 'unpaced');
  await scheduler.run(unpaced.id).catch(() => undefined);
  assert.ok(calls.includes('resolveSerial'), 'an unpaced job goes straight to the device path');
  console.log(`PASS scheduler: future slot waits with retryAt, second attempt today skipped, pause after previous account (${inWindow ? 'in' : 'outside'} active hours), unpaced jobs still respect the cap`);

  // Physical phone, stale inventory: scan once (scan's own lease), wait, then a removed profile is skipped.
  await prisma.androidAppAccount.deleteMany({});
  await prisma.androidDevice.update({ where: { id: deviceId }, data: { kind: 'PHYSICAL', lastAccountScanAt: null, status: 'READY', lastError: null, leaseOwner: null, leaseJobId: null, leaseExpiresAt: null } });
  const scanCalls: string[] = [];
  let scanState: { state: 'running' | 'done' | 'failed'; startedAt: string } | null = null;
  scheduler.accountScans = {
    status: () => scanState,
    start: async (id: string, by: string) => { scanCalls.push(`${id}:${by}`); scanState = { state: 'running', startedAt: new Date().toISOString() }; },
  };
  const e = await account('pace_e');
  const scanFirst = await job(e.id, 'scan-first');
  const before = calls.length;
  const first = await scheduler.run(scanFirst.id);
  assert.equal(first.status, 'WAITING');
  assert.match(first.reason || '', /Checking which accounts/);
  assert.equal(scanCalls.length, 1);
  assert.equal((await scheduler.run(scanFirst.id)).status, 'WAITING', 'still scanning: wait, no second scan');
  assert.equal(scanCalls.length, 1);
  assert.equal(calls.length, before, 'no device work while the scan runs');
  await prisma.androidDevice.update({ where: { id: deviceId }, data: { lastAccountScanAt: new Date() } });
  scanState = { state: 'done', startedAt: scanState!.startedAt };
  await prisma.androidAppAccount.create({ data: { deviceId, platform: 'Instagram', androidUserId: 0, username: 'pace_e', missingSince: new Date() } });
  const gone = await scheduler.run(scanFirst.id);
  assert.equal(gone.status, 'SKIPPED');
  assert.equal((await prisma.androidJob.findUnique({ where: { id: scanFirst.id } }))!.verificationResult, 'ACCOUNT_MISSING', 'removed by hand: skipped, never posted');
  // A scan that could not start (phone busy) does not block: the normal path (lease wait) takes over.
  await prisma.androidDevice.update({ where: { id: deviceId }, data: { lastAccountScanAt: null, status: 'READY', lastError: null } });
  scanState = null;
  scheduler.accountScans = { status: () => null, start: async () => { throw new Error('Phone is busy with another job or the operator'); } };
  const f = await account('pace_f');
  const busy = await job(f.id, 'scan-busy');
  await scheduler.run(busy.id).catch(() => undefined);
  assert.ok(calls.length > before, 'scan refused: the job continues on its normal path');
  scheduler.accountScans = null;
  console.log('PASS pre-post account scan: one scan per stale phone, wait while running, removed profile skipped, busy phone not blocked');
}

class SessionAdapter implements InstagramUiAdapter {
  steps: string[] = [];
  durations: number[] = [];
  async ensureInstagramForeground() { this.steps.push('ensure'); }
  async detectSecurityState(): Promise<InstagramSecurityState> { return 'OK'; }
  async readActiveUsername() { this.steps.push('username'); return 'session_user'; }
  async browseFeed(options: { durationMs: number }) { this.steps.push('browse'); this.durations.push(options.durationMs); return { swipes: 7, ms: options.durationMs }; }
  async readPostCount() { this.steps.push('count'); return 12; }
  async openCreatePost() { this.steps.push('open'); }
  async selectStagedImage() { this.steps.push('select'); return { selectedTile: 'Dipilih Gambar mini foto dibuat pada 15 Desember 2026 9:13', selectedImageCount: 1 }; }
  async enterCaption() { this.steps.push('caption'); }
  async reachPublishBoundary() { this.steps.push('boundary'); }
  async verifyPreparedState() { this.steps.push('prepared'); return { ok: true, detail: 'ok', shareSelector: 'share', captionText: null, captionReadable: false, selectedImageCount: 1 }; }
  async pressShare() { this.steps.push('share'); }
  expectation: InstagramPublishExpectation | undefined;
  async verifyPublished(_at: Date, expected?: InstagramPublishExpectation) { this.steps.push('verify'); this.expectation = expected; return { published: true, detail: 'post count 12 → 13; caption matches' }; }
  async captureEvidence(tag: string) { return path.join(os.tmpdir(), `${tag}.png`); }
}

async function workerTests() {
  await reset();
  const media = { stage: async (_s: string, jobId: string) => ({ remote: `/sdcard/Pictures/RockBase/${jobId}.png`, bytes: 70, sha256: 'x' }), cleanup: async () => undefined };
  process.env.ANDROID_PUBLISH_APPROVED = 'true';
  try {
    const a = await account('session_user');
    const paced = await job(a.id, 'paced', { pace: 'cepat' });
    const adapter = new SessionAdapter();
    const outcome = await new InstagramAndroidWorker(prisma, adapter, 'emulator-5554', media as any, () => 0.5).run(paced.id);
    assert.equal(outcome.status, 'COMPLETED', outcome.reason);
    assert.deepEqual(adapter.steps, ['ensure', 'username', 'browse', 'count', 'open', 'select', 'caption', 'boundary', 'share', 'verify', 'browse'],
      'scroll → read counter → build → Share once → verify → stay on the feed');
    const [warm, linger] = adapter.durations;
    assert.ok(warm >= PHONE_PACES.cepat.warmupMs[0] && warm <= PHONE_PACES.cepat.warmupMs[1], `warm-up ${warm} ms`);
    assert.ok(linger >= PHONE_PACES.cepat.lingerMs[0] && linger <= PHONE_PACES.cepat.lingerMs[1], `linger ${linger} ms`);
    assert.deepEqual(adapter.expectation, { postCountBefore: 12, caption: 'Pacing test caption', username: 'session_user' });
    await new Promise((resolve) => setTimeout(resolve, 500)); // activity logging is fire-and-forget
    const logs = await prisma.activityLog.findMany({ where: { entityId: paced.id }, select: { action: true, status: true } });
    assert.ok(logs.some((l) => l.action === 'warmup') && logs.some((l) => l.action === 'linger'), 'warm-up and linger are logged');

    await reset();
    const plain = await job((await account('session_user')).id, 'plain');
    const quiet = new SessionAdapter();
    const second = await new InstagramAndroidWorker(prisma, quiet, 'emulator-5554', media as any).run(plain.id);
    assert.equal(second.status, 'COMPLETED', second.reason);
    assert.ok(!quiet.steps.includes('browse'), 'unpaced job: no feed session');
  } finally { delete process.env.ANDROID_PUBLISH_APPROVED; }
  console.log('PASS worker: paced job = feed scroll, build, one Share, verify, feed scroll; unpaced job = build only');
}

async function main() {
  pureTests();
  if (process.env.ROCKBASE_MODE !== 'local' || !/scratch|pacing/.test(process.env.DATABASE_URL || '')) {
    console.log('SKIP DB-backed sections: set ROCKBASE_MODE=local and a scratch DATABASE_URL');
    return;
  }
  const dir = path.join(process.env.TMPDIR || os.tmpdir(), 'rb-pacing-media');
  await fsp.mkdir(dir, { recursive: true });
  mediaPath = path.join(dir, 'pacing.png');
  await fsp.writeFile(mediaPath, PNG);
  mediaSha = createHash('sha256').update(PNG).digest('hex');
  await schedulerTests();
  await workerTests();
  console.log('\nPhone pacing suite: all passed');
}

main().catch((error) => { console.error(error); process.exitCode = 1; }).finally(() => prisma.$disconnect());
