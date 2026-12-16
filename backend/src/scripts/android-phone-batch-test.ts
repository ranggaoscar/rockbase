/** Windows local-mode contract test. Run only on a disposable, migrated scratch SQLite DB.
 * Child processes share the database, not module state. No real queue, phone, or social traffic.
 */
import assert from 'assert/strict';
import { execFileSync } from 'child_process';
import { randomUUID } from 'crypto';
import express from 'express';
import { promises as fs } from 'fs';
import os from 'os';
import path from 'path';
import { PrismaClient } from '@prisma/client';

async function main() {
  assert(process.platform === 'win32' && process.env.ROCKBASE_MODE === 'local');
  assert(process.env.DATABASE_URL?.startsWith('file:') && process.env.DATABASE_URL.includes('scratch'));
  assert.equal(process.env.ANDROID_PUBLISH_APPROVED, 'false');
  const phase = process.argv[2];
  if (!phase) {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'rb-phone-batch-'));
    try {
      await fs.mkdir(path.join(root, 'uploads'));
      await fs.writeFile(path.join(root, 'uploads', 'qa.jpg'), Buffer.concat([Buffer.from([255,216,255]), Buffer.alloc(128)]));
      for (const stage of ['pause', 'restart']) execFileSync(process.execPath,
        ['-r', require.resolve('ts-node/register/transpile-only'), __filename, stage, root], { stdio: 'inherit' });
    } finally { await fs.rm(root, { recursive: true, force: true }); }
    return;
  }
  const db = new PrismaClient();
  const token = randomUUID();
  process.env.HERMES_INTERNAL_API_TOKEN = token;
  const deliveries: string[] = [];
  const queuePath = require.resolve('../queue/androidDeviceWorker');
  require.cache[queuePath] = { loaded: true, exports: { enqueueAndroidJob: async (id: string) => { deliveries.push(id); } } } as NodeModule;
  process.chdir(process.argv[3]);
  const app = express();
  app.use(express.json(), (await import('../routes/hermesPhoneRoutes')).default);
  const deviceRoutes = (await import('../routes/androidDeviceRoutes')).default;
  app.use('/denied', deviceRoutes);
  app.use('/devices', (await import('../middleware/auth')).authenticateToken, deviceRoutes);
  const server = app.listen(0, '127.0.0.1');
  await new Promise<void>(resolve => server.once('listening', resolve));
  const address = server.address();
  assert(address && typeof address !== 'string');
  const url = `http://127.0.0.1:${address.port}`;
  async function request(route: string, body?: object, code = 200) {
    const res = await fetch(url + route, { method: body ? 'POST' : 'GET', headers: {
      Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' }, body: body ? JSON.stringify(body) : undefined });
    assert.equal(res.status, code);
    return await res.json() as any;
  }
  const batchKey = 'scratch-pause-restart';
  const target = `/phone-batches/${batchKey}`;
  try {
    if (phase === 'pause') {
      assert.equal(await db.androidJob.count(), 0, 'empty scratch database required');
      const workspace = await db.workspace.create({ data: { name: 'QA' } });
      const device = await db.androidDevice.create({ data: { name: 'QA', avdName: 'usb-TEST1234', kind: 'PHYSICAL', status: 'READY' } });
      const posts = [];
      for (let i = 0; i < 5; i++) {
        const username = `qa_${i}`;
        const account = await db.socialAccount.create({ data: { workspaceId: workspace.id, username, platform: 'Instagram',
          homeDeviceId: device.id, executionEngine: 'android', androidHealth: 'HEALTHY', androidUserId: 0 } });
        await db.androidAppAccount.create({ data: { deviceId: device.id, username, androidUserId: 0 } });
        posts.push({ accountId: account.id, caption: username, media: '/uploads/qa.jpg' });
      }
      posts[4].media = '/uploads/missing.jpg';
      const payload = { batchKey, posts, shuffle: false };
      await request('/phone-posts/batch', payload, 400);
      assert.equal(await db.androidJob.count(), 0);
      const created = await request('/phone-posts/batch', { ...payload, allowPartial: true }, 202);
      assert.equal(created.counts.QUEUED, 4);
      assert.equal(created.rejected[0].index, 4);
      const [running, ready, uncertain] = created.plan;
      await db.androidJob.update({ where: { id: running.jobId }, data: { status: 'RUNNING' } });
      await db.androidJob.update({ where: { id: ready.jobId }, data: { status: 'READY_TO_PUBLISH' } });
      await db.androidJob.update({ where: { id: uncertain.jobId }, data: { status: 'AMBIGUOUS', publishBoundaryAt: new Date() } });
      const denied = await fetch(url + target + '/pause', { method: 'POST' });
      assert.equal(denied.status, 401);
      const paused = await request(target + '/pause', {});
      assert.deepEqual(paused.counts, { NEEDS_ATTENTION: 2, AMBIGUOUS: 1, PAUSED: 1 });
      assert.equal(paused.plan[2].publishedAt, null);
      assert.ok(paused.plan[2].publishBoundaryAt);
      assert.equal(deliveries.length, 4);
      console.log('PASS authenticated pause, atomic/partial admission and pre/post-boundary separation');
    } else {
      const state = await request(target);
      assert.equal(state.counts.PAUSED, 1);
      assert.equal(state.rejected[0].index, 4);
      const { AndroidScheduler } = await import('../services/AndroidScheduler');
      const scheduler = new AndroidScheduler(db);
      assert.equal((await scheduler.run(state.plan[3].jobId)).status, 'SKIPPED');
      assert.equal((await request(target)).counts.PAUSED, 1);
      for (let i = 0; i < 2; i++) {
        const resumed = await request(target + '/resume', {});
        assert.deepEqual(resumed.counts, { NEEDS_ATTENTION: 2, AMBIGUOUS: 1, QUEUED: 1 });
      }
      assert.equal(deliveries.length, 0);
      assert.equal(await db.androidJob.count(), 4);
      console.log('PASS new Node process: pause survives restart, stale delivery ignored, resume only queued work');
      const [expired, good] = state.plan;
      await db.socialAccount.update({ where: { id: expired.accountId }, data: { androidHealth: 'LOGIN_REQUIRED' } });
      const posts = [expired, good].map(({ accountId, username }) => ({ accountId, caption: username, media: '/uploads/qa.jpg' }));
      const mix = { batchKey: 'scratch-relogin', posts };
      const result = await request('/phone-posts/batch', mix, 202);
      assert.deepEqual(result.counts, { SKIPPED: 1, QUEUED: 1 });
      const skip = result.plan.find((item: any) => item.accountId === expired.accountId);
      assert.equal(skip.verificationResult, 'SECURITY_LOGIN_REQUIRED');
      assert.equal(skip.plannedStartWib, null);
      assert.equal(deliveries.length, 1);
      assert(!deliveries.includes(skip.jobId));
      const monitor = '/devices/campaigns';
      await request('/denied/campaigns', undefined, 403);
      await request(monitor + '?key=invalid!', undefined, 400);
      await request(monitor + '?key=not-existing', undefined, 404);
      const live = await request(monitor + '?key=' + mix.batchKey);
      assert.equal(live.batches.length, 2);
      assert.equal(live.selected.key, mix.batchKey);
      assert.equal(live.selected.plan.length, 2);
      const login = live.selected.plan.find((item: any) => item.jobId === skip.jobId);
      assert.equal(login.loginRequired, true);
      assert.equal(login.phone, 'QA'); assert.equal(login.slot, 'Utama');
      assert.equal(login.verificationResult, 'SECURITY_LOGIN_REQUIRED');
      assert(!/mediaPath|caption|persistentMarker|evidencePath|cookies|adbSerial/.test(JSON.stringify(live)));
      const first = (await request(monitor + '?key=' + batchKey)).selected;
      assert.equal(first.rejectedCount, 1);
      assert.equal(first.plan.filter((j: any) => j.status === 'AMBIGUOUS').length, 1);
      console.log('PASS admin monitor: current login flag, separate rejected items and protected fields');
      const single = await request('/phone-posts', { ...posts[0], idempotencyKey: 'scratch-relogin-single' }, 202);
      assert.equal(single.job.status, 'SKIPPED');
      await db.socialAccount.update({ where: { id: expired.accountId }, data: { androidHealth: 'HEALTHY' } });
      assert.deepEqual((await request('/phone-posts/batch', mix)).counts, result.counts);
      assert.equal(deliveries.length, 1);
      console.log('PASS expired account skipped without enqueue or blocking peers; replay stable');
      const control = monitor + '/' + batchKey;
      await request('/denied/campaigns/' + batchKey + '/pause', {}, 403);
      await request(control + '/pause', {}, 400);
      const paused = (await request(control + '/pause', { confirm: 'pause' })).selected;
      assert.equal(paused.resumable, 1);
      assert.equal((await request(target)).counts.PAUSED, 1);
      await request(control + '/resume', { confirm: 'resume', revision: 'outdated' }, 409);
      assert.equal((await request(target)).counts.PAUSED, 1);
      const confirm = { confirm: 'resume', revision: paused.revision };
      const resumed = (await request(control + '/resume', confirm)).selected;
      assert.equal(resumed.resumable, 0);
      await request(control + '/resume', confirm, 409);
      assert.deepEqual((await request(target)).counts, { NEEDS_ATTENTION: 2, AMBIGUOUS: 1, QUEUED: 1 });
      const other = (await request(monitor + '?key=' + mix.batchKey)).selected.plan;
      assert.equal(other.find((j: any) => j.jobId === skip.jobId).loginRequired, false);
      assert.equal(other.find((j: any) => j.jobId === skip.jobId).status, 'SKIPPED');
      assert.equal(other.filter((j: any) => j.status === 'QUEUED').length, 1);
      assert.equal(deliveries.length, 1);
      console.log('PASS scoped pause/resume, stale confirmation rejected, skipped and uncertain remain terminal');
      await db.androidAppAccount.updateMany({ where: { username: expired.username }, data: { missingSince: new Date() } });
      const missing = await request('/phone-posts/batch', { ...mix, batchKey: 'scratch-missing' }, 202);
      assert.deepEqual(missing.counts, { SKIPPED: 1, QUEUED: 1 });
      assert.equal(missing.plan.find((i: any) => i.accountId === expired.accountId).verificationResult, 'ACCOUNT_MISSING');
      assert.equal(deliveries.length, 2);
      assert.equal((await db.socialAccount.findUniqueOrThrow({ where: { id: expired.accountId } })).androidHealth, 'HEALTHY');
      console.log('PASS missing from scan skipped separately, no false logout');
      const clip = path.resolve('uploads', 'qa.mp4');
      await fs.copyFile(path.resolve('uploads', 'qa.jpg'), clip);
      const mixed = { batchKey: 'scratch-photo-and-reel', posts: [posts[0], { ...posts[1], media: '/uploads/qa.mp4' }] };
      await request('/phone-posts/batch', mixed, 400);
      assert.equal(deliveries.length, 2, 'a renamed JPEG must not admit the batch');
      await fs.writeFile(clip, Buffer.concat([Buffer.from('000000186674797069736f6d', 'hex'), Buffer.alloc(128)]));
      await request('/phone-posts/batch', mixed, 400);
      execFileSync('ffmpeg', ['-loglevel', 'error', '-y', '-f', 'lavfi', '-i', 'color=black:s=180x320:d=2', '-c:v', 'libx264', clip]);
      const mixedPlan = await request('/phone-posts/batch', mixed, 202);
      assert.deepEqual(mixedPlan.counts, { SKIPPED: 1, QUEUED: 1 });
      assert.equal(mixedPlan.plan.find((i: any) => i.accountId === good.accountId).mediaKind, 'REEL');
      assert.equal(mixedPlan.plan.find((i: any) => i.accountId === expired.accountId).mediaKind, 'PHOTO');
      assert(mixedPlan.warnings.some((warning: string) => warning.includes('preparation-only')));
      assert.equal((await request('/phone-posts/batch', mixed)).reused, true);
      assert.equal(deliveries.length, 3);
      console.log('PASS mixed: invalid MP4 rejected, photo skipped, Reel queued once');
      const opted = { ...mixed.posts[1], idempotencyKey: 'qa_reel_single', reelPublish: 'disable_meta_ai' };
      delete process.env.ANDROID_REEL_PUBLISH_MODE;
      await request('/phone-posts', opted, 409);
      process.env.ANDROID_REEL_PUBLISH_MODE = 'disable_meta_ai';
      await request('/phone-posts', opted, 409);
      process.env.ANDROID_PUBLISH_APPROVED = 'true'; // fake queue, never a worker
      try {
        await request('/phone-posts', { ...opted, reelPublish: 'allow_meta_ai' }, 409);
        await request('/phone-posts', { ...opted, reelPublish: true }, 400);
        await request('/phone-posts', { ...opted, media: '/uploads/qa.jpg' }, 400);
        const single = await request('/phone-posts', opted, 202);
        assert.equal((await request(`/phone-posts/${single.job.id}`)).job.reelPublish, opted.reelPublish);
        assert.equal((await request('/phone-posts', opted)).reused, true);
        await request('/phone-posts', { ...opted, reelPublish: undefined }, 409);
        const allowed = { batchKey: 'scratch-reel-opt-in', posts: [opted] };
        await request('/phone-posts/batch', { ...allowed, posts: [{ ...opted, reelPublish: 'oops' }] }, 400);
        const plan = await request('/phone-posts/batch', allowed, 202);
        assert.equal(plan.plan[0].reelPublish, opted.reelPublish);
        assert.equal(plan.reelPublishMode, opted.reelPublish);
        assert.equal((await request('/devices/campaigns?key=' + allowed.batchKey)).selected.plan[0].reelPublish, opted.reelPublish);
        assert.equal((await request('/phone-posts/batch', allowed)).reused, true);
        await request('/phone-posts/batch', { ...allowed, posts: [mixed.posts[1]] }, 409);
        await request('/phone-posts/batch', { ...mixed, posts: [mixed.posts[0], opted] }, 409);
        assert.equal(deliveries.length, 5);
        console.log('PASS Reel opt-in: explicit matching mode, readback, no replay upgrades');
      } finally { process.env.ANDROID_PUBLISH_APPROVED = 'false'; delete process.env.ANDROID_REEL_PUBLISH_MODE; }
      // A phone video as it comes off the camera: stored sideways, MOV, GPS tag. Prepared once.
      execFileSync('ffmpeg', ['-v', 'error', '-y', '-f', 'lavfi', '-i', 'color=gray:s=360x640:r=30:d=2', '-f', 'lavfi', '-i', 'sine=d=2',
        '-vf', 'transpose=1', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-shortest', path.resolve('uploads', 'stored.mp4')]);
      execFileSync('ffmpeg', ['-v', 'error', '-y', '-display_rotation', '90', '-i', path.resolve('uploads', 'stored.mp4'), '-c', 'copy',
        '-metadata', 'location=+01.2345+101.2345/', '-f', 'mov', path.resolve('uploads', 'camera.mov')]);
      const prepared = await request('/phone-media/prepare', { media: '/uploads/camera.mov' });
      assert.deepEqual([prepared.changed, prepared.mediaKind, prepared.output.width, prepared.output.height], [true, 'REEL', 1080, 1920]);
      assert.ok(prepared.adjustments.includes('rotated') && prepared.adjustments.includes('location-removed'), prepared.adjustments.join());
      assert.match(prepared.media, /^\/uploads\/reel-[0-9a-f]{24}\.mp4$/);
      assert.deepEqual(await request('/phone-media/prepare', { media: '/uploads/camera.mov' }), prepared, 'same answer every time');
      const photo = await request('/phone-media/prepare', { media: '/uploads/qa.jpg' });
      assert.deepEqual([photo.changed, photo.mediaKind, photo.media], [false, 'PHOTO', '/uploads/qa.jpg']);
      for (const media of ['/uploads/../qa.jpg', '/uploads/missing.mov', 'C:/qa.mov', '/uploads/qa.webm']) await request('/phone-media/prepare', { media }, 400);
      const fromCamera = { accountId: good.accountId, caption: 'Slab dari kamera', media: '/uploads/camera.mov', idempotencyKey: 'qa_camera_clip' };
      const queued = await request('/phone-posts', fromCamera, 202);
      assert.deepEqual(queued.mediaPrepared, { from: '/uploads/camera.mov', media: prepared.media, adjustments: prepared.adjustments });
      const row = await db.androidJob.findUniqueOrThrow({ where: { id: queued.job.id } });
      assert.deepEqual([path.basename(row.mediaPath!), row.mediaSha256], [prepared.media.slice('/uploads/'.length), prepared.sha256], 'the prepared copy is queued');
      assert.equal((await request('/phone-posts', fromCamera)).reused, true, 'replay of the camera file matches the queued copy');
      const direct = await request('/phone-posts', { ...fromCamera, media: prepared.media, idempotencyKey: 'qa_prepared_clip' }, 202);
      assert.equal(direct.mediaPrepared, null);
      assert.equal((await db.androidJob.findUniqueOrThrow({ where: { id: direct.job.id } })).mediaSha256, prepared.sha256);
      assert.equal(deliveries.length, 7);
      console.log('PASS phone video: prepare endpoint and automatic preparation queue the same Reel-ready copy; replay stable');
    }
  } finally { server.close(); await db.$disconnect(); }
}
main().catch(error => { console.error(error); process.exitCode = 1; });