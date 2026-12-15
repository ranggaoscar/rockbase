/** Real SQLite + BullMQ, synthetic USB and composer. Requires a fresh, disposable DB and Redis. */
import assert from 'assert/strict';
import { randomUUID } from 'crypto';
import { PrismaClient } from '@prisma/client';
import { setTimeout as sleep } from 'node:timers/promises';

async function until(check: () => Promise<boolean>, label: string, timeout = 8000) {
  const end = Date.now() + timeout;
  while (Date.now() < end) {
    if (await check()) return;
    await sleep(150);
  }
  assert.fail(label);
}

async function main() {
  assert(process.platform === 'win32' && process.env.ROCKBASE_MODE === 'local');
  assert(process.env.DATABASE_URL?.startsWith('file:') && process.env.DATABASE_URL.includes('scratch'));
  assert.equal(process.env.ANDROID_PUBLISH_APPROVED, 'false');
  assert.equal(process.env.REDIS_HOST, '127.0.0.1');
  assert(Number(process.env.REDIS_PORT) > 20000 && process.env.ANDROID_DISPOSABLE_REDIS === 'true');
  const db = new PrismaClient();
  assert.equal(await db.workspace.count(), 0);
  const { androidQueue: queue, enqueueAndroidJob, startAndroidQueueWorker, closeAndroidQueueWorker, androidOrchestrationHealth } = await import('../queue/androidDeviceWorker');
  const { androidScheduler, AndroidScheduler } = await import('../services/AndroidScheduler');
  const { androidRuntime } = await import('../services/AndroidRuntimeService');
  const { androidDevices } = await import('../services/AndroidDeviceService');
  // Simulate a device inspection outlasting a whole scheduler interval.
  let releaseInspection!: () => void;
  const blocked = new Promise<void>(resolve => { releaseInspection = resolve; });
  let inspections = 0;
  androidScheduler.reconcile = async () => { inspections++; await blocked; return 0; };
  try {
    assert.equal((await queue.getWorkers()).length, 0);
    assert.equal((await queue.getJobs()).length, 0);
    const workspace = await db.workspace.create({ data: { name: 'Synthetic fleet' } });
    const markers = new Map<string, string>();
    const fleet: { accountId: string; deviceId: string; type: string; approvedAt: Date }[] = [];
    for (const [index, status] of ['ATTENTION', 'OFFLINE', 'READY', 'READY', 'READY'].entries()) {
      const name = `TEST${index}`;
      markers.set(name, randomUUID());
      const device = await db.androidDevice.create({ data: { name, avdName: `usb-${name}`, kind: 'PHYSICAL', status, persistentMarker: markers.get(name), identityVerifiedAt: new Date() } });
      const account = await db.socialAccount.create({ data: { workspaceId: workspace.id, username: name.toLowerCase(), platform: 'Instagram',
        homeDeviceId: device.id, executionEngine: 'android', androidHealth: index === 3 ? 'LOGIN_REQUIRED' : 'HEALTHY' } });
      fleet.push({ accountId: account.id, deviceId: device.id, type: 'ANDROID_IMAGE_POST', approvedAt: new Date() });
    }
    const old = Array.from({ length: 100 }, (_, i) => ({ ...fleet[i % fleet.length], id: `aaa-older-${i}`,
      createdAt: new Date(Date.now() - 60_000), notBefore: new Date(Date.now() + 3600_000), pace: 'cepat' }));
    await db.androidJob.createMany({ data: old });
    for (const job of old) await enqueueAndroidJob(job.id, 3600_000);
    await db.androidJob.createMany({ data: [
      ...fleet.map((job, i) => ({ ...job, id: `due-${i}` })),
      { ...fleet[2], id: 'paused', status: 'PAUSED' },
      { ...fleet[2], id: 'not-approved', approvedAt: null },
      { ...fleet[2], id: 'crossed', publishBoundaryAt: new Date(0) },
      { ...fleet[2], id: 'future', pace: 'cepat', notBefore: new Date(Date.now() + 3600_000) },
    ] });
    const row = (id: string) => db.androidJob.findUniqueOrThrow({ where: { id } });
    const entered: string[] = [];
    const connected = new Set(['usb-TEST2', 'usb-TEST3', 'usb-TEST4']);
    androidRuntime.resolveSerial = async avd => connected.has(avd) ? avd.slice(4) : null;
    androidRuntime.health = async serial => connected.has(`usb-${serial}`);
    const { androidIdentity } = await import('../services/AndroidIdentityService');
    androidIdentity.setTransport({
      async readMarker(serial) { return markers.get(serial) ?? null; },
      async writeMarker() { throw new Error('unexpected registration'); },
      async appInstalled() { return true; },
    });
    androidDevices.start = androidDevices.stop = async () => { throw new Error('physical phone power action'); };
    const scheduler = new AndroidScheduler(db, androidDevices, androidRuntime, undefined, serial => ({
      async run(id) {
        const job = await row(id);
        const device = await db.androidDevice.findUniqueOrThrow({ where: { id: job.deviceId } });
        assert.equal(device.leaseJobId, id); assert.equal(device.name, serial);
        assert.equal(device.status, 'BUSY'); assert.equal(job.publishBoundaryAt, null);
        entered.push(id);
        await db.androidJob.update({ where: { id }, data: { status: 'NEEDS_ATTENTION', verificationResult: 'TEST_STOP' } });
        return { status: 'NEEDS_ATTENTION' };
      },
    }), undefined, null);
    androidScheduler.run = scheduler.run.bind(scheduler);
    const deliveries = async () => (await queue.getJobs(['waiting', 'active', 'delayed', 'completed', 'failed'])).map(j => j.data.jobId);
    startAndroidQueueWorker();
    await until(async () => (await row('due-2')).verificationResult === 'TEST_STOP' && (await row('due-4')).verificationResult === 'TEST_STOP',
      'healthy phones starved behind 100 existing delayed deliveries', 36_000);
    await until(async () => (await row('due-3')).verificationResult === 'SECURITY_LOGIN_REQUIRED', 'login skip not recorded');
    assert.equal((await row('due-3')).status, 'SKIPPED');
    assert.deepEqual(entered.sort(), ['due-2', 'due-4']);
    const ids = await deliveries();
    assert(!['paused', 'not-approved', 'crossed'].some(id => ids.includes(id)));
    assert.equal(ids.filter(id => id.startsWith('aaa-older-')).length, 100);
    await until(async () => (await queue.getJobs(['delayed'])).some(j => j.data.jobId === 'future' && j.delay > 0),
      'future job was not restored with its delay');
    console.log('PASS 100 existing deliveries, 5 simulated phones, 2 healthy callbacks, 1 login skip; protected rows excluded');
    await until(async () => (await queue.getJobs(['delayed'])).some(j => j.data.jobId === 'due-1'), 'offline phone not deferred');
    await Promise.all([enqueueAndroidJob('due-1'), enqueueAndroidJob('due-1')]);
    assert.equal((await deliveries()).filter(id => id === 'due-1').length, 1, 'one delivery across waits and duplicate enqueue');
    const deferred = (await queue.getJobs(['delayed'])).find(j => j.data.jobId === 'due-1')!;
    assert.equal(deferred.attemptsMade, 0);
    assert.equal((await row('due-1')).attempts, 0);
    console.log('PASS deferred delivery retained without duplicate or retry consumption');
    connected.add('usb-TEST1');
    await deferred.promote(); // Simulate time passing without calling a UI refresh.
    await until(async () => (await row('due-1')).verificationResult === 'TEST_STOP', 'reconnected phone still waiting for a dashboard refresh');
    assert.equal(entered.filter(id => id === 'due-1').length, 1);
    assert.equal((await row('due-0')).status, 'QUEUED');
    assert.equal((await db.androidDevice.findUniqueOrThrow({ where: { id: fleet[0].deviceId } })).status, 'ATTENTION');
    console.log('PASS offline phone automatically resumes on reconnect; held phone stays blocked');
    const device = () => db.androidDevice.findUniqueOrThrow({ where: { id: fleet[4].deviceId } });
    await until(async () => !(await device()).leaseOwner, 'healthy device still leased');
    markers.set('TEST4', randomUUID());
    await db.androidDevice.update({ where: { id: fleet[4].deviceId }, data: { status: 'OFFLINE' } });
    await db.androidJob.create({ data: { ...fleet[4], id: 'swapped' } });
    await enqueueAndroidJob('swapped');
    await until(async () => (await device()).status === 'ATTENTION', 'different phone accepted on reconnect');
    assert((await device()).identityError);
    assert(!entered.includes('swapped'));
    console.log('PASS incorrect device marker blocks the reconnected phone');
    await db.androidJob.create({ data: { ...fleet[2], id: 'lost-later', pace: 'cepat', notBefore: new Date(Date.now() + 3600_000) } });
    await until(async () => (await queue.getJobs(['delayed'])).some(j => j.data.jobId === 'lost-later'),
      'a stuck phone inspection blocked the next delivery sweep', 36_000);
    assert.equal(inspections, 1, 'overlapping device inspections');
    assert.equal((await deliveries()).filter(id => id === 'lost-later').length, 1);
    console.log('PASS periodic delivery repair continues while a device inspection is pending');
    assert.equal(await db.androidJob.count({ where: { publishBoundaryAt: { not: null }, id: { not: 'crossed' } } }), 0);
    assert.equal((await androidOrchestrationHealth()).schedulerHealthy, false);
    releaseInspection();
    await until(async () => (await androidOrchestrationHealth()).healthy, 'health did not recover after inspection');
    console.log('PASS health requires both sweeps; no new Share boundary');
  } finally {
    releaseInspection();
    await closeAndroidQueueWorker();
    await db.$disconnect();
  }
}
main().catch(error => { console.error(error); process.exitCode = 1; });
