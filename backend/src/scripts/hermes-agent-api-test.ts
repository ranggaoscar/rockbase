/**
 * Targeted tests for the agent control plane (/internal/hermes).
 *
 * Runs against a throwaway SQLite database created with `prisma migrate deploy`
 * in the OS temp directory — never against backend/prisma/dev.db and never
 * against a real social account. No browser is launched and no post is
 * published: the queue dependency is a fake that only records job payloads.
 *
 * Run: npx ts-node --transpile-only src/scripts/hermes-agent-api-test.ts
 */
import assert from 'assert';
import { execSync } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { authenticateHermesInternal } from '../middleware/hermesAuth';

const scratchDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rockbase-agent-test-'));
const databasePath = path.join(scratchDir, 'agent.db').replace(/\\/g, '/');
const databaseUrl = `file:${databasePath}`;

/** ActivityLog writes are fire-and-forget (setImmediate), so poll instead of racing it. */
async function waitFor<T>(read: () => Promise<T>, accept: (value: T) => boolean, timeoutMs = 5000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  let value = await read();
  while (!accept(value) && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 25));
    value = await read();
  }
  return value;
}

async function main() {
  // ── Fresh scratch schema ───────────────────────────────────────────────
  // shell: true is required on Windows/Node 24 — .cmd shims cannot be spawned
  // directly anymore, and the command itself carries no user-controlled paths.
  execSync('npx prisma migrate deploy', {
    cwd: path.join(__dirname, '..', '..'),
    env: { ...process.env, DATABASE_URL: databaseUrl },
    stdio: 'pipe',
    shell: process.platform === 'win32' ? (process.env.ComSpec || 'cmd.exe') : '/bin/sh',
  });

  process.env.DATABASE_URL = databaseUrl;

  const { PrismaClient } = await import('@prisma/client');
  const service = await import('../services/HermesAgentService');
  const prisma = new PrismaClient();

  // ── Seed a tiny synthetic fleet ───────────────────────────────────────
  await prisma.workspace.create({ data: { id: 'workspace-default', name: 'Default Workspace' } });
  const igHealthy = await prisma.socialAccount.create({
    data: {
      workspaceId: 'workspace-default', platform: 'Instagram', username: 'ig_healthy',
      status: 'active', sessionHealth: 'HEALTHY', cookies: 'encrypted-cookie-blob',
      accountPassword: 'encrypted-password', email: 'ops@example.com', notes: 'proxy:1.2.3.4:8080:u:p',
    },
  });
  const igUnchecked = await prisma.socialAccount.create({
    data: { workspaceId: 'workspace-default', platform: 'Instagram', username: 'ig_unchecked', status: 'active', sessionHealth: 'UNKNOWN', cookies: 'c' },
  });
  const igNeedsRelogin = await prisma.socialAccount.create({
    data: { workspaceId: 'workspace-default', platform: 'Instagram', username: 'ig_relogin', status: 'active', sessionHealth: 'NEEDS_RELOGIN', sessionHealthReason: 'Instagram login page detected' },
  });
  const tiktokHealthy = await prisma.socialAccount.create({
    data: { workspaceId: 'workspace-default', platform: 'Tiktok', username: 'tt_healthy', status: 'active', sessionHealth: 'HEALTHY', cookies: 'c' },
  });

  // Real file inside uploads/ so the local-media path is exercised for real.
  const uploadName = `agent-test-${process.pid}.png`;
  const uploadPath = path.join(process.cwd(), 'uploads', uploadName);
  fs.writeFileSync(uploadPath, Buffer.from([0x89, 0x50, 0x4e, 0x47]));

  try {
    // ── 1. Auth boundary ───────────────────────────────────────────────
    function fakeResponse(): any {
      return { statusCode: 200, status(code: number) { this.statusCode = code; return this; }, json() { return this; } };
    }
    const previousToken = process.env.HERMES_INTERNAL_API_TOKEN;
    process.env.HERMES_INTERNAL_API_TOKEN = 'agent-test-token';
    const unauthorized = fakeResponse();
    authenticateHermesInternal({ headers: {} } as any, unauthorized, () => { throw new Error('missing token accepted'); });
    assert.strictEqual(unauthorized.statusCode, 401, 'missing token must be rejected');
    let authorized = false;
    authenticateHermesInternal({ headers: { authorization: 'Bearer agent-test-token' } } as any, fakeResponse(), () => { authorized = true; });
    assert(authorized, 'valid token must authenticate');

    // ── 2. Safe account views never leak secrets ──────────────────────
    const view = service.hermesAgentAccountView(await prisma.socialAccount.findUnique({ where: { id: igHealthy.id } }) as any);
    const serializedView = JSON.stringify(view);
    for (const forbidden of ['encrypted-cookie-blob', 'encrypted-password', 'ops@example.com', 'proxy:1.2.3.4']) {
      assert(!serializedView.includes(forbidden), `account view leaked ${forbidden}`);
    }
    assert.strictEqual(view.hasSession, true, 'hasSession must reflect stored cookies');

    // ── 3. Query parsing / filters ────────────────────────────────────
    assert.throws(() => service.parseAccountsQuery({ platform: 'Facebook' }), /platform must be Instagram or TikTok/);
    assert.throws(() => service.parseAccountsQuery({ health: 'HEALTHY,BOGUS' }), /unsupported value/);
    assert.strictEqual(service.parseAccountsQuery({ limit: '9999' }).limit, 100, 'limit must be clamped');
    assert.deepStrictEqual(service.accountQueryWhere(service.parseAccountsQuery({ platform: 'tiktok' })), { platform: { in: ['TikTok', 'Tiktok'] } });

    // ── 4. Input validation ───────────────────────────────────────────
    const base = { accountIds: [igHealthy.id], caption: 'Test caption', mediaUrl: 'https://cdn.example.com/reels/clip.mp4' };
    assert.throws(() => service.buildAgentSubmitInput({ ...base, caption: '' }), /caption is required/);
    assert.throws(() => service.buildAgentSubmitInput({ ...base, mediaUrl: 'ftp://cdn.example.com/a.mp4' }), /media URL or a bare filename/);
    assert.throws(() => service.buildAgentSubmitInput({ ...base, mediaUrl: 'https://cdn.example.com/a.exe' }), /Unsupported media type/);
    assert.throws(() => service.buildAgentSubmitInput({ ...base, mediaUrl: 'uploads/../dev.db' }), /must not contain/);
    assert.throws(() => service.buildAgentSubmitInput({ ...base, mediaUrl: 'missing-file.png' }), /Upload not found/);
    assert.throws(
      () => service.buildAgentSubmitInput({ ...base, accountIds: Array.from({ length: service.HERMES_AGENT_MAX_ACCOUNTS_PER_SUBMIT + 1 }, (_, i) => `a${i}`) }),
      /limited to 20 accounts/,
    );
    assert.throws(() => service.buildAgentSubmitInput({ ...base, scheduleAt: '2020-01-01T00:00:00Z' }), /future/);
    assert.throws(() => service.buildAgentSubmitInput({ ...base, delayMinMinutes: 60, delayMaxMinutes: 10 }), /delayMaxMinutes/);

    const localInput = service.buildAgentSubmitInput({ ...base, accountIds: [igUnchecked.id], mediaUrl: uploadName });
    assert.strictEqual(localInput.media.kind, 'uploads');
    assert.strictEqual(localInput.media.reference, `/uploads/${uploadName}`);
    assert(fs.existsSync(localInput.media.absolutePath!), 'local media absolute path must exist');

    // ── 5. Submit happy path against a fake queue ────────────────────
    const jobs: Array<{ name: string; data: Record<string, unknown>; options: Record<string, unknown> }> = [];
    const fakeQueue = { async add(name: string, data: Record<string, unknown>, options?: Record<string, unknown>) { jobs.push({ name, data, options: options ?? {} }); } };
    // Fixed clock so the per-post idempotency keys are deterministic across replays.
    const fixedNow = () => new Date('2026-12-11T10:00:00.000Z');

    const remoteInput = service.buildAgentSubmitInput({
      accountIds: [igHealthy.id, igUnchecked.id, igNeedsRelogin.id],
      caption: 'Marmer premium untuk fasad',
      hashtags: ['marmer', '#interior'],
      mediaUrl: 'https://cdn.example.com/reels/clip-01.mp4',
      spinCaptions: false,
      delayMinMinutes: 1,
      delayMaxMinutes: 2,
      workspaceId: 'workspace-default',
    });

    const result = await service.submitAgentPosts(remoteInput, { queue: fakeQueue, now: fixedNow });
    assert.strictEqual(result.submissions.length, 2, 'two healthy/unknown accounts must be queued');
    assert.strictEqual(result.skippedCount, 1, 'NEEDS_RELOGIN account must be skipped');
    assert.strictEqual(result.skippedAccounts[0].username, 'ig_relogin');
    assert.strictEqual(jobs.length, 2, 'one BullMQ job per accepted account');
    assert(jobs.every((job) => job.name === 'postJob'), 'job name must match the posting worker contract');
    assert(jobs.every((job) => Array.isArray(job.data.mediaUrls) && (job.data.mediaUrls as string[])[0].endsWith('clip-01.mp4')));
    assert(jobs.every((job) => job.data.mediaLocalPath === undefined), 'remote media must not fake a local path');
    assert.strictEqual(result.submissions[0].status, 'pending');
    assert(result.submissions[1].scheduleAt !== null, 'staggered submissions must carry a scheduleAt');

    const storedPosts = await prisma.post.findMany({ orderBy: { createdAt: 'asc' } });
    assert.strictEqual(storedPosts.length, 2, 'two Post rows must exist');
    assert(storedPosts.every((post) => post.idempotencyKey && post.idempotencyKey.length === 64), 'per-post idempotency keys must be written');
    assert(storedPosts.some((post) => post.scheduleAt !== null), 'staggered post must persist its schedule');
    assert(storedPosts.every((post) => JSON.parse(post.mediaUrls)[0] === 'https://cdn.example.com/reels/clip-01.mp4'));
    assert.deepStrictEqual(
      storedPosts.map((post) => JSON.parse(post.accountIds)[0]).sort(),
      [igHealthy.id, igUnchecked.id].sort(),
      'one Post row per accepted account',
    );

    const auditRows = await waitFor(
      () => prisma.activityLog.findMany(),
      (rows) => rows.some((row) => row.action === 'skipped_unhealthy_account')
        && rows.some((row) => row.action === 'posting_job_created' && JSON.stringify(row.metadata ?? '').includes('hermes-agent')),
    );
    assert(
      auditRows.some((row) => row.action === 'posting_job_created' && JSON.stringify(row.metadata ?? '').includes('hermes-agent')),
      'submit must be audited',
    );
    assert(auditRows.some((row) => row.action === 'skipped_unhealthy_account'), 'skipped account must be audited');

    // ── 6. Replay of the same request is deduplicated ───────────────
    const before = storedPosts.length;
    const replay = await service.submitAgentPosts(remoteInput, { queue: fakeQueue, now: fixedNow });
    if (replay.submissions.length !== 0) {
      console.log('REPLAY_DEBUG', JSON.stringify({
        replay,
        stored: storedPosts.map((post) => ({ key: post.idempotencyKey, accounts: post.accountIds, scheduleAt: post.scheduleAt })),
      }, null, 2));
    }
    assert.strictEqual(replay.submissions.length, 0, 'replay must not queue anything new');
    assert.strictEqual(replay.duplicateSkippedCount, 2, 'both accounts must be reported as duplicates');
    assert.strictEqual(await prisma.post.count(), before, 'duplicate replay must not create rows');

    // A deliberate new submission uses a new identity and must be allowed.
    const repeat = await service.submitAgentPosts(remoteInput, { queue: fakeQueue, now: fixedNow, idempotencySeed: 'campaign-b-2026-12-11' });
    assert.strictEqual(repeat.submissions.length, 2, 'a new Idempotency-Key must be able to repeat the same content');
    assert.strictEqual(repeat.duplicateSkippedCount, 0);

    // ── 7. Platform/media preflight ─────────────────────────────────
    const tiktokWithImage = service.buildAgentSubmitInput({ ...base, accountIds: [tiktokHealthy.id], mediaUrl: uploadName });
    const tiktokImageResult = await service.submitAgentPosts(tiktokWithImage, { queue: fakeQueue });
    assert.strictEqual(tiktokImageResult.submissions.length, 0);
    assert.match(tiktokImageResult.skippedAccounts[0].reason, /requires a video/);

    const tiktokWithVideo = service.buildAgentSubmitInput({ ...base, accountIds: [tiktokHealthy.id], mediaUrl: 'https://cdn.example.com/clip.mp4' });
    const tiktokVideoResult = await service.submitAgentPosts(tiktokWithVideo, { queue: fakeQueue });
    assert.strictEqual(tiktokVideoResult.submissions.length, 1);
    assert.strictEqual(tiktokVideoResult.submissions[0].platform, 'Tiktok');

    // ── 8. No queue: persist intent, never pretend success ─────────
    const noQueueInput = service.buildAgentSubmitInput({
      ...base,
      accountIds: [igHealthy.id],
      caption: 'Tanpa queue',
      mediaUrl: 'https://cdn.example.com/reels/no-queue.mp4',
    });
    const noQueue = await service.submitAgentPosts(noQueueInput, { queue: null });
    assert.strictEqual(noQueue.submissions.length, 1);
    assert.strictEqual(noQueue.redisAvailable, false);
    const noQueuePost = await prisma.post.findUnique({ where: { id: noQueue.submissions[0].postId } });
    assert.match(noQueuePost?.results || '', /QUEUE_UNAVAILABLE/, 'queue outage must be recorded honestly');

    // ── 9. Read models + capacity ──────────────────────────────────
    const detail = await service.getAgentPost(noQueue.submissions[0].postId);
    assert(detail && detail.accountIds.length === 1 && detail.status === 'pending');
    assert(!JSON.stringify(detail).includes('cookie'));
    const listed = await service.listAgentPosts({ limit: 10, offset: 0 });
    assert(listed.total >= 4 && listed.posts.length === Math.min(10, listed.total));

    const capacity = await service.buildAgentCapacity({
      queue: { async getJobCounts() { return { wait: 3, active: 1, delayed: 2, failed: 0, completed: 9 }; } },
      browserMetrics: { activeContexts: 0, activePages: 0 },
    });
    assert.strictEqual(capacity.redis.reachable, true);
    assert.deepStrictEqual(capacity.redis.queue, { wait: 3, active: 1, delayed: 2, failed: 0, completed: 9 });
    assert.strictEqual(capacity.inventory.total, 4, 'inventory must count the whole fleet');
    assert.strictEqual(capacity.inventory.byPlatform.Instagram, 3);
    assert.strictEqual(capacity.inventory.byPlatform.TikTok, 1);
    assert.strictEqual(capacity.limits.maxPerAccountPerDay, 3, 'daily cap must be 3 per account');
    assert.strictEqual(capacity.limits.workerConcurrency, 1, 'single-IP concurrency must stay at 1');
    assert.strictEqual(capacity.limits.dailyPostingCapPerMachine, 60, 'machine cap must default to 60 posts/day');
    assert.strictEqual(capacity.dailyCapacity.usedToday, null, 'usage is unknown when no probe is supplied');
    assert.strictEqual(capacity.activeHours.enforcedByPostingWorker, true, 'posting worker enforces active hours');

    const capacityWithUsage = await service.buildAgentCapacity({
      queue: null,
      usedTodayProbe: async () => 12,
    });
    assert.strictEqual(capacityWithUsage.dailyCapacity.usedToday, 12);
    assert.strictEqual(capacityWithUsage.dailyCapacity.remaining, 48);
    assert.strictEqual(capacityWithUsage.redis.reachable, false, 'queue-less capacity must not claim Redis');

    if (previousToken === undefined) delete process.env.HERMES_INTERNAL_API_TOKEN;
    else process.env.HERMES_INTERNAL_API_TOKEN = previousToken;

    console.log('Hermes agent control plane tests passed');
  } finally {
    fs.rmSync(uploadPath, { force: true });
    await prisma.$disconnect();
    try {
      fs.rmSync(scratchDir, { recursive: true, force: true });
    } catch (cleanupError) {
      // Windows keeps a handle on the SQLite file briefly; the OS temp cleaner
      // owns the leftovers and the test result is already decided above.
      console.warn(`[hermes-agent-api-test] Scratch cleanup skipped: ${(cleanupError as Error).message}`);
    }
  }
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
