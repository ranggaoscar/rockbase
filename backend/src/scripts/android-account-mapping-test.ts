/**
 * Mapping scanned phone accounts onto RockBase accounts (scratch DB only).
 *   DATABASE_URL=file:<scratch>/x.db npx ts-node --transpile-only src/scripts/android-account-mapping-test.ts
 */
import assert from 'assert';
import { PrismaClient } from '@prisma/client';
import { AccountMappingService } from '../services/AccountMappingService';
import { AccountScanService } from '../services/AccountScanService';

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

  // Unmap returns to the browser path, cookies intact.
  const un = await mapping.unmap(phone.id, ['arnoldkawat'], 'test');
  assert.strictEqual(un[0].result, 'mapped');
  const back = await prisma.socialAccount.findUniqueOrThrow({ where: { id: browser.id } });
  assert.ok(back.executionEngine === 'chromium' && back.homeDeviceId === null && back.cookies === 'enc-cookie');

  await prisma.$disconnect();
  console.log('PASS android-account-mapping: map existing (case-insensitive), create new with slot, roam (auto when gone from old phone, explicit move when on both), skip queued-browser / two-slot / missing, idempotent, inventory, unmap keeps cookies');
}
main().catch((error) => { console.error(error); process.exit(1); });
