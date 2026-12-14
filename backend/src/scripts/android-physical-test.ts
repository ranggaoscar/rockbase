/**
 * Hermetic tests for physical-phone support (no ADB, no device, no database).
 *   npx ts-node --transpile-only src/scripts/android-physical-test.ts
 */
import assert from 'assert';
import { isAdbSerial, isEmulatorSerial, physicalAvdName, physicalSerialOf, isPhysicalAvdName } from '../services/androidSerial';
import { parseNetwork, parseUsers } from '../services/PhysicalDeviceService';
import { AndroidIdentityService, AndroidIdentityTransport } from '../services/AndroidIdentityService';

// 1. Serial helpers: USB serials accepted, network ADB and injection rejected, sentinel round-trips.
assert.ok(isAdbSerial('423e3dda'));
assert.ok(isAdbSerial('emulator-5554'));
assert.ok(isAdbSerial('R58M12ABCDE'));
assert.ok(!isAdbSerial('192.168.0.5:5555'), 'network ADB is out of scope');
assert.ok(!isAdbSerial('abc; rm -rf /'));
assert.ok(!isAdbSerial(''));
assert.ok(isEmulatorSerial('emulator-5554') && !isEmulatorSerial('423e3dda'));
assert.strictEqual(physicalAvdName('423e3dda'), 'usb-423e3dda');
assert.strictEqual(physicalSerialOf('usb-423e3dda'), '423e3dda');
assert.strictEqual(physicalSerialOf('Medium_Phone_API_36.1'), null);
assert.ok(isPhysicalAvdName('usb-x1y2') && !isPhysicalAvdName('Medium_Phone'));

// 2. `pm list users` from the real Redmi Note 9 Pro (MIUI 12): main, Second Space (stopped), XSpace clone.
const users = parseUsers(`Users:\r\n\tUserInfo{0:Brescia Ria:13} running\r\n\tUserInfo{10:security space:13}\r\n\tUserInfo{999:XSpace:800010} running\r\n`);
assert.deepStrictEqual(users, [
  { userId: 0, name: 'Brescia Ria', running: true },
  { userId: 10, name: 'security space', running: false },
  { userId: 999, name: 'XSpace', running: true },
]);

// 3. Active network: Wi-Fi vs cellular, read from the default network's agent only.
const wifi = parseNetwork('Active default network: 100\n  NetworkAgentInfo{ ni{[type: WIFI[]...]}  network{100}  nc{[ Transports: WIFI Capabilities: X SSID: "DIGITAL MARKETING"]} }\n');
assert.deepStrictEqual(wifi, { network: 'WIFI', wifiSsid: 'DIGITAL MARKETING' });
const cell = parseNetwork('Active default network: 105\n  NetworkAgentInfo{ ni{[type: WIFI]} network{100} nc{[ Transports: WIFI ]} }\n  NetworkAgentInfo{ ni{[type: MOBILE[LTE]]} network{105} nc{[ Transports: CELLULAR ]} }\n');
assert.deepStrictEqual(cell, { network: 'CELLULAR', wifiSsid: null });
assert.deepStrictEqual(parseNetwork('no default'), { network: 'NONE', wifiSsid: null });

// 4. Identity: a phone has no host AVD to pin; marker-only enrollment and fail-closed verification.
class FakeTransport implements AndroidIdentityTransport {
  marker: string | null = null;
  async readMarker() { return this.marker; }
  async writeMarker(_serial: string, marker: string) { this.marker = marker; }
  async appInstalled() { return true; }
}
(async () => {
  const transport = new FakeTransport();
  const identity = new AndroidIdentityService(transport);
  const fresh = { id: 'p1', avdName: 'usb-423e3dda', persistentMarker: null };
  assert.strictEqual(identity.check(fresh).state, 'NOT_ENROLLED');
  const boot = identity.prepareBoot(fresh);
  assert.ok(boot.ok && boot.bootstrap && boot.marker && boot.identity === null, 'phones enroll without a host pin');
  assert.strictEqual((await identity.verifyGuest('423e3dda', boot.marker, { bootstrap: true })).state, 'ENROLLED');

  const enrolled = { ...fresh, persistentMarker: boot.marker, identityVerifiedAt: new Date() };
  assert.strictEqual(identity.check(enrolled).state, 'VERIFIED');
  const again = identity.prepareBoot(enrolled);
  assert.ok(again.ok && !again.bootstrap && !again.recovery);
  assert.strictEqual((await identity.verifyGuest('423e3dda', again.marker)).state, 'VERIFIED');

  // A different phone on the same registry row (marker swapped) must never pass.
  transport.marker = '00000000-0000-4000-8000-000000000000';
  const swapped = await identity.verifyGuest('423e3dda', again.marker);
  assert.ok(!swapped.ok && swapped.state === 'MISMATCH');
  // A wiped phone (marker gone) is ATTENTION, never silently re-enrolled.
  transport.marker = null;
  const wiped = await identity.verifyGuest('423e3dda', again.marker);
  assert.ok(!wiped.ok && wiped.state === 'MISSING');
  assert.strictEqual(identity.check({ ...fresh, persistentMarker: 'not-a-uuid' }).state, 'INCOMPLETE');

  console.log('PASS android-physical: serial guard, MIUI user slots, network, marker-only phone identity (enroll/verify/mismatch/missing)');
})().catch((error) => { console.error(error); process.exit(1); });
