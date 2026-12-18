/**
 * Mapping scanned phone accounts onto RockBase accounts (scratch DB only).
 *   DATABASE_URL=file:<scratch>/x.db npx ts-node --transpile-only src/scripts/android-account-mapping-test.ts
 */
import assert from 'assert';
import { PrismaClient } from '@prisma/client';
import { AccountMappingService } from '../services/AccountMappingService';
import { AccountScanService } from '../services/AccountScanService';
import { androidRuntime } from '../services/AndroidRuntimeService';
import { AdbInstagramUiAdapter } from '../services/instagram/AdbInstagramUiAdapter';
import { InstagramAccountScanner } from '../services/instagram/InstagramAccountScanner';

async function main() {
  assert.ok(process.env.DATABASE_URL?.includes('scratch'), 'Refuse real database');
  const prisma = new PrismaClient();
  const ws = await prisma.workspace.upsert({ where: { id: 'workspace-default' }, update: {}, create: { id: 'workspace-default', name: 'Default' } as any });
  const phone = await prisma.androidDevice.create({ data: { name: 'HP-T', avdName: 'usb-test0001', kind: 'PHYSICAL', hardwareSerial: 'test0001', status: 'READY' } });
  const other = await prisma.androidDevice.create({ data: { name: 'HP-O', avdName: 'usb-test0002', kind: 'PHYSICAL', hardwareSerial: 'test0002', status: 'READY' } });
  const mk = (username: string, extra: Record<string, unknown> = {}) => prisma.socialAccount.create({ data: { username, platform: 'Instagram', workspaceId: ws.id, status: 'active', cookies: 'enc-cookie', ...extra } as any });
  const browser = await mk('Arnoldkawat'); // case differs from the scan on purpose
  const queued = await mk('tomsikaya');
  await prisma.post.create({ data: { workspaceId: ws.id, content: 'x', mediaUrls: '[]', accountIds: JSON.stringify([queued.id]), status: 'pending' } });
  const elsewhere = await mk('aliaasoy', { executionEngine: 'android', homeDeviceId: other.id, androidUserId: 0 });
  const both = await mk('still_there', { executionEngine: 'android', homeDeviceId: other.id, androidUserId: 999 });
  await prisma.androidAppAccount.create({ data: { deviceId: other.id, androidUserId: 0, username: 'aliaasoy', missingSince: new Date() } });
  await prisma.androidAppAccount.create({ data: { deviceId: other.id, androidUserId: 999, username: 'still_there' } });
  const seen = [
    ['arnoldkawat', 0, true], ['tomsikaya', 0, false], ['aliaasoy', 0, false],
    ['grid_garis', 999, false], ['twice', 0, false], ['twice', 999, true], ['still_there', 0, false],
  ] as const;
  for (const [username, androidUserId, active] of seen) await prisma.androidAppAccount.create({ data: { deviceId: phone.id, androidUserId, username, active } });
  await prisma.androidAppAccount.create({ data: { deviceId: phone.id, androidUserId: 0, username: 'gone_acc', missingSince: new Date() } });

  const mapping = new AccountMappingService(prisma);
  const out = await mapping.map(phone.id, 'all', 'test');
  const by = Object.fromEntries(out.map((o) => [o.username, o]));
  assert.strictEqual(by.arnoldkawat.result, 'mapped');
  assert.strictEqual(by.grid_garis.result, 'created');
  assert.strictEqual(by.tomsikaya.result, 'skipped'); assert.match(by.tomsikaya.reason!, /browser post/);
  // Roaming: aliaasoy was on HP-O, but HP-O's last scan no longer shows it -> moves on its own.
  assert.strictEqual(by.aliaasoy.result, 'moved'); assert.match(by.aliaasoy.reason!, /HP-O/);
  // still_there is logged in on BOTH phones -> needs an explicit move.
  assert.strictEqual(by.still_there.result, 'skipped'); assert.match(by.still_there.reason!, /Still logged in on HP-O/);
  assert.strictEqual(by.twice.result, 'skipped'); assert.match(by.twice.reason!, /more than one app slot/);
  assert.ok(!by.gone_acc, 'missing accounts are not mapped');

  const mapped = await prisma.socialAccount.findUniqueOrThrow({ where: { id: browser.id } });
  assert.strictEqual(mapped.executionEngine, 'android');
  assert.strictEqual(mapped.homeDeviceId, phone.id);
  assert.strictEqual(mapped.androidUserId, 0);
  assert.strictEqual(mapped.androidHealth, 'HEALTHY');
  assert.strictEqual(mapped.cookies, 'enc-cookie', 'browser session kept for unmap');
  const created = await prisma.socialAccount.findFirstOrThrow({ where: { username: 'grid_garis' } });
  assert.strictEqual(created.androidUserId, 999);
  assert.strictEqual(created.executionEngine, 'android');
  const roamed = await prisma.socialAccount.findUniqueOrThrow({ where: { id: elsewhere.id } });
  assert.ok(roamed.homeDeviceId === phone.id && roamed.androidUserId === 0, 'roamed account now lives on HP-T');
  assert.strictEqual((await prisma.socialAccount.findUniqueOrThrow({ where: { id: both.id } })).homeDeviceId, other.id, 'not moved without move:true');
  const moved = await mapping.map(phone.id, ['still_there'], 'test', { move: true });
  assert.strictEqual(moved[0].result, 'moved');
  const nowHere = await prisma.socialAccount.findUniqueOrThrow({ where: { id: both.id } });
  assert.ok(nowHere.homeDeviceId === phone.id && nowHere.androidUserId === 0, 'explicit move takes this phone slot');

  // Idempotent.
  const again = await mapping.map(phone.id, ['@ArnoldKawat'], 'test');
  assert.strictEqual(again[0].result, 'already');

  // Inventory reflects the mapping.
  const inv = await AccountScanService.shared(prisma).inventory(phone.id);
  const row = inv.slots.flatMap((s) => s.accounts).find((a) => a.username === 'arnoldkawat')!;
  assert.strictEqual(row.rockbase?.engine, 'android');
  assert.strictEqual(row.rockbase?.homeDeviceId, phone.id);

  // Even when a signed-out user disappears from the switcher, recovery belongs to the mapped slot.
  await prisma.socialAccount.update({ where: { id: created.id }, data: { androidHealth: 'LOGIN_REQUIRED' } });
  await prisma.androidAppAccount.updateMany({ where: { deviceId: phone.id, username: created.username }, data: { missingSince: new Date() } });
  const review = await AccountScanService.shared(prisma).inventory(phone.id);
  assert.deepEqual(review.loginRequired, [{ id: created.id, username: created.username, userId: 999, platform: 'Instagram' }]);
  assert.deepEqual((await AccountScanService.shared(prisma).inventory(other.id)).loginRequired, []);
  assert.deepEqual(review.checkSession, []);
  await prisma.socialAccount.update({ where: { id: created.id }, data: { androidHealth: 'HEALTHY' } });
  assert.deepEqual((await AccountScanService.shared(prisma).inventory(phone.id)).checkSession,
    [{ id: created.id, username: created.username, userId: 999, platform: 'Instagram' }]);
  await prisma.socialAccount.update({ where: { id: created.id }, data: { androidHealth: 'LOGIN_REQUIRED' } });
  await prisma.androidAppAccount.updateMany({ where: { deviceId: phone.id, username: created.username }, data: { missingSince: null } });
  await mapping.map(phone.id, [created.username], 'test');
  assert.equal((await prisma.socialAccount.findUniqueOrThrow({ where: { id: created.id } })).androidHealth, 'LOGIN_REQUIRED');

  // Unmap returns to the browser path, cookies intact.
  const un = await mapping.unmap(phone.id, ['arnoldkawat'], 'test');
  assert.strictEqual(un[0].result, 'mapped');
  const back = await prisma.socialAccount.findUniqueOrThrow({ where: { id: browser.id } });
  assert.ok(back.executionEngine === 'chromium' && back.homeDeviceId === null && back.cookies === 'enc-cookie');

  // TikTok next to Instagram on the same phone. Same username = two RockBase accounts; legacy "Tiktok" spelling maps.
  const scanSvc = AccountScanService.shared(prisma);
  const legacyTikTok = await prisma.socialAccount.create({ data: { username: 'nu.stone', platform: 'Tiktok', workspaceId: ws.id, status: 'active', cookies: 'tt-cookie' } as any });
  const igRowsBefore = await prisma.androidAppAccount.count({ where: { deviceId: phone.id, platform: 'Instagram' } });
  await scanSvc.persist(phone.id, 'TikTok', { platform: 'TikTok', userId: 0, ok: true, activeUsername: 'nu.stone', usernames: ['nu.stone', 'arnoldkawat', 'tt_new'], reason: null, steps: [] });
  assert.equal(await prisma.androidAppAccount.count({ where: { deviceId: phone.id, platform: 'Instagram' } }), igRowsBefore, 'TikTok scan leaves Instagram rows alone');
  const tt = await mapping.map(phone.id, 'all', 'test', { platform: 'TikTok' });
  const ttBy = Object.fromEntries(tt.map((o) => [o.username, o]));
  assert.ok(tt.every((o) => o.platform === 'TikTok'), 'platform filter maps TikTok rows only');
  assert.equal(ttBy['nu.stone'].result, 'mapped'); assert.equal(ttBy['nu.stone'].accountId, legacyTikTok.id);
  assert.equal(ttBy.tt_new.result, 'created');
  assert.equal(ttBy.arnoldkawat.result, 'created', 'TikTok @arnoldkawat is not the Instagram @Arnoldkawat');
  const ttArnold = await prisma.socialAccount.findUniqueOrThrow({ where: { id: ttBy.arnoldkawat.accountId! } });
  assert.ok(ttArnold.platform === 'TikTok' && ttArnold.executionEngine === 'android' && ttArnold.homeDeviceId === phone.id && ttArnold.androidUserId === 0);
  assert.equal((await prisma.socialAccount.findUniqueOrThrow({ where: { id: browser.id } })).executionEngine, 'chromium', 'Instagram account untouched');
  assert.equal((await prisma.socialAccount.findUniqueOrThrow({ where: { id: legacyTikTok.id } })).cookies, 'tt-cookie');
  // No platform: a username seen on both platforms maps on both.
  const bothPlatforms = await mapping.map(phone.id, ['arnoldkawat'], 'test');
  assert.deepEqual(bothPlatforms.map((o) => `${o.platform}:${o.result}`).sort(), ['Instagram:mapped', 'TikTok:already']);
  await assert.rejects(mapping.map(phone.id, ['arnoldkawat'], 'test', { platform: 'Facebook' }), /Instagram or TikTok/);
  // Today's posting status per platform.
  const stillThere = await prisma.socialAccount.findUniqueOrThrow({ where: { id: both.id } });
  await prisma.androidJob.create({ data: { accountId: stillThere.id, deviceId: phone.id, type: 'ANDROID_IMAGE_POST', status: 'COMPLETED',
    verificationResult: 'SUCCESS', publishBoundaryAt: new Date(Date.now() - 60_000), startedAt: new Date(Date.now() - 300_000), finishedAt: new Date() } });
  await prisma.androidJob.create({ data: { accountId: ttBy.tt_new.accountId!, deviceId: phone.id, type: 'ANDROID_IMAGE_POST', status: 'QUEUED',
    notBefore: new Date(Date.now() + 3_600_000) } });
  const mixed = await scanSvc.inventory(phone.id);
  const ttSlot = mixed.slots.find((s) => s.platform === 'TikTok' && s.userId === 0)!;
  assert.deepEqual(ttSlot.accounts.map((a) => a.username), ['nu.stone', 'arnoldkawat', 'tt_new']);
  assert.equal(ttSlot.accounts.find((a) => a.username === 'tt_new')!.today?.state, 'scheduled');
  assert.equal(ttSlot.accounts.find((a) => a.username === 'nu.stone')!.today?.state, 'idle');
  const igStill = mixed.slots.find((s) => s.platform === 'Instagram' && s.userId === 0)!.accounts.find((a) => a.username === 'still_there')!;
  assert.equal(igStill.today?.state, 'posted');
  assert.equal(mixed.slots.find((s) => s.platform === 'Instagram')!.accounts.find((a) => a.username === 'tomsikaya')!.today, null, 'not on this phone: no status');
  assert.deepEqual({ ...mixed.platforms.TikTok, lastScanAt: null }, { detected: 3, connected: 3, postedToday: 0, lastScanAt: null });
  assert.equal(mixed.platforms.Instagram.postedToday, 1);
  // A complete TikTok scan without tt_new marks only that TikTok row missing.
  await scanSvc.persist(phone.id, 'TikTok', { platform: 'TikTok', userId: 0, ok: true, activeUsername: 'nu.stone', usernames: ['nu.stone', 'arnoldkawat'], reason: null, steps: [] });
  const gone = await prisma.androidAppAccount.findMany({ where: { deviceId: phone.id, username: { in: ['tt_new', 'arnoldkawat'] } } });
  assert.deepEqual(gone.map((g) => `${g.platform}:${g.username}:${Boolean(g.missingSince)}`).sort(), ['Instagram:arnoldkawat:false', 'TikTok:arnoldkawat:false', 'TikTok:tt_new:true']);
  // Unmap one platform only.
  const unTt = await mapping.unmap(phone.id, ['arnoldkawat'], 'test', { platform: 'TikTok' });
  assert.deepEqual(unTt.map((o) => `${o.platform}:${o.result}`), ['TikTok:mapped']);
  assert.equal((await prisma.socialAccount.findUniqueOrThrow({ where: { id: browser.id } })).homeDeviceId, phone.id, 'Instagram mapping kept');
  console.log('PASS TikTok inventory: per-platform rows, same username = separate accounts, legacy spelling, today status, per-platform missing + unmap');

  // Partial scans must keep unseen accounts, release the lease and not advance last full scan.
  const saved = { resolveSerial: androidRuntime.resolveSerial, shell: androidRuntime.shell, packageInstalled: androidRuntime.packageInstalled };
  const adapter = AdbInstagramUiAdapter.prototype;
  const sessions = { beginSession: adapter.beginSession, endSession: adapter.endSession };
  const scanSlot = InstagramAccountScanner.prototype.scanSlot;
  let restored = false;
  try {
    androidRuntime.resolveSerial = async () => 'test0001';
    androidRuntime.shell = async () => 'UserInfo{0:Primary:13} running\nUserInfo{999:Clone:11} running';
    androidRuntime.packageInstalled = async (_serial: string, pkg: string) => pkg === 'com.instagram.android';
    adapter.beginSession = async () => {};
    adapter.endSession = async () => { restored = true; };
    InstagramAccountScanner.prototype.scanSlot = async userId => {
      if (userId === 999) throw new Error('overlay');
      return { userId, ok: true, activeUsername: 'arnoldkawat', usernames: ['arnoldkawat'], reason: 'Incomplete', steps: [] };
    };
    const scan = AccountScanService.shared(prisma);
    const beforeScan = await scan.inventory(phone.id);
    await scan.start(phone.id, 'test');
    for (let tries = 0; tries < 100 && scan.status(phone.id)?.state === 'running'; tries++) await new Promise(resolve => setTimeout(resolve, 25));
    assert.equal(scan.status(phone.id)?.state, 'failed');
    assert.equal(scan.status(phone.id)?.partial, true);
    assert.match(scan.status(phone.id)?.error || '', /Dual app: overlay/);
    assert.ok(restored);
    await assert.rejects(mapping.map(phone.id, 'all', 'test'), /scan/i);
    const after = await scan.inventory(phone.id);
    assert.equal(after.total, beforeScan.total);
    assert.equal(after.lastScanAt, beforeScan.lastScanAt);
    assert.equal((await prisma.androidDevice.findUniqueOrThrow({ where: { id: phone.id } })).leaseOwner, null);
    console.log('PASS partial scan retains previous inventory and releases session + lease');
  } finally {
    Object.assign(androidRuntime, saved); Object.assign(adapter, sessions);
    InstagramAccountScanner.prototype.scanSlot = scanSlot;
  }
  await prisma.$disconnect();
  console.log('PASS android-account-mapping: map existing (case-insensitive), create new with slot, roam (auto when gone from old phone, explicit move when on both), skip queued-browser / two-slot / missing, idempotent, inventory, unmap keeps cookies');
}
main().catch((error) => { console.error(error); process.exit(1); });
