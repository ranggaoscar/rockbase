import assert from 'assert/strict';
import express from 'express';
import { PrismaClient } from '@prisma/client';
import { authenticateToken } from '../middleware/auth';
import accountRoutes from '../routes/accountRoutes';
import { androidRuntime } from '../services/AndroidRuntimeService';
import { androidIdentity } from '../services/AndroidIdentityService';
import { AdbInstagramUiAdapter } from '../services/instagram/AdbInstagramUiAdapter';
import { randomUUID } from 'crypto';
import { androidDevices } from '../services/AndroidDeviceService';
import { androidScheduler } from '../services/AndroidScheduler';

async function main() {
  if (process.env.ROCKBASE_MODE !== 'local' || !process.env.DATABASE_URL?.includes('scratch')) throw new Error('Local Mode + scratch DB required');
  const prisma = new PrismaClient();
  const workspace = await prisma.workspace.create({ data: { name: 'Account binding test workspace' } });
  const device = await prisma.androidDevice.create({ data: { name: 'test-binding-device', avdName: 'test-binding-avd' } });
  const account = await prisma.socialAccount.create({ data: { workspaceId: workspace.id, platform: 'Instagram', username: 'synthetic-binding', cookies: 'opaque-preserved-cookie-test' } });
  const app = express(); app.use(express.json()); app.use(authenticateToken); app.use('/api/accounts', accountRoutes);
  const server = app.listen(0, '127.0.0.1');
  try {
    await new Promise<void>(resolve => server.once('listening', resolve));
    const address = server.address(); if (!address || typeof address === 'string') throw new Error('Listener failed');
    const base = `http://127.0.0.1:${address.port}/api/accounts/${account.id}`;
    const patch = async (data: object) => fetch(base, { method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(data) });
    assert.equal((await patch({ executionEngine: 'android' })).status, 400);
    const assigned = await patch({ executionEngine: 'android', homeDeviceId: device.id });
    assert.equal(assigned.status, 200, await assigned.text().then(value => value.slice(0, 200)));
    const updated = await prisma.socialAccount.findUniqueOrThrow({ where: { id: account.id } });
    assert.equal(updated.cookies, 'opaque-preserved-cookie-test');
    assert.equal(updated.homeDeviceId, device.id);
    assert.equal(updated.executionEngine, 'android');
    const publicAccount = await fetch(base);
    const payload = (await publicAccount.json() as any).account;
    assert.equal(payload.executionEngine, 'android');
    assert.equal(payload.androidHealth, 'NEEDS_ATTENTION');
    assert.equal(payload.cookies, undefined);
    const blocked = await patch({ androidHealth: 'NEEDS_ATTENTION', androidHealthReason: 'operator review' });
    assert.equal(blocked.status, 200);
    await assert.rejects(() => androidScheduler.submit(account.id), /NEEDS_ATTENTION/);
    assert.equal((await patch({ androidHealth: 'HEALTHY' })).status, 409);
    // Synthetic scratch-only identity fixture. No Instagram account is involved.
    await prisma.socialAccount.update({ where: { id: account.id }, data: { androidLastVerifiedAt: new Date(), androidVerifiedUsername: 'synthetic-binding' } });
    assert.equal((await patch({ androidHealth: 'HEALTHY' })).status, 200);
    const pending = await androidScheduler.submit(account.id);
    assert.equal((await patch({ executionEngine: 'chromium', homeDeviceId: null })).status, 409);
    await prisma.androidJob.update({ where: { id: pending.id }, data: { status: 'SKIPPED' } });
    await prisma.androidDevice.update({ where: { id: device.id }, data: { kind: 'PHYSICAL', status: 'READY' } });
    await prisma.socialAccount.update({ where: { id: account.id }, data: {
      username: 'fixture.login', androidUserId: 999, androidHealth: 'LOGIN_REQUIRED', androidLastVerifiedAt: null, androidVerifiedUsername: null } });
    const adapter = AdbInstagramUiAdapter.prototype;
    const original = [androidRuntime.health, androidIdentity.appInstalled, adapter.hasClearProfile, androidRuntime.resolveSerial, androidIdentity.verifyGuest, adapter.ensureInstagramForeground,
      adapter.detectSecurityState, adapter.readActiveUsername] as const;
    try {
      androidRuntime.resolveSerial = async () => 'fixture';
      androidIdentity.verifyGuest = async () => ({ ok: true, state: 'VERIFIED', detail: 'fixture' });
      const hold = '[IG_LOGOUT:999] Instagram (Dual app): tutup pemberitahuan logout @fixture.login';
      await prisma.androidDevice.update({ where: { id: device.id }, data: {
        avdName: 'usb-TEST1234', persistentMarker: randomUUID(), status: 'ATTENTION', lastError: hold } });
      androidRuntime.health = async () => true;
      androidIdentity.appInstalled = async () => true;
      let clear = false;
      adapter.hasClearProfile = async function () {
        assert.equal((this as any).transport.userId, 999);
        return clear;
      };
      await assert.rejects(androidDevices.refresh(device.id, true), /Instagram hold/);
      await assert.rejects(androidDevices.refresh(device.id, true, hold + ' stale'), /Instagram hold/);
      await assert.rejects(androidDevices.refresh(device.id, true, hold), /active Instagram profile/);
      assert.equal((await prisma.androidDevice.findUniqueOrThrow({ where: { id: device.id } })).status, 'ATTENTION');
      clear = true;
      assert.equal((await androidDevices.refresh(device.id, true, hold)).status, 'READY');
      assert.equal((await prisma.socialAccount.findUniqueOrThrow({ where: { id: account.id } })).androidHealth, 'LOGIN_REQUIRED');
      const reelHold = '[IG_REEL:999] Periksa Reel';
      await prisma.androidDevice.update({ where: { id: device.id }, data: { status: 'ATTENTION', lastError: reelHold } });
      await assert.rejects(androidDevices.refresh(device.id, true, hold), /Instagram hold/);
      clear = false;
      await assert.rejects(androidDevices.refresh(device.id, true, reelHold), /active Instagram profile/);
      clear = true;
      assert.equal((await androidDevices.refresh(device.id, true, reelHold)).status, 'READY');
      console.log('PASS phone check requires current logout/Reel hold and clear slot; account stays blocked');
      let slot = -1;
      adapter.ensureInstagramForeground = async function () { slot = (this as any).transport.userId; };
      adapter.detectSecurityState = async () => 'OK';
      adapter.readActiveUsername = async () => 'other.user';
      const verify = () => fetch(base + '/android/verify-identity', { method: 'POST' });
      assert.equal((await verify()).status, 409);
      assert.equal(slot, 999);
      assert.equal((await prisma.socialAccount.findUniqueOrThrow({ where: { id: account.id } })).androidHealth, 'LOGIN_REQUIRED');
      adapter.readActiveUsername = async () => 'fixture.login';
      assert.equal((await verify()).status, 200);
      assert.equal((await prisma.socialAccount.findUniqueOrThrow({ where: { id: account.id } })).androidHealth, 'HEALTHY');
      assert.equal(await prisma.androidAppAccount.count({ where: { deviceId: device.id, androidUserId: 999, missingSince: null, username: 'fixture.login' } }), 1);
      assert.equal((await prisma.androidJob.findUniqueOrThrow({ where: { id: pending.id } })).status, 'SKIPPED');
      console.log('PASS manual recovery: strict slot, wrong identity retains flag, exact match repairs inventory without replay');
    } finally {
      [androidRuntime.health, androidIdentity.appInstalled, adapter.hasClearProfile, androidRuntime.resolveSerial, androidIdentity.verifyGuest, adapter.ensureInstagramForeground,
        adapter.detectSecurityState, adapter.readActiveUsername] = original;
    }
    assert.equal((await patch({ executionEngine: 'chromium', homeDeviceId: null })).status, 200);
    assert.equal((await prisma.socialAccount.findUniqueOrThrow({ where: { id: account.id } })).cookies, 'opaque-preserved-cookie-test');
    console.log('PASS binding API: invalid rejected, Android home bound, public health exposed, attention blocks, pending switch blocked, cookies preserved');
  } finally {
    server.close();
    await prisma.androidJob.deleteMany({ where: { accountId: account.id } });
    await prisma.socialAccount.delete({ where: { id: account.id } });
    await prisma.androidDevice.delete({ where: { id: device.id } });
    await prisma.workspace.delete({ where: { id: workspace.id } });
    await prisma.$disconnect();
  }
}
main().catch(error => { console.error(error); process.exitCode = 1 });
