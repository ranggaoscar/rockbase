import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import express from 'express';
import { PrismaClient } from '@prisma/client';
import { authenticateToken } from '../middleware/auth';
import deviceRoutes from '../routes/androidDeviceRoutes';

async function main() {
  assert(process.env.DATABASE_URL?.includes('scratch') && process.env.ROCKBASE_MODE === 'local');
  assert.equal(process.env.ANDROID_PUBLISH_APPROVED, 'false');
  const db = new PrismaClient();
  assert.equal(await db.androidDevice.count(), 0);
  const phone = await db.androidDevice.create({ data: { name: 'QA', kind: 'PHYSICAL', avdName: 'usb-TEST01',
    hardwareSerial: 'TEST01', adbSerial: 'TEST01', status: 'READY', persistentMarker: randomUUID() } });
  const app = express(); app.use(express.json(), authenticateToken, deviceRoutes);
  const server = app.listen(0, '127.0.0.1');
  try {
    await new Promise<void>(resolve => server.once('listening', resolve));
    const addr = server.address(); assert(addr && typeof addr === 'object');
    const post = (enabled: unknown, id = phone.id) => fetch(`http://127.0.0.1:${addr.port}/${id}/screen-off`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ enabled }),
    });
    assert.equal((await post('false')).status, 400);
    assert.equal((await post(true, 'missing')).status, 404);
    const avd = await db.androidDevice.create({ data: { name: 'AVD', avdName: 'QA' } });
    assert.equal((await post(true, avd.id)).status, 409);
    await db.androidDevice.update({ where: { id: phone.id }, data: { leaseOwner: 'other' } });
    assert.equal((await post(true)).status, 409);
    console.log('PASS input, physical only, lease exclusion');
    await db.androidDevice.update({ where: { id: phone.id }, data: { leaseOwner: null } });
    const { androidIdentity } = await import('../services/AndroidIdentityService');
    const { androidRuntime } = await import('../services/AndroidRuntimeService');
    androidRuntime.resolveSerial = async () => 'TEST01';
    androidRuntime.health = async () => true;
    let marker: string = randomUUID();
    androidIdentity.setTransport({ async readMarker() { return marker; }, async writeMarker() { throw Error(); }, async appInstalled() { return true; } });
    const mismatch = await post(true);
    assert.match((await mismatch.json() as any).error, /identitas/i);
    marker = phone.persistentMarker!;
    const { phoneScreenOff } = await import('../services/PhoneScreenOff');
    const events: string[] = [];
    phoneScreenOff.start = async () => { throw new Error('unsupported'); };
    assert.equal((await post(true)).status, 409);
    assert.equal(await phoneScreenOff.enabled(phone), false);
    phoneScreenOff.start = async serial => {
      events.push(`off:${serial}`);
      return async () => { events.push('on'); };
    };
    assert.equal((await post(true)).status, 200);
    assert.deepEqual(events, ['off:TEST01', 'on']);
    assert.equal(await phoneScreenOff.enabled(phone), true);
    assert.equal(await phoneScreenOff.enabled({ ...phone, persistentMarker: randomUUID() }), false);
    const { AndroidScheduler } = await import('../services/AndroidScheduler');
    const workspace = await db.workspace.create({ data: { name: 'QA' } });
    const account = await db.socialAccount.create({ data: { workspaceId: workspace.id, username: 'fixture', platform: 'Instagram',
      homeDeviceId: phone.id, executionEngine: 'android', androidHealth: 'HEALTHY' } });
    const job = () => db.androidJob.create({ data: { accountId: account.id, deviceId: phone.id, type: 'ANDROID_IMAGE_POST', approvedAt: new Date() } });
    const scheduler = new AndroidScheduler(db, undefined, undefined, undefined, () => ({ async run(id) {
      events.push('job');
      await db.androidJob.update({ where: { id }, data: { status: 'COMPLETED' } });
      return { status: 'COMPLETED' };
    } }));
    events.length = 0;
    try {
      assert.equal((await scheduler.run((await job()).id)).status, 'COMPLETED');
      assert.deepEqual(events, ['off:TEST01', 'job', 'on']);
      events.length = 0;
      phoneScreenOff.start = async () => { throw new Error('locked'); };
      const locked = await job();
      assert.equal((await scheduler.run(locked.id)).status, 'NEEDS_ATTENTION');
      assert.deepEqual(events, []);
      assert.equal((await db.androidJob.findUniqueOrThrow({ where: { id: locked.id } })).publishBoundaryAt, null);
      phoneScreenOff.start = async () => async () => { throw new Error('restore failed'); };
      const done = await job();
      assert.equal((await scheduler.run(done.id)).status, 'COMPLETED');
      assert.equal((await db.androidJob.findUniqueOrThrow({ where: { id: done.id } })).status, 'COMPLETED');
      const after = await db.androidDevice.findUniqueOrThrow({ where: { id: phone.id } });
      assert.equal(after.leaseOwner, null); assert.equal(after.status, 'ATTENTION');
      console.log('PASS scheduled job, fail closed, cleanup without duplicate');
    } finally {
      await db.androidDevice.update({ where: { id: phone.id }, data: { status: 'READY' } });
      assert.equal((await post(false)).status, 200);
    }
    assert.equal(await phoneScreenOff.enabled(phone), false);
    console.log('PASS identity, trial, restore, persisted opt-in, disable');
  } finally { server.close(); await db.$disconnect(); }
}
main().then(() => process.exit(0)).catch(e => { console.error(e); process.exit(1); });
