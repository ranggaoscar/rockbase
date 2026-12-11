/**
 * Targeted tests for account onboarding at fleet scale:
 * derived onboarding states, cookie-bundle import preflight, verification
 * batches and the verification job body.
 *
 * Runs on a throwaway SQLite database in the OS temp directory. No browser is
 * launched, no real cookie is used, no job reaches Redis (queue + store are
 * fakes) and backend/prisma/dev.db is never opened.
 *
 * Run: npx ts-node --transpile-only src/scripts/account-onboarding-test.ts
 */
import assert from 'assert';
import { execSync } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

const scratchDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rockbase-onboarding-test-'));
const databasePath = path.join(scratchDir, 'onboarding.db').replace(/\\/g, '/');
const databaseUrl = `file:${databasePath}`;

// Set before importing anything that reads encryption config.
process.env.DATABASE_URL = databaseUrl;
process.env.ENCRYPTION_KEY = process.env.ENCRYPTION_KEY && process.env.ENCRYPTION_KEY.length === 64
  ? process.env.ENCRYPTION_KEY
  : 'a'.repeat(64);

function igCookies() {
  return [
    { name: 'sessionid', value: 'ig-session', domain: '.instagram.com', path: '/' },
    { name: 'csrftoken', value: 'csrf', domain: '.instagram.com', path: '/' },
    { name: 'ds_user_id', value: '123', domain: '.instagram.com', path: '/' },
    { name: 'mid', value: 'mid-value', domain: '.instagram.com', path: '/' },
  ];
}

function ttCookies() {
  return [
    { name: 'sessionid', value: 'tt-session', domain: '.tiktok.com', path: '/' },
    { name: 'sessionid_ss', value: 'tt-session-ss', domain: '.tiktok.com', path: '/' },
    { name: 'ttwid', value: 'ttwid-value', domain: '.tiktok.com', path: '/' },
  ];
}

async function main() {
  execSync('npx prisma migrate deploy', {
    cwd: path.join(__dirname, '..', '..'),
    env: { ...process.env, DATABASE_URL: databaseUrl },
    stdio: 'pipe',
    shell: process.platform === 'win32' ? (process.env.ComSpec || 'cmd.exe') : '/bin/sh',
  });

  const { PrismaClient } = await import('@prisma/client');
  const onboarding = await import('../services/AccountOnboardingService');
  const batches = await import('../services/VerificationBatchService');
  const verificationQueue = await import('../queue/verificationQueue');
  const { decrypt } = await import('../utils/encryption');
  const prisma = new PrismaClient();

  await prisma.workspace.create({ data: { id: 'workspace-default', name: 'Default Workspace' } });
  const existing = await prisma.socialAccount.create({
    data: {
      workspaceId: 'workspace-default',
      platform: 'Instagram',
      username: 'existing_ig',
      status: 'active',
      sessionHealth: 'HEALTHY',
      cookies: 'old-encrypted-blob',
    },
  });
  await prisma.socialAccount.create({
    data: {
      workspaceId: 'workspace-default',
      platform: 'Instagram',
      username: 'paused_ig',
      status: 'idle',
      sessionHealth: 'PAUSED',
      cookies: 'old-encrypted-blob',
    },
  });
  // A handle with no session at all — must show as NO_SESSION, never as ready.
  await prisma.socialAccount.create({
    data: {
      workspaceId: 'workspace-default',
      platform: 'TikTok',
      username: 'bare_tt',
      status: 'warming_up',
      sessionHealth: 'UNKNOWN',
    },
  });

  const events: Array<{ name: string; data: { accountId: string; batchId: string }; options: Record<string, unknown> }> = [];
  const fakeQueue = {
    async add(name: string, data: { accountId: string; batchId: string }, options?: Record<string, unknown>) {
      events.push({ name, data, options: options ?? {} });
    },
  };
  const storeCalls: Array<{ op: string; args: unknown[] }> = [];
  const fakeStore = {
    async create(...args: unknown[]) { storeCalls.push({ op: 'create', args }); },
    async recordResult(...args: unknown[]) { storeCalls.push({ op: 'recordResult', args }); },
    async recordFailure(...args: unknown[]) { storeCalls.push({ op: 'recordFailure', args }); },
    async read() { return null; },
  };

  try {
    // ── 1. Derived onboarding states ────────────────────────────────
    assert.strictEqual(onboarding.onboardingStateOf({ status: 'idle', cookies: 'c', sessionHealth: 'HEALTHY' }), 'PAUSED');
    assert.strictEqual(onboarding.onboardingStateOf({ status: 'active', cookies: null, sessionHealth: 'UNKNOWN' }), 'NO_SESSION');
    assert.strictEqual(onboarding.onboardingStateOf({ status: 'active', cookies: 'c', sessionHealth: 'HEALTHY' }), 'VERIFIED');
    assert.strictEqual(onboarding.onboardingStateOf({ status: 'active', cookies: 'c', sessionHealth: 'UNKNOWN' }), 'UNVERIFIED');
    assert.strictEqual(onboarding.onboardingStateOf({ status: 'active', cookies: 'c', sessionHealth: 'NEEDS_RELOGIN' }), 'NEEDS_RELOGIN');
    assert.strictEqual(onboarding.onboardingStateOf({ status: 'active', cookies: 'c', sessionHealth: 'CHECKPOINT' }), 'CHECKPOINT');
    assert.strictEqual(onboarding.onboardingStateOf({ status: 'active', cookies: 'c', sessionHealth: 'EXPIRED' }), 'EXPIRED');

    // ── 2. Required-cookie preflight ────────────────────────────────
    assert.deepStrictEqual(onboarding.missingRequiredCookies('Instagram', ['sessionid', 'csrftoken', 'ds_user_id', 'mid']), []);
    assert.deepStrictEqual(onboarding.missingRequiredCookies('Instagram', ['sessionid']), ['csrftoken', 'ds_user_id', 'mid']);
    assert.deepStrictEqual(onboarding.missingRequiredCookies('TikTok', ['sessionid', 'sessionid_ss', 'ttwid']), []);
    assert.deepStrictEqual(onboarding.missingRequiredCookies('TikTok', ['sessionid']), ['sessionid_ss', 'ttwid']);

    // ── 3. Bundle import: create, update, reject ────────────────────
    const report = await onboarding.importCookieBundle(
      [
        { username: 'new_ig', platform: 'Instagram', cookies: igCookies(), brandTag: 'Brescia Bali' },
        { username: 'existing_ig', platform: 'instagram', cookies: igCookies() },
        { username: 'new_tt', platform: 'TikTok', cookies: ttCookies() },
        { username: 'broken_ig', platform: 'Instagram', cookies: [{ name: 'sessionid', value: 'x' }] },
        { username: 'weird', platform: 'Facebook', cookies: igCookies() },
        { username: 'NEW_IG', platform: 'Instagram', cookies: igCookies() },
      ],
      { autoVerify: true, queue: fakeQueue, store: fakeStore, now: () => new Date('2026-12-11T10:00:00.000Z') },
    );

    assert.strictEqual(report.created, 2, 'two new accounts created');
    assert.strictEqual(report.updated, 1, 'existing handle updated, not duplicated');
    assert.strictEqual(report.skipped, 3, 'missing cookie, bad platform and in-bundle duplicate rejected');
    assert.strictEqual(report.errors.length, 3);
    assert(report.errors.some((error) => /missing required Instagram cookies/.test(error.error)));
    assert(report.errors.some((error) => /Unsupported platform/.test(error.error)));
    assert(report.errors.some((error) => /duplicate entry in bundle/.test(error.error)));

    const rows = await prisma.socialAccount.findMany({ orderBy: { username: 'asc' } });
    const usernames = rows.map((row) => row.username).sort();
    assert.deepStrictEqual(usernames, ['bare_tt', 'existing_ig', 'new_ig', 'new_tt', 'paused_ig'], 'no duplicate account rows');

    const importedIg = rows.find((row) => row.username === 'new_ig')!;
    assert(importedIg.cookies && importedIg.cookies !== JSON.stringify(igCookies()), 'cookies must be stored encrypted');
    const decrypted = JSON.parse(decrypt(importedIg.cookies!)) as Array<{ name: string }>;
    assert.deepStrictEqual(decrypted.map((cookie) => cookie.name).sort(), ['csrftoken', 'ds_user_id', 'mid', 'sessionid']);
    assert.strictEqual(importedIg.brandTag, 'Brescia Bali');
    assert.strictEqual(importedIg.sessionHealth, 'UNKNOWN', 'import resets health until verified');
    assert.strictEqual(importedIg.status, 'warming_up');

    const updatedExisting = rows.find((row) => row.username === 'existing_ig')!;
    assert.strictEqual(updatedExisting.id, existing.id, 'existing handle keeps its id');
    assert(updatedExisting.cookies && updatedExisting.cookies !== 'old-encrypted-blob', 'existing cookies were replaced');
    assert.strictEqual(updatedExisting.sessionHealth, 'UNKNOWN', 'verification is required after a cookie swap');

    // ── 4. Verification batch enqueued for imported accounts ────────
    assert(report.verification?.queued, 'bundle import must queue verification');
    assert.strictEqual(report.verification?.total, 3, 'three imported accounts are queued');
    assert.strictEqual(events.length, 3, 'one job per imported account');
    assert(events.every((event) => event.name === 'verifySession'));
    assert(
      events.every((event) => String(event.options.jobId).startsWith(`${report.verification!.batchId}__`)),
      'job ids must be batch-scoped so a replay cannot double-verify',
    );
    assert(storeCalls.some((call) => call.op === 'create' && call.args[1] === 3), 'batch progress is created with the total');

    // ── 5. Onboarding summary + state list ──────────────────────────
    const summary = await onboarding.getOnboardingSummary();
    assert.strictEqual(summary.total, 5);
    assert.strictEqual(summary.byPlatform.Instagram.UNVERIFIED, 2);
    assert.strictEqual(summary.byPlatform.Instagram.PAUSED, 1);
    assert.strictEqual(summary.byPlatform.TikTok.NO_SESSION, 1, 'a handle without cookies is NO_SESSION');
    assert.strictEqual(summary.byPlatform.TikTok.UNVERIFIED, 1);
    assert.strictEqual(summary.needsAction, 1, 'NO_SESSION counts as action needed');

    const listed = await onboarding.listOnboarding(onboarding.parseOnboardingListQuery({ state: 'unverified', limit: '50' }));
    assert.strictEqual(listed.total, 3);
    assert(listed.accounts.every((account) => account.onboardingState === 'UNVERIFIED'));
    assert(!JSON.stringify(listed.accounts).includes('ig-session'), 'list must never leak cookie values');

    // ── 6. Verification candidate selection ─────────────────────────
    const byPlatform = await onboarding.selectVerificationCandidates({ platform: 'tiktok' });
    assert.strictEqual(byPlatform.accountIds.length, 1, 'only the TikTok row with cookies is eligible');
    const withBare = await onboarding.selectVerificationCandidates({ accountIds: [existing.id, 'missing-id'] });
    assert.deepStrictEqual(withBare.accountIds, [existing.id]);
    assert.strictEqual(withBare.skipped, 1);

    // ── 7. Queue unavailable is reported, never faked ───────────────
    const noQueue = await batches.createVerificationBatch([existing.id], 'no-redis', { queue: null, store: fakeStore });
    assert.strictEqual(noQueue.queued, false);
    assert.strictEqual(noQueue.total, 0);

    // ── 8. Verification job body ────────────────────────────────────
    const recorded: Array<{ batchId: string; health: string }> = [];
    const failures: string[] = [];
    const ok = await verificationQueue.processVerificationJob(
      { accountId: existing.id, batchId: 'vb_test' },
      {
        checkAccount: async () => ({ health: 'HEALTHY' }),
        recordResult: async (batchId, health) => { recorded.push({ batchId, health }); },
        recordFailure: async (batchId) => { failures.push(batchId); },
      },
    );
    assert.strictEqual(ok.health, 'HEALTHY');
    assert.deepStrictEqual(recorded, [{ batchId: 'vb_test', health: 'HEALTHY' }]);

    await assert.rejects(
      () => verificationQueue.processVerificationJob(
        { accountId: existing.id, batchId: 'vb_fail' },
        {
          checkAccount: async () => { throw new Error('browser crashed'); },
          recordResult: async () => {},
          recordFailure: async (batchId) => { failures.push(batchId); },
        },
      ),
      /browser crashed/,
    );
    assert.deepStrictEqual(failures, ['vb_fail'], 'failed checks are counted, not silently dropped');

    console.log('Account onboarding tests passed');
  } finally {
    await prisma.$disconnect();
    try {
      fs.rmSync(scratchDir, { recursive: true, force: true });
    } catch (cleanupError) {
      console.warn(`[account-onboarding-test] Scratch cleanup skipped: ${(cleanupError as Error).message}`);
    }
  }
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
