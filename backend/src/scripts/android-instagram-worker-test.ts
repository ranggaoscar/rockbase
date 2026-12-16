/**
 * Phase 3B/3C — Instagram Android worker tests for the PUBLISH-APPROVED path.
 *
 * This suite deliberately enables the publish gate (ANDROID_PUBLISH_APPROVED=true) so the Share
 * boundary, post-Share verification and the fail-closed paths stay covered. The preparation-only
 * path (Share never pressed) is covered by android-instagram-preparation-test.ts.
 *
 * Exercises the publish state machine, fail-closed boundaries and idempotency semantics with a
 * scripted fake UI adapter — no real device and no real Instagram are touched. The scratch DB must
 * be migrated first:  npx prisma migrate deploy
 * Run:                DATABASE_URL=file:<scratch>/rockbase-instagram-worker.db npm run test:android-instagram
 */
import assert from 'assert/strict';
import { createHash } from 'crypto';
import { promises as fsp } from 'fs';
import * as os from 'os';
import * as path from 'path';
import { PrismaClient } from '@prisma/client';
import { AndroidScheduler, InstagramRunnerFactory } from '../services/AndroidScheduler';
import { InstagramAndroidWorker, InstagramJobOutcome } from '../services/instagram/InstagramAndroidWorker';
import {
  InstagramAboutReelError, InstagramPublishVerification, InstagramReelReviewError, InstagramScreenExpectationError, InstagramSecurityError,
  InstagramSecurityState, InstagramUiAdapter,
} from '../services/instagram/InstagramUiAdapter';

type Step = 'ensure' | 'open' | 'select' | 'caption' | 'boundary' | 'prepare' | 'share' | 'verify';

/** Scripted adapter: every Instagram interaction is programmable and recorded. */
class FakeAdapter implements InstagramUiAdapter {
  security: InstagramSecurityState[] = [];
  username: string | null = null;
  verification: InstagramPublishVerification = { published: true, detail: 'post visible on profile' };
  errors: Partial<Record<Step, Error>> = {};
  beforeOpen: (() => Promise<void>) | null = null;
  sharePresses = 0;
  prepareChecks = 0;
  preparedCaption = 'Phase 3B disposable test caption';
  evidenceCount = 0;
  steps: string[] = [];

  async ensureInstagramForeground() { this.steps.push('ensure'); if (this.errors.ensure) throw this.errors.ensure; }
  async detectSecurityState() { const state = this.security.shift() ?? 'OK'; this.steps.push(`security:${state}`); return state; }
  async readActiveUsername() { this.steps.push('username'); return this.username; }
  async openCreatePost() { this.steps.push('open'); if (this.beforeOpen) await this.beforeOpen(); if (this.errors.open) throw this.errors.open; }
  async selectStagedImage(_remote: string) {
    this.steps.push('select');
    if (this.errors.select) throw this.errors.select;
    return { selectedTile: 'Unselected Photo thumbnail created on September 28, 2026 3:45 PM', selectedImageCount: 1 };
  }
  async enterCaption(_caption: string) { this.steps.push('caption'); if (this.errors.caption) throw this.errors.caption; }
  async reachPublishBoundary() { this.steps.push('boundary'); if (this.errors.boundary) throw this.errors.boundary; }
  async verifyPreparedState(_expected: { caption: string }) {
    this.steps.push('verify-prepared');
    this.prepareChecks++;
    if (this.errors.prepare) throw this.errors.prepare;
    return {
      ok: true, detail: 'prepared',
      shareSelector: 'com.instagram.android:id/share_footer_button (content-desc "Share", class android.widget.Button)',
      captionText: this.preparedCaption, selectedImageCount: 1,
    };
  }
  async pressShare() { this.steps.push('share'); this.sharePresses++; if (this.errors.share) throw this.errors.share; }
  async verifyPublished(_at: Date) { this.steps.push('verify'); if (this.errors.verify) throw this.errors.verify; return this.verification; }
  async captureEvidence(tag: string) { this.evidenceCount++; return path.join(TMP, `evidence-${tag.replace(/[^a-z0-9-]+/gi, '-')}.png`); }
}

function fakeMedia() {
  const staged: string[] = [];
  const cleaned: string[] = [];
  return {
    stage: async (_serial: string, jobId: string, _mediaPath: string) => {
      staged.push(jobId);
      return { remote: `/sdcard/Pictures/RockBase/${jobId}.png`, bytes: 70, sha256: 'fake' };
    },
    cleanup: async (_serial: string, _jobId: string, remote: string) => { cleaned.push(remote); },
    staged, cleaned,
  };
}

const TMP = process.env.TMPDIR || os.tmpdir();
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64');
const prisma = new PrismaClient();
const workerFor = (adapter: FakeAdapter, media = fakeMedia()) =>
  new InstagramAndroidWorker(prisma, adapter, 'emulator-5554', media as any);

let mediaPath = '';
let mediaSha = '';
let deviceId = '';

async function reset() {
  await prisma.activityLog.deleteMany({});
  await prisma.androidJob.deleteMany({});
  await prisma.socialAccount.deleteMany({});
  await prisma.androidDevice.deleteMany({});
  await prisma.workspace.upsert({ where: { id: 'workspace-default' }, update: {}, create: { id: 'workspace-default', name: 'Default' } });
  const device = await prisma.androidDevice.create({ data: { name: 'Worker-Test-Device', avdName: 'Medium_Phone_API_36.1', status: 'READY' } });
  deviceId = device.id;
}

async function makeAccount(username: string, health = 'HEALTHY') {
  return prisma.socialAccount.create({ data: {
    workspaceId: 'workspace-default', platform: 'Instagram', username, executionEngine: 'android',
    homeDeviceId: deviceId, androidHealth: health, androidVerifiedUsername: username, androidLastVerifiedAt: new Date(),
  } });
}

async function makeDraft(accountId: string, key: string, extra: Record<string, unknown> = {}) {
  return prisma.androidJob.create({ data: {
    accountId, deviceId, type: 'ANDROID_IMAGE_POST', status: 'QUEUED', caption: 'Phase 3B disposable test caption',
    mediaPath, mediaSha256: mediaSha, idempotencyKey: `android-image:${key}`, approvedAt: new Date(), ...extra,
  } });
}

const jobRow = (id: string) => prisma.androidJob.findUniqueOrThrow({ where: { id } });
const accountRow = (id: string) => prisma.socialAccount.findUniqueOrThrow({ where: { id } });

async function main() {
  if (process.env.ROCKBASE_MODE !== 'local' || !process.env.DATABASE_URL?.includes('scratch')) {
    throw new Error('Scratch DB + Local Mode required');
  }
  await prisma.androidJob.count(); // fail fast when the DB is not migrated

  // This suite covers the explicitly approved publish path: without this gate the worker stops at
  // READY_FOR_REAL_POST and never presses Share (see android-instagram-preparation-test.ts).
  process.env.ANDROID_PUBLISH_APPROVED = 'true';

  mediaPath = path.join(TMP, 'rockbase-instagram-worker-media.png');
  await fsp.writeFile(mediaPath, PNG);
  mediaSha = createHash('sha256').update(PNG).digest('hex');

  // Even when publishing is enabled, no adapter may cross the photo boundary for a Reel.
  await reset();
  const reelAccount = await makeAccount('reel.test');
  const reelPath = path.join(TMP, 'rockbase-instagram-worker-media.mp4');
  await fsp.writeFile(reelPath, PNG); // fake stager; container validation belongs to the batch suite
  try {
    for (const audio of [false, true]) {
      const item = await makeDraft(reelAccount.id, `reel-${audio}`, { mediaPath: reelPath });
      const fake = new FakeAdapter(); fake.username = 'reel.test';
      if (audio) fake.errors.boundary = new InstagramReelReviewError();
      const stager = fakeMedia();
      stager.stage = async () => ({ remote: `/sdcard/Pictures/RockBase/${item.id}.mp4`, bytes: PNG.length, sha256: mediaSha });
      const blocked = await workerFor(fake, stager).run(item.id);
      assert.equal(blocked.status, 'NEEDS_ATTENTION');
      const saved = await jobRow(item.id);
      assert.equal(saved.verificationResult, audio ? 'REEL_AUDIO_REVIEW' : 'REEL_MANUAL_REVIEW');
      assert.equal(saved.publishBoundaryAt, null); assert.equal(fake.sharePresses, 0);
      assert.equal((await accountRow(reelAccount.id)).androidHealth, 'HEALTHY');
      assert.equal(stager.cleaned.length, 1);
    }
    process.env.ANDROID_REEL_PUBLISH_MODE = 'disable_meta_ai';
    for (const scenario of ['ok', 'uncertain', 'save-error', 'withdrawn', 'stale-identity', 'lost', 'revoked', 'preview', 'missing-count', 'changed-slot', 'pause', 'legacy', 'no-lease']) {
      const name = 'reel.' + scenario.replace(/-/g, '');
      const acct = await makeAccount(name);
      if (scenario === 'stale-identity') await prisma.socialAccount.update({ where: { id: acct.id }, data: { androidVerifiedUsername: 'previous.user' } });
      const item = await makeDraft(acct.id, `reel-opt-${scenario}`, { mediaPath: reelPath,
        result: scenario === 'legacy' ? undefined : { reelPublish: 'disable_meta_ai', reelUsername: name, reelSlot: scenario === 'changed-slot' ? 999 : 0 } });
      await prisma.androidDevice.update({ where: { id: deviceId }, data: { kind: 'PHYSICAL', status: 'BUSY', leaseJobId: item.id,
        leaseOwner: scenario === 'no-lease' ? null : 'test-worker', leaseExpiresAt: new Date(Date.now() + 60000) } });
      let reelTaps = 0;
      const fake = Object.assign(new FakeAdapter(), {
        username: scenario === 'stale-identity' ? 'previous.user' : name, readPostCount: async () => scenario === 'missing-count' ? null : 12,
        reachPublishBoundary: async (mode?: string) => {
          if (scenario === 'pause') await prisma.androidJob.update({ where: { id: item.id }, data: { status: 'NEEDS_ATTENTION', verificationResult: 'BATCH_PAUSED' } });
          if (scenario === 'withdrawn') await prisma.androidJob.update({ where: { id: item.id }, data: { result: {} } });
          if (scenario === 'lost') await prisma.androidDevice.update({ where: { id: deviceId }, data: { leaseOwner: null } });
          return mode ? 'audio' as const : undefined;
        },
        pressReelShare: async (mode: string) => {
          assert.equal(mode, 'disable_meta_ai');
          const atTap = await jobRow(item.id);
          assert.equal(atTap.status, 'PUBLISHING'); assert.ok(atTap.publishBoundaryAt);
          reelTaps++;
          if (scenario === 'uncertain') throw new Error('USB lost');
        },
      });
      if (scenario === 'revoked') delete process.env.ANDROID_REEL_PUBLISH_MODE;
      const stager = fakeMedia();
      stager.stage = async () => ({ remote: `/sdcard/Pictures/RockBase/${item.id}.mp4`, bytes: PNG.length, sha256: mediaSha });
      const worker = workerFor(fake, stager);
      if (scenario === 'save-error') {
        const finish = (worker as any).finish.bind(worker);
        (worker as any).finish = async (...args: unknown[]) => {
          if (args[1] === 'COMPLETED') throw new Error('Could not persist receipt');
          return finish(...args);
        };
      }
      const outcome = await worker.run(item.id, scenario === 'preview');
      process.env.ANDROID_REEL_PUBLISH_MODE = 'disable_meta_ai';
      const saved = await jobRow(item.id);
      const attempted = ['ok', 'uncertain', 'save-error'].includes(scenario);
      assert.equal(outcome.status, scenario === 'ok' ? 'COMPLETED' : attempted ? 'AMBIGUOUS' : 'NEEDS_ATTENTION', scenario);
      assert.equal(Boolean(saved.publishBoundaryAt), attempted, scenario);
      if (scenario !== 'legacy' && scenario !== 'withdrawn') assert.equal((saved.result as any)?.reelPublish, 'disable_meta_ai', scenario);
      if (scenario === 'uncertain' || scenario === 'save-error') {
        assert.equal((saved.result as any)?.reconcile, undefined, `${scenario}: interrupted Share is left to a person`);
        assert.ok(outcome.deviceAttention, scenario);
      }
      await worker.run(item.id);
      assert.equal(reelTaps, Number(attempted), scenario); assert.equal(fake.sharePresses, 0);
    }
    delete process.env.ANDROID_REEL_PUBLISH_MODE;
    // Stops before Share: discard (clean phone, queue continues), About Reels draft kept (manual
    // completion is checked later), or nothing recognised (phone held, manual check scheduled).
    const stopped: Record<string, { id: string; name: string }> = {};
    for (const kind of ['discard', 'about', 'stuck'] as const) {
      const name = 'reel.stop' + kind;
      const acct = await makeAccount(name);
      const item = await makeDraft(acct.id, `reel-stop-${kind}`, { mediaPath: reelPath });
      stopped[kind] = { id: item.id, name };
      await prisma.androidDevice.update({ where: { id: deviceId }, data: { kind: 'PHYSICAL', status: 'BUSY', leaseJobId: item.id,
        leaseOwner: 'test-worker', leaseExpiresAt: new Date(Date.now() + 60000) } });
      const calls: string[] = [];
      const fake = Object.assign(new FakeAdapter(), { username: name, readPostCount: async () => 5,
        reachPublishBoundary: async () => {
          if (kind === 'about') throw new InstagramAboutReelError();
          throw new InstagramScreenExpectationError('Reel caption layout not recognized');
        },
        abandonUnsharedReel: async (u: string) => { calls.push(`abandon:${u}`); return kind === 'discard'; },
        saveAboutReel: async (u: string) => { calls.push(`save:${u}`); return true; } });
      const stager = fakeMedia();
      stager.stage = async () => ({ remote: `/sdcard/Pictures/RockBase/${item.id}.mp4`, bytes: PNG.length, sha256: mediaSha });
      const outcome = await workerFor(fake, stager).run(item.id);
      const saved = await jobRow(item.id);
      const result = saved.result as any;
      assert.equal(outcome.status, 'NEEDS_ATTENTION', kind);
      assert.deepEqual(calls, [kind === 'about' ? `save:${name}` : `abandon:${name}`], kind);
      assert.equal(saved.verificationResult, 'REEL_MANUAL_REVIEW', kind);
      assert.equal(result.postCountBefore, 5, kind);
      assert.equal(result.draftDiscarded, kind === 'discard', kind);
      assert.equal(Boolean(outcome.deviceAttention), kind === 'stuck', `${kind}: only an unrecognised composer holds the phone`);
      assert.equal(Boolean(result.reconcile?.manual), kind !== 'discard', kind);
      assert.equal(fake.sharePresses, 0); assert.equal(saved.publishBoundaryAt, null);
    }
    await prisma.androidDevice.update({ where: { id: deviceId }, data: { status: 'READY', leaseJobId: null, leaseOwner: null, leaseExpiresAt: null } });
    // The held account gets no other post today (worker backstop; the scheduler skips earlier).
    const second = await makeDraft((await jobRow(stopped.about.id)).accountId, 'reel-stop-second');
    const blockedShare = Object.assign(new FakeAdapter(), { username: stopped.about.name });
    assert.equal((await workerFor(blockedShare).run(second.id)).status, 'FAILED');
    assert.match((await jobRow(second.id)).reason!, /manual completion/); assert.equal(blockedShare.sharePresses, 0);
    // Manual completion check: read-only, from the job's own start, never a Share.
    for (const [kind, published] of [['about', true], ['stuck', null]] as const) {
      const id = stopped[kind].id;
      const row = await jobRow(id);
      await prisma.androidJob.update({ where: { id }, data: { result: { ...(row.result as any), reconcile: { ...(row.result as any).reconcile, dueAt: new Date(Date.now() - 1000).toISOString() } } } });
      let seen: { at: Date; expected: any } | undefined;
      const checker = Object.assign(new FakeAdapter(), { username: stopped[kind].name,
        verifyPublished: async (at: Date, expected?: any) => { seen = { at, expected }; return { published, detail: published ? 'post count 5 → 6; caption matches' : 'post count did not change within 30 s' }; } });
      const stager = fakeMedia();
      const outcome = await workerFor(checker, stager).reconcile(id);
      const after = await jobRow(id);
      assert.deepEqual([+seen!.at, seen!.expected.postCountBefore, seen!.expected.windowMs, seen!.expected.mediaKind], [+row.startedAt!, 5, 30_000, 'REEL'], kind);
      assert.deepEqual(stager.staged, []); assert.equal(checker.sharePresses, 0);
      assert.ok(!checker.steps.some(s => ['open', 'select', 'caption', 'boundary', 'share'].includes(s)), checker.steps.join());
      if (published) {
        assert.equal(outcome.status, 'COMPLETED'); assert.equal(after.status, 'COMPLETED'); assert.equal(after.verificationResult, 'MANUAL_CONFIRMED');
      } else {
        assert.equal(after.status, 'NEEDS_ATTENTION'); assert.equal((after.result as any).reconcile.attempts, 1);
        assert.match(after.reason!, /Menunggu Reel diselesaikan manual/);
      }
    }
    console.log('PASS Reel stop before Share: discard frees the phone, About draft and unknown composer get manual checks, account held for the day, MANUAL_CONFIRMED read-only');
    console.log('PASS Reel worker: claim precedes tap; revoke, pause, lost lease, missing counter, replay and legacy protected');
  } finally { await fsp.unlink(reelPath); }

  // ── Re-check of an unconfirmed publication: read-only, claimed per attempt, never a second Share ──
  {
    await reset();
    const acct = await makeAccount('recheck.test');
    const draft = await makeDraft(acct.id, 'recheck-run');
    const run = Object.assign(new FakeAdapter(), { username: 'recheck.test', readPostCount: async () => 40 });
    run.verification = { published: null, detail: 'post count did not change within 150 s' };
    const first = await workerFor(run).run(draft.id);
    assert.equal(first.status, 'AMBIGUOUS'); assert.equal(first.deviceAttention, undefined);
    assert.equal(run.sharePresses, 1);
    const stored = (await jobRow(draft.id)).result as any;
    assert.equal(stored.postCountBefore, 40); assert.equal(stored.mediaKind, 'PHOTO');
    assert.equal(stored.reconcile.attempts, 0); assert.ok(Date.parse(stored.reconcile.dueAt) > Date.now() + 9 * 60_000);
    const untouched = Object.assign(new FakeAdapter(), { username: 'recheck.test' });
    assert.equal((await workerFor(untouched).reconcile(draft.id)).status, 'SKIPPED', 'not due yet');
    assert.deepEqual(untouched.steps, []);
    const makeDue = async (id: string) => {
      const r = (await jobRow(id)).result as any;
      await prisma.androidJob.update({ where: { id }, data: { result: { ...r, reconcile: { ...r.reconcile, dueAt: new Date(Date.now() - 1000).toISOString() } } } });
    };
    const boundary = (await jobRow(draft.id)).publishBoundaryAt!;
    for (let attempt = 1; attempt <= 3; attempt++) {
      await makeDue(draft.id);
      const miss = Object.assign(new FakeAdapter(), { username: 'recheck.test' });
      const media = fakeMedia();
      let seen: { at: Date; expected: any } | undefined;
      miss.verifyPublished = async (at: Date, expected?: any) => { seen = { at, expected }; return { published: null, detail: 'post count did not change within 30 s' }; };
      const outcome = await workerFor(miss, media).reconcile(draft.id);
      assert.equal(outcome.status, 'AMBIGUOUS');
      assert.deepEqual([+seen!.at, seen!.expected.postCountBefore, seen!.expected.windowMs, seen!.expected.mediaKind, seen!.expected.username],
        [+boundary, 40, 30_000, 'PHOTO', 'recheck.test']);
      assert.ok(!miss.steps.some(s => ['open', 'select', 'caption', 'boundary', 'share', 'verify-prepared'].includes(s)), miss.steps.join());
      assert.equal(miss.sharePresses, 0); assert.deepEqual(media.staged, []);
      const row = await jobRow(draft.id);
      assert.equal(row.status, 'AMBIGUOUS'); assert.equal((row.result as any).reconcile.attempts, attempt);
      if (attempt === 3) assert.match(row.reason!, /3x cek ulang.*jangan kirim ulang/);
    }
    await makeDue(draft.id);
    const spent = Object.assign(new FakeAdapter(), { username: 'recheck.test' });
    assert.equal((await workerFor(spent).reconcile(draft.id)).status, 'SKIPPED', 'no attempts left');
    assert.deepEqual(spent.steps, []);

    // Confirmed on re-check; a concurrent delivery cannot run the same attempt twice.
    const other = await makeAccount('recheck.two');
    const pending = await prisma.androidJob.create({ data: { accountId: other.id, deviceId, type: 'ANDROID_IMAGE_POST', status: 'AMBIGUOUS',
      verificationResult: 'UNVERIFIED', caption: 'Phase 3B disposable test caption', mediaPath, mediaSha256: mediaSha, approvedAt: new Date(),
      publishBoundaryAt: new Date(Date.now() - 12 * 60_000), idempotencyKey: 'android-image:recheck-two',
      result: { postCountBefore: 7, mediaKind: 'PHOTO', reconcile: { dueAt: new Date(Date.now() - 1000).toISOString(), attempts: 0, limit: 3 } } } });
    let checks = 0;
    const racer = () => Object.assign(new FakeAdapter(), { username: 'recheck.two',
      verifyPublished: async () => { checks++; await new Promise(r => setTimeout(r, 50)); return { published: true, detail: 'post count 7 → 8; caption matches' }; } });
    const [a, b] = await Promise.all([workerFor(racer()).reconcile(pending.id), workerFor(racer()).reconcile(pending.id)]);
    assert.deepEqual([a.status, b.status].sort(), ['COMPLETED', 'SKIPPED']); assert.equal(checks, 1);
    const confirmed = await jobRow(pending.id);
    assert.equal(confirmed.status, 'COMPLETED'); assert.equal(confirmed.verificationResult, 'RECONCILED');
    assert.equal((confirmed.result as any).reconcile.done, true); assert.equal((confirmed.result as any).postCountBefore, 7);
    assert.equal((await workerFor(racer()).run(pending.id)).status, 'COMPLETED'); assert.equal(checks, 1);

    // Another account active and no switcher: nothing is confirmed and account health is untouched.
    const third = await makeAccount('recheck.three');
    const wrong = await prisma.androidJob.create({ data: { accountId: third.id, deviceId, type: 'ANDROID_IMAGE_POST', status: 'AMBIGUOUS',
      caption: 'x', mediaPath, mediaSha256: mediaSha, approvedAt: new Date(), publishBoundaryAt: new Date(), idempotencyKey: 'android-image:recheck-three',
      result: { postCountBefore: 1, reconcile: { dueAt: new Date(Date.now() - 1000).toISOString(), attempts: 0, limit: 3 } } } });
    const elsewhere = Object.assign(new FakeAdapter(), { username: 'someone.else' });
    const mismatch = await workerFor(elsewhere).reconcile(wrong.id);
    assert.equal(mismatch.status, 'AMBIGUOUS'); assert.match(mismatch.reason!, /someone\.else/);
    assert.ok(!elsewhere.steps.includes('verify')); assert.equal((await accountRow(third.id)).androidHealth, 'HEALTHY');
    console.log('PASS re-check: scheduled after a clean unconfirmed Share, read-only, 3 bounded attempts, claimed once, confirms to RECONCILED');
  }

  // ── 1. Identity MATCH allows progression → exactly one Share → verified SUCCESS ──
  await reset();
  let account = await makeAccount('rockbase.test');
  let draft = await makeDraft(account.id, 'match');
  let adapter = new FakeAdapter();
  adapter.username = 'rockbase.test';
  let media = fakeMedia();
  let outcome: InstagramJobOutcome = await workerFor(adapter, media).run(draft.id);
  assert.equal(outcome.status, 'COMPLETED');
  let row = await jobRow(draft.id);
  assert.equal(row.status, 'COMPLETED');
  assert.equal(row.verificationResult, 'SUCCESS');
  assert.ok(row.publishBoundaryAt, 'publish boundary timestamp must be persisted');
  assert.ok(row.evidencePath, 'a post-result evidence artifact must be recorded');
  assert.equal(adapter.sharePresses, 1, 'exactly one Share press');
  assert.equal(media.staged.length, 1);
  assert.equal(media.cleaned.length, 1, 'staged media is cleaned up');
  let acc = await accountRow(account.id);
  assert.equal(acc.androidHealth, 'HEALTHY');
  assert.equal(acc.androidVerifiedUsername, 'rockbase.test');
  assert.ok(acc.androidLastVerifiedAt);
  console.log('PASS identity MATCH progresses to exactly one verified Share');

  const repeat = await makeDraft(account.id, 'second-today');
  const duplicate = new FakeAdapter(); duplicate.username = 'rockbase.test';
  assert.equal((await workerFor(duplicate).run(repeat.id)).status, 'SKIPPED');
  assert.equal(duplicate.sharePresses, 0);
  assert.equal((await jobRow(repeat.id)).publishBoundaryAt, null);

  // ── 2. Re-delivery after the boundary can never press Share again ──
  adapter = new FakeAdapter();
  adapter.username = 'rockbase.test';
  const redelivery = await workerFor(adapter).run(draft.id);
  assert.equal(redelivery.status, 'COMPLETED', 'a completed job is reported, not re-run');
  assert.equal(adapter.sharePresses, 0);
  const stuck = await makeDraft(account.id, 'redelivery', { status: 'PUBLISHING', publishBoundaryAt: new Date() });
  const stuckOutcome = await workerFor(adapter).run(stuck.id);
  assert.equal(stuckOutcome.status, 'AMBIGUOUS');
  assert.equal(adapter.sharePresses, 0, 'Share is never retried after the boundary');
  assert.equal((await jobRow(stuck.id)).status, 'AMBIGUOUS');
  console.log('PASS publish boundary is crossed at most once per job (re-delivery → AMBIGUOUS)');

  // ── 3. Identity mismatch blocks and marks the account NEEDS_ATTENTION ──
  await reset();
  account = await makeAccount('rockbase.test');
  draft = await makeDraft(account.id, 'mismatch');
  adapter = new FakeAdapter();
  adapter.username = 'someone.else';
  outcome = await workerFor(adapter).run(draft.id);
  assert.equal(outcome.status, 'NEEDS_ATTENTION');
  row = await jobRow(draft.id);
  assert.equal(row.verificationResult, 'ACCOUNT_MISMATCH');
  assert.equal(row.publishBoundaryAt, null);
  assert.equal(adapter.sharePresses, 0);
  acc = await accountRow(account.id);
  assert.equal(acc.androidHealth, 'NEEDS_ATTENTION');
  assert.match(acc.androidHealthReason || '', /ACCOUNT_MISMATCH/);
  console.log('PASS ACCOUNT_MISMATCH blocks the post and flags the account');

  await reset();
  account = await makeAccount('rockbase.test');
  draft = await makeDraft(account.id, 'switch');
  const switching = new class extends FakeAdapter {
    requested?: string;
    async switchAccount(name: string) { this.steps.push('switch'); this.username = name; return true; }
    async openCreatePost(expected?: string) { this.requested = expected; await super.openCreatePost(); }
  }();
  switching.username = 'old.profile';
  outcome = await workerFor(switching).run(draft.id);
  assert.equal(switching.requested, 'rockbase.test', 'worker must bind Create to the requested account');
  assert.deepEqual(switching.steps.filter(s => ['username', 'switch', 'open'].includes(s)), ['username', 'switch', 'username', 'open']);
  assert.equal(outcome.status, 'COMPLETED');
  await reset();
  account = await makeAccount('rockbase.test');
  draft = await makeDraft(account.id, 'misleading-switch');
  const stale = Object.assign(new FakeAdapter(), { username: 'old.profile', switchAccount: async () => true });
  assert.equal((await workerFor(stale).run(draft.id)).status, 'NEEDS_ATTENTION');
  assert(!stale.steps.includes('open'));
  assert.equal(stale.sharePresses, 0);
  assert.equal((await jobRow(draft.id)).publishBoundaryAt, null);
  console.log('PASS switch requires a fresh identity and binds Create to the job account');
  await reset();
  account = await makeAccount('rockbase.test');
  const other = await makeAccount('other.test');
  draft = await makeDraft(account.id, 'logged-out-on-switch');
  const expired = Object.assign(new FakeAdapter(), { username: 'old.profile', switchAccount: async () => {
    throw new InstagramSecurityError('LOGIN_REQUIRED', 'Session ended; sign in manually');
  } });
  assert.equal((await workerFor(expired).run(draft.id)).status, 'SKIPPED');
  assert.equal((await jobRow(draft.id)).verificationResult, 'SECURITY_LOGIN_REQUIRED');
  const flagged = await accountRow(account.id);
  assert.equal(flagged.androidHealth, 'LOGIN_REQUIRED');
  assert.equal(flagged.androidLastVerifiedAt, null);
  assert.equal((await jobRow(draft.id)).status, 'SKIPPED');
  assert.equal((await jobRow(draft.id)).publishBoundaryAt, null);
  const blocked = new FakeAdapter();
  const pending = await makeDraft(account.id, 'already-expired');
  assert.equal((await workerFor(blocked).run(pending.id)).status, 'SKIPPED');
  assert.equal((await jobRow(pending.id)).verificationResult, 'SECURITY_LOGIN_REQUIRED');
  assert.deepEqual(blocked.steps, []);
  const next = new FakeAdapter(); next.username = other.username;
  assert.equal((await workerFor(next).run((await makeDraft(other.id, 'next-account')).id)).status, 'COMPLETED');
  assert(!expired.steps.includes('open'));
  assert.equal(expired.sharePresses, 0);
  console.log('PASS signed-out account is not reported as a switching mismatch');

  // Run the real scheduler with a synthetic phone. Recovery is allowed only after the skip is durable.
  for (const recovery of ['clear', 'stuck', 'unreadable']) {
    await reset();
    await prisma.androidDevice.update({ where: { id: deviceId }, data: { kind: 'PHYSICAL' } });
    const lost = await makeAccount('lost.test');
    const active = await makeAccount('active.test');
    const first = await makeDraft(lost.id, 'logout-' + recovery);
    const second = await makeDraft(active.id, 'healthy-' + recovery);
    const getDevice = () => prisma.androidDevice.findUniqueOrThrow({ where: { id: deviceId } });
    const events: string[] = [];
    const phone = Object.assign(new FakeAdapter(), { username: active.username,
      switchAccount: async () => { throw new InstagramSecurityError('LOGIN_REQUIRED', 'signed out'); },
      recoverSwitchLogout: async (target: string, prior: string) => {
        events.push(target, prior, (await jobRow(first.id)).status, (await accountRow(lost.id)).androidHealth,
          (await getDevice()).leaseJobId || 'no lease', String(phone.evidenceCount));
        if (recovery === 'unreadable') throw new Error('ADB lost');
        return recovery === 'clear';
      } });
    const runner = new AndroidScheduler(prisma, { refresh: getDevice } as any,
      { resolveSerial: async () => 'fixture', health: async () => true } as any, undefined,
      () => ({ run: jobId => workerFor(phone).run(jobId, true) }));
    assert.equal((await runner.run(first.id)).status, 'SKIPPED');
    assert.deepEqual(events, [lost.username, active.username, 'SKIPPED', 'LOGIN_REQUIRED', first.id, '1']);
    assert.equal((await getDevice()).status, recovery === 'clear' ? 'READY' : 'ATTENTION');
    assert.deepEqual((await jobRow(first.id)).result, { logoutRecovery: recovery === 'clear' ? 'RESTORED' : 'REVIEW_REQUIRED', androidUserId: 0 });
    if (recovery !== 'clear') assert.match((await getDevice()).lastError || '', /^\[IG_LOGOUT:0\] /);
    assert.equal((await getDevice()).leaseOwner, null);
    assert.equal((await jobRow(first.id)).publishBoundaryAt, null);
    assert.equal((await runner.run(second.id)).status, recovery === 'clear' ? 'READY_FOR_REAL_POST' : 'WAITING');
    assert.equal((await jobRow(second.id)).status, recovery === 'clear' ? 'READY_FOR_REAL_POST' : 'QUEUED');
    assert.equal((await accountRow(active.id)).androidHealth, 'HEALTHY');
    assert.equal(phone.sharePresses, 0);
  }
  console.log('PASS logout: skip before recovery, hold only a blocked phone, no retry or Share');

  await reset();
  account = await makeAccount('rockbase.test');
  draft = await makeDraft(account.id, 'unknown-screen');
  adapter = new FakeAdapter(); adapter.security = ['UNKNOWN'];
  assert.equal((await workerFor(adapter).run(draft.id)).status, 'NEEDS_ATTENTION');
  assert.equal((await accountRow(account.id)).androidHealth, 'HEALTHY', 'unknown surface is not proof of account failure');
  assert.equal(adapter.sharePresses, 0);

  // ── 4. Login wall → SKIPPED, one evidence artifact, no Share ──
  await reset();
  account = await makeAccount('rockbase.test');
  draft = await makeDraft(account.id, 'login-wall');
  adapter = new FakeAdapter();
  adapter.username = 'rockbase.test';
  adapter.security = ['LOGIN_REQUIRED'];
  outcome = await workerFor(adapter).run(draft.id);
  assert.equal(outcome.status, 'SKIPPED');
  row = await jobRow(draft.id);
  assert.equal(row.verificationResult, 'SECURITY_LOGIN_REQUIRED');
  assert.equal(adapter.sharePresses, 0);
  assert.ok(adapter.evidenceCount >= 1, 'one useful evidence artifact is saved');
  assert.equal((await accountRow(account.id)).androidHealth, 'LOGIN_REQUIRED');
  const sibling = await makeAccount('sibling.test');
  adapter.security = ['LOGIN_REQUIRED'];
  const shared = await makeDraft(sibling.id, 'unattributed-wall');
  assert.equal((await workerFor(adapter).run(shared.id)).status, 'SKIPPED');
  assert.equal((await accountRow(sibling.id)).androidHealth, 'HEALTHY', 'a shared login wall cannot identify a user');
  assert.equal((await jobRow(shared.id)).verificationResult, 'SLOT_LOGIN_REQUIRED');
  console.log('PASS login wall stops the run with evidence and no Share');

  // ── 5. Checkpoint mid-flow → NEEDS_ATTENTION, no Share ──
  await reset();
  account = await makeAccount('rockbase.test');
  draft = await makeDraft(account.id, 'checkpoint');
  adapter = new FakeAdapter();
  adapter.username = 'rockbase.test';
  adapter.security = ['OK', 'OK', 'CHECKPOINT'];
  outcome = await workerFor(adapter).run(draft.id);
  assert.equal(outcome.status, 'NEEDS_ATTENTION');
  row = await jobRow(draft.id);
  assert.equal(row.verificationResult, 'SECURITY_CHECKPOINT');
  assert.equal(adapter.sharePresses, 0);
  console.log('PASS checkpoint mid-flow stops the run without Share');

  // ── 6. Failure BEFORE Share is distinguishable from failure after Share ──
  await reset();
  account = await makeAccount('rockbase.test');
  draft = await makeDraft(account.id, 'pre-share-fail');
  adapter = new FakeAdapter();
  adapter.username = 'rockbase.test';
  adapter.errors.select = new Error('gallery did not open');
  outcome = await workerFor(adapter).run(draft.id);
  assert.equal(outcome.status, 'FAILED');
  row = await jobRow(draft.id);
  assert.equal(row.verificationResult, 'FAILED_BEFORE_SHARE');
  assert.equal(row.publishBoundaryAt, null);
  assert.equal(adapter.sharePresses, 0);
  console.log('PASS pre-Share failure is FAILED_BEFORE_SHARE with no boundary');

  // ── 7. Post-Share uncertainty → AMBIGUOUS, never retried, boundary recorded ──
  await reset();
  account = await makeAccount('rockbase.test');
  draft = await makeDraft(account.id, 'post-share-ambiguous');
  adapter = new FakeAdapter();
  adapter.username = 'rockbase.test';
  adapter.errors.share = new Error('tap dispatched but the screen did not react');
  adapter.verification = { published: null, detail: 'profile not reachable' };
  outcome = await workerFor(adapter).run(draft.id);
  assert.equal(outcome.status, 'AMBIGUOUS');
  row = await jobRow(draft.id);
  assert.equal(row.status, 'AMBIGUOUS');
  assert.equal(row.verificationResult, 'UNVERIFIED');
  assert.ok(row.publishBoundaryAt);
  assert.equal(adapter.sharePresses, 1, 'the one Share attempt still happened');
  console.log('PASS post-Share uncertainty → AMBIGUOUS with the boundary recorded');

  // ── 8. SUCCESS requires explicit verification: confirmed-not-published is FAILED_AFTER_SHARE ──
  await reset();
  account = await makeAccount('rockbase.test');
  draft = await makeDraft(account.id, 'post-share-failed');
  adapter = new FakeAdapter();
  adapter.username = 'rockbase.test';
  adapter.verification = { published: false, detail: 'no post found on the profile' };
  outcome = await workerFor(adapter).run(draft.id);
  assert.equal(outcome.status, 'FAILED');
  row = await jobRow(draft.id);
  assert.equal(row.verificationResult, 'FAILED_AFTER_SHARE');
  assert.ok(row.publishBoundaryAt);
  assert.equal(adapter.sharePresses, 1);
  console.log('PASS confirmed-not-published is FAILED_AFTER_SHARE (distinguishable from pre-Share)');

  // ── 9. Identity unknown fails closed ──
  await reset();
  account = await makeAccount('rockbase.test');
  draft = await makeDraft(account.id, 'identity-unknown');
  adapter = new FakeAdapter();
  adapter.username = null;
  outcome = await workerFor(adapter).run(draft.id);
  assert.equal(outcome.status, 'NEEDS_ATTENTION');
  row = await jobRow(draft.id);
  assert.equal(row.verificationResult, 'IDENTITY_UNKNOWN');
  assert.equal(adapter.sharePresses, 0);
  console.log('PASS undetectable identity fails closed with NEEDS_ATTENTION');

  await reset();
  account = await makeAccount('rockbase.test');
  const interrupted = await makeDraft(account.id, 'pause-during-prep');
  const pausing = new FakeAdapter(); pausing.username = 'rockbase.test';
  pausing.beforeOpen = async () => {
    await prisma.androidJob.update({ where: { id: interrupted.id }, data: { status: 'NEEDS_ATTENTION', verificationResult: 'BATCH_PAUSED' } });
  };
  await workerFor(pausing).run(interrupted.id);
  assert.equal(pausing.sharePresses, 0);
  assert.ok(!pausing.steps.includes('select'), 'pause must stop at next checkpoint');
  assert.equal((await jobRow(interrupted.id)).verificationResult, 'BATCH_PAUSED');

  // ── 10. Concurrent attempts: the atomic boundary allows exactly one Share ──
  await reset();
  account = await makeAccount('rockbase.test');
  draft = await makeDraft(account.id, 'concurrent');
  const a1 = new FakeAdapter(); a1.username = 'rockbase.test';
  const a2 = new FakeAdapter(); a2.username = 'rockbase.test';
  let arrivals = 0; let release: () => void = () => { /* replaced below */ };
  const gate = new Promise<void>((resolve) => { release = resolve; });
  const hook = async () => { arrivals += 1; if (arrivals === 2) release(); await gate; };
  a1.beforeOpen = hook; a2.beforeOpen = hook;
  const [r1, r2] = await Promise.all([workerFor(a1).run(draft.id), workerFor(a2).run(draft.id)]);
  assert.equal(a1.sharePresses + a2.sharePresses, 1, 'exactly one Share across concurrent attempts');
  assert.deepEqual([r1.status, r2.status].sort(), ['AMBIGUOUS', 'COMPLETED']);
  row = await jobRow(draft.id);
  assert.equal(row.status, 'COMPLETED');
  assert.equal(row.verificationResult, 'SUCCESS');
  console.log('PASS concurrent attempts: single Share, one COMPLETED + one AMBIGUOUS');

  await reset();
  account = await makeAccount('rockbase.test');
  const separate = await Promise.all(['early', 'late'].map(key => makeDraft(account.id, key)));
  const adapters = [new FakeAdapter(), new FakeAdapter()];
  let count = 0;
  let unlock!: () => void;
  const barrier = new Promise<void>(resolve => { unlock = resolve; });
  for (const a of adapters) {
    a.username = 'rockbase.test';
    a.beforeOpen = async () => { if (++count === 2) unlock(); await barrier; };
  }
  const runs = await Promise.all(separate.map((d,i) => workerFor(adapters[i]).run(d.id)));
  assert.deepEqual(runs.map(r => r.status).sort(), ['COMPLETED', 'NEEDS_ATTENTION']);
  assert.equal(adapters[0].sharePresses + adapters[1].sharePresses, 1);
  assert.equal(await prisma.androidJob.count({ where: { accountId: account.id, publishBoundaryAt: { not: null } } }), 1);
  console.log('PASS two jobs for one account racing at Share consume only one WIB slot');

  // ── 11. Scheduler gating: drafts never reach the device, unhealthy accounts are skipped ──
  const gateCalls: string[] = [];
  const fakeDevices = { start: async () => { gateCalls.push('start'); throw new Error('device work must not start'); },
    stop: async () => { gateCalls.push('stop'); }, refresh: async () => { gateCalls.push('refresh'); } } as any;
  const fakeRuntime = { resolveSerial: async () => { gateCalls.push('resolveSerial'); return null; },
    health: async () => false, screenshot: async () => Buffer.alloc(0), connected: async () => [] } as any;
  const factory: InstagramRunnerFactory = () => ({ run: async () => { gateCalls.push('runner'); throw new Error('runner must not run'); } });
  const scheduler = new AndroidScheduler(prisma, fakeDevices, fakeRuntime, undefined, factory);

  await reset();
  account = await makeAccount('rockbase.test');
  const draftJob = await makeDraft(account.id, 'scheduler-draft', { status: 'DRAFT', approvedAt: null });
  const s1 = await scheduler.run(draftJob.id);
  assert.equal(s1.status, 'SKIPPED');
  assert.match(s1.reason || '', /awaits a verified Instagram identity and operator approval/);
  assert.equal(gateCalls.length, 0, 'no device work for unapproved drafts');

  const login = await makeAccount('rockbase.login', 'LOGIN_REQUIRED');
  const queued = await makeDraft(login.id, 'scheduler-login');
  assert.equal((await scheduler.run(queued.id)).status, 'SKIPPED');
  assert.equal((await jobRow(queued.id)).verificationResult, 'SECURITY_LOGIN_REQUIRED');
  const absent = await makeAccount('missing.test');
  await prisma.androidAppAccount.create({ data: { username: absent.username, deviceId, androidUserId: 0, missingSince: new Date() } });
  const notSeen = await makeDraft(absent.id, 'missing-from-scan');
  assert.equal((await scheduler.run(notSeen.id)).status, 'SKIPPED');
  assert.equal((await jobRow(notSeen.id)).verificationResult, 'ACCOUNT_MISSING');
  const unhealthy = await makeAccount('rockbase.attention', 'NEEDS_ATTENTION');
  const gated = await makeDraft(unhealthy.id, 'scheduler-unhealthy');
  const s2 = await scheduler.run(gated.id);
  assert.equal(s2.status, 'SKIPPED');
  assert.match(s2.reason || '', /NEEDS_ATTENTION/);
  assert.equal(gateCalls.length, 0, 'no device work for unhealthy accounts');
  console.log('PASS scheduler gating: drafts and unhealthy accounts never reach the device');

  console.log('PASS Phase3B: identity match/mismatch, security stops, single-Shared boundary, before/after-Share separation, ambiguity, scheduler gating');
}

main()
  .catch((error) => { console.error(error); process.exitCode = 1; })
  .finally(async () => { await prisma.$disconnect(); });