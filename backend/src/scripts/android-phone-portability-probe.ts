/**
 * Real-device probe: "this phone moves to another RockBase PC".
 * Run with DATABASE_URL pointing at a FRESH scratch DB (= the other PC's RockBase).
 *   DATABASE_URL=file:<scratch>/pcb.db npx ts-node --transpile-only src/scripts/android-phone-portability-probe.ts <serial> [--scan]
 *
 * Proves: the phone shows up unregistered, registration ADOPTS the phone's existing identity marker
 * (the first PC keeps working), optional read-only scan + map on the new PC.
 */
import assert from 'assert';
import { PrismaClient } from '@prisma/client';
import { PhysicalDeviceService } from '../services/PhysicalDeviceService';
import { AccountScanService } from '../services/AccountScanService';
import { AccountMappingService } from '../services/AccountMappingService';
import { androidIdentity } from '../services/AndroidIdentityService';

async function main() {
  const serial = process.argv[2];
  const scan = process.argv.includes('--scan');
  assert.ok(serial, 'serial required');
  assert.ok(process.env.DATABASE_URL?.includes('scratch'), 'Refuse real database');
  const prisma = new PrismaClient();
  assert.strictEqual(await prisma.androidDevice.count({ where: { kind: 'PHYSICAL' } }), 0, 'expects a fresh PC (no phones yet)');

  const phones = new PhysicalDeviceService(prisma);
  const found = (await phones.discover()).find((p) => p.serial === serial);
  assert.ok(found, 'phone not visible over ADB');
  const before = await androidIdentity.readGuestMarker(serial);
  const device = await phones.register({ serial, name: 'HP-01 (PC-B)' });
  const after = await androidIdentity.readGuestMarker(serial);
  const result: Record<string, unknown> = {
    discovered: { authorized: found.authorized, model: found.model, slots: found.users.map((u) => `${u.userId}:${u.instagramInstalled ? 'IG' : '-'}`) },
    markerBefore: before, markerAfter: after, rowMarker: device.persistentMarker,
    adopted: Boolean(before) && before === after && after === device.persistentMarker,
  };
  if (scan) {
    const scans = AccountScanService.shared(prisma);
    await scans.start(device.id, 'portability-probe');
    const t0 = Date.now();
    while (scans.status(device.id)?.state === 'running' && Date.now() - t0 < 6 * 60_000) await new Promise((r) => setTimeout(r, 2000));
    const inv = await scans.inventory(device.id);
    result.scan = { state: scans.status(device.id)?.state, error: scans.status(device.id)?.error, seconds: Math.round((Date.now() - t0) / 1000),
      total: inv.total, perSlot: inv.slots.map((s) => `${s.label}:${s.accounts.filter((a) => !a.missing).length}`) };
    const outcomes = await new AccountMappingService(prisma).map(device.id, 'all', 'portability-probe');
    result.map = outcomes.reduce<Record<string, number>>((acc, o) => ({ ...acc, [o.result]: (acc[o.result] ?? 0) + 1 }), {});
  }
  console.log(JSON.stringify(result, null, 2));
  await prisma.$disconnect();
}
main().catch((error) => { console.error(error); process.exit(1); });
