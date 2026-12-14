/**
 * ADB watchdog decisions (scratch DB only, fake ADB/Windows).
 *   DATABASE_URL=file:<scratch>/x.db npx ts-node --transpile-only src/scripts/android-phone-watchdog-test.ts
 */
import assert from 'assert';
import { PrismaClient } from '@prisma/client';
import { PhoneConnectionWatchdog } from '../services/PhoneConnectionWatchdog';

async function main() {
  assert.ok(process.env.DATABASE_URL?.includes('scratch'), 'Refuse real database');
  const prisma = new PrismaClient();
  const phone = await prisma.androidDevice.create({ data: { name: 'HP-W', avdName: 'usb-watch0001', kind: 'PHYSICAL', hardwareSerial: 'watch0001', status: 'READY' } });
  let now = 1_000_000; let usb: string[] = ['watch0001']; let interfaces: number | null = 1; let restarts = 0;
  const dog = new PhoneConnectionWatchdog(prisma, { attachedUsb: async () => usb, adbInterfaces: async () => interfaces, restartAdb: async () => { restarts++; return restarts !== 2; }, now: () => now });

  assert.strictEqual(await dog.tick(), 'idle');
  usb = [];                                        // ADB lost the phone
  assert.strictEqual(await dog.tick(), 'waiting');
  now += 31_000;
  interfaces = 0;                                  // really unplugged: Windows sees no ADB interface
  assert.strictEqual(await dog.tick(), 'no-evidence');
  interfaces = 1;                                  // Windows still has it -> ADB lost it
  await prisma.androidDevice.update({ where: { id: phone.id }, data: { leaseOwner: 'job:x', leaseExpiresAt: new Date(now + 60_000) } });
  assert.strictEqual(await dog.tick(), 'blocked-lease');
  await prisma.androidDevice.update({ where: { id: phone.id }, data: { leaseOwner: `idle:${phone.id}` } });
  assert.strictEqual(await dog.tick(), 'restarted', 'idle housekeeping lease does not block');
  assert.strictEqual(restarts, 1);
  usb = ['watch0001'];
  assert.strictEqual(await dog.tick(), 'idle', 'phone back');
  now += 60_000;
  usb = [];                                        // lost again
  await dog.tick(); now += 31_000;
  assert.strictEqual(await dog.tick(), 'restarted-not-back', 'second restart fails (fake)');
  now += 31_000;
  assert.strictEqual(await dog.tick(), 'blocked-budget', 'cooldown 60s');
  now += 30_000;
  assert.strictEqual(await dog.tick(), 'restarted');
  usb = ['watch0001'];
  assert.strictEqual(await dog.tick(), 'idle', 'phone back');
  await prisma.$disconnect();
  console.log('PASS android-phone-watchdog: waits 30s, ignores real unplug, never during a job, idle lease ok, reports not-back, 60s cooldown, recovers');
}
main().catch((error) => { console.error(error); process.exit(1); });
