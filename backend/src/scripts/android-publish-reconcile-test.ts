/**
 * Read-only re-check of AMBIGUOUS phone posts: scheduler path (lease, phone state, active hours,
 * runner slot, release) and the agent endpoint that asks for one more check.
 * Scratch SQLite in Windows Local Mode only. No phone, queue, Instagram or publication.
 */
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import express from 'express';
import { PrismaClient } from '@prisma/client';
import { resolveActiveWindow } from '../config/pacing';

async function main() {
  assert(process.env.DATABASE_URL?.includes('scratch') && process.env.ROCKBASE_MODE === 'local' && process.platform === 'win32');
  assert.equal(process.env.ANDROID_PUBLISH_APPROVED, 'false');
  const db = new PrismaClient();
  assert.equal(await db.androidJob.count(), 0);
  const token = randomUUID();
  process.env.HERMES_INTERNAL_API_TOKEN = token;
  const deliveries: string[] = [];
  const queuePath = require.resolve('../queue/androidDeviceWorker');
  require.cache[queuePath] = { loaded: true, exports: { enqueueAndroidJob: async (id: string) => { deliveries.push(id); } } } as NodeModule;
  const { androidIdentity } = await import('../services/AndroidIdentityService');
  const { androidRuntime } = await import('../services/AndroidRuntimeService');
  const { AndroidScheduler } = await import('../services/AndroidScheduler');
  const marker = randomUUID();
  androidRuntime.resolveSerial = async () => 'TEST01';
  androidRuntime.health = async () => true;
  androidIdentity.setTransport({ async readMarker() { return marker; }, async writeMarker() { throw Error('no writes'); }, async appInstalled() { return true; } });

  const phone = await db.androidDevice.create({ data: { name: 'QA', kind: 'PHYSICAL', avdName: 'usb-TEST01',
    hardwareSerial: 'TEST01', adbSerial: 'TEST01', status: 'READY', persistentMarker: marker } });
  const workspace = await db.workspace.create({ data: { name: 'QA' } });
  const account = await db.socialAccount.create({ data: { workspaceId: workspace.id, username: 'fixture', platform: 'Instagram',
    homeDeviceId: phone.id, executionEngine: 'android', androidHealth: 'HEALTHY', androidUserId: 999 } });
  const minutes = (m: number) => new Date(Date.now() + m * 60_000);
  const ambiguous = (reconcile?: object) => db.androidJob.create({ data: { accountId: account.id, deviceId: phone.id,
    type: 'ANDROID_IMAGE_POST', status: 'AMBIGUOUS', approvedAt: minutes(-30), publishBoundaryAt: minutes(-12), caption: 'QA',
    mediaPath: 'qa.mp4', result: { postCountBefore: 26, mediaKind: 'REEL', ...(reconcile ? { reconcile } : {}) } } });

  const calls: { slot: number; id: string; device: { status: string; leaseJobId: string | null } }[] = [];
  let answer: 'COMPLETED' | 'AMBIGUOUS' = 'COMPLETED';
  const scheduler = new AndroidScheduler(db, undefined, undefined, undefined, (_serial, slot = 0) => ({
    async run() { throw new Error('an ambiguous post must never be run again'); },
    async reconcile(id: string) {
      const device = await db.androidDevice.findUniqueOrThrow({ where: { id: phone.id } });
      calls.push({ slot, id, device: { status: device.status, leaseJobId: device.leaseJobId } });
      if (answer === 'COMPLETED') {
        await db.androidJob.update({ where: { id }, data: { status: 'COMPLETED', verificationResult: 'RECONCILED' } });
        return { status: 'COMPLETED' };
      }
      const next = { dueAt: minutes(30).toISOString(), attempts: 1, limit: 3 };
      return { status: 'AMBIGUOUS', reason: 'not yet', result: { reconcile: next } };
    },
  }));

  // Not due: the phone is untouched and the delivery sleeps until the due time.
  const early = await ambiguous({ dueAt: minutes(10).toISOString(), attempts: 0, limit: 3 });
  const wait = await scheduler.run(early.id);
  assert.equal(wait.status, 'WAITING'); assert.ok(wait.retryAt && Math.abs(+wait.retryAt - +minutes(10)) < 5000);
  // Without a pending re-check an ambiguous post stays skipped, exactly as before.
  const legacy = await ambiguous();
  assert.equal((await scheduler.run(legacy.id)).status, 'SKIPPED');
  const due = await ambiguous({ dueAt: minutes(-1).toISOString(), attempts: 0, limit: 3 });
  if (!resolveActiveWindow(new Date()).within) {
    assert.equal((await scheduler.run(due.id)).status, 'WAITING');
    assert.equal(calls.length, 0);
    console.log('PASS re-check waits for 08:00-22:00 WIB (run inside active hours for the device path)');
  } else {
    await db.androidDevice.update({ where: { id: phone.id }, data: { status: 'ATTENTION', lastError: 'operator check' } });
    assert.equal((await scheduler.run(due.id)).status, 'WAITING');
    await db.androidDevice.update({ where: { id: phone.id }, data: { status: 'READY', lastError: null } });
    await db.androidDevice.update({ where: { id: phone.id }, data: { leaseOwner: 'other', leaseJobId: 'other', leaseExpiresAt: minutes(5) } });
    assert.equal((await scheduler.run(due.id)).status, 'WAITING');
    await db.androidDevice.update({ where: { id: phone.id }, data: { leaseOwner: null, leaseJobId: null, leaseExpiresAt: null } });
    assert.equal(calls.length, 0, 'no phone access while busy elsewhere or in ATTENTION');
    assert.equal((await scheduler.run(due.id)).status, 'COMPLETED');
    assert.deepEqual(calls, [{ slot: 999, id: due.id, device: { status: 'BUSY', leaseJobId: due.id } }]);
    answer = 'AMBIGUOUS';
    const miss = await ambiguous({ dueAt: minutes(-1).toISOString(), attempts: 0, limit: 3 });
    const again = await scheduler.run(miss.id);
    assert.equal(again.status, 'WAITING'); assert.ok(again.retryAt && +again.retryAt > Date.now() + 25 * 60_000);
    const device = await db.androidDevice.findUniqueOrThrow({ where: { id: phone.id } });
    assert.equal(device.status, 'READY'); assert.equal(device.leaseOwner, null);
    console.log('PASS re-check: due time, ATTENTION and busy phone wait; own slot under lease; phone released');
  }

  const app = express();
  app.use(express.json(), (await import('../routes/hermesPhoneRoutes')).default);
  const server = app.listen(0, '127.0.0.1');
  try {
    await new Promise<void>(resolve => server.once('listening', resolve));
    const address = server.address(); assert(address && typeof address === 'object');
    const post = (id: string, auth = true) => fetch(`http://127.0.0.1:${address.port}/phone-posts/${id}/reconcile`, {
      method: 'POST', headers: { 'Content-Type': 'application/json', ...(auth ? { Authorization: `Bearer ${token}` } : {}) }, body: '{}' });
    assert.equal((await post(legacy.id, false)).status, 401);
    assert.equal((await post('missing')).status, 404);
    const queued = await db.androidJob.create({ data: { accountId: account.id, deviceId: phone.id, type: 'ANDROID_IMAGE_POST', status: 'QUEUED', approvedAt: new Date() } });
    assert.equal((await post(queued.id)).status, 409);
    deliveries.length = 0;
    const armed = await post(legacy.id);
    assert.equal(armed.status, 202);
    const body = await armed.json() as any;
    assert.deepEqual([body.job.reconcile.state, body.job.reconcile.attempts, body.job.reconcile.limit], ['pending', 0, 1]);
    assert.equal(body.job.result.postCountBefore, 26, 'the stored evidence is kept');
    assert.deepEqual(deliveries, [legacy.id]);
    const spent = await ambiguous({ dueAt: minutes(-60).toISOString(), attempts: 3, limit: 3, detail: 'not confirmed' });
    const rearmed = await (await post(spent.id)).json() as any;
    assert.deepEqual([rearmed.job.reconcile.state, rearmed.job.reconcile.attempts, rearmed.job.reconcile.limit], ['pending', 3, 4]);
    console.log('PASS agent re-check request: only crossed AMBIGUOUS posts, one more attempt, delivery queued');
  } finally { server.close(); await db.$disconnect(); }
}
main().then(() => process.exit(0)).catch(e => { console.error(e); process.exit(1); });
