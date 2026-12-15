/**
 * Account scanner against real Instagram 458 (Indonesian UI) hierarchies captured from a Redmi
 * Note 9 Pro: user 0 and the MIUI XSpace clone (user 999). No device needed.
 *   npx ts-node --transpile-only src/scripts/android-account-scan-test.ts
 */
import assert from 'assert';
import { readFileSync } from 'fs';
import * as path from 'path';
import { parseUiXml, UiNode } from '../services/instagram/AdbInstagramUiAdapter';
import { classifyScreen, parseSwitcher, InstagramAccountScanner, ScanTransport } from '../services/instagram/InstagramAccountScanner';

const fx = (name: string) => parseUiXml(readFileSync(path.join(__dirname, 'fixtures', 'instagram-458', `${name}.xml`), 'utf8'));

// 1. Screen classification on every captured screen.
assert.strictEqual(classifyScreen(fx('post-detail')), 'DETAIL');
assert.strictEqual(classifyScreen(fx('own-profile-u0')), 'OWN_PROFILE');
assert.strictEqual(classifyScreen(fx('own-profile-u999')), 'OWN_PROFILE');
assert.strictEqual(classifyScreen(fx('promo-u999')), 'PROMO');
assert.strictEqual(classifyScreen(fx('main-u999')), 'MAIN');
for (const s of ['switcher-top-u0', 'switcher-end-u0', 'switcher-top-u999', 'switcher-end-u999']) assert.strictEqual(classifyScreen(fx(s)), 'SWITCHER', s);

// 2. Switcher parsing: usernames only (no "Tutup", no counters), end marker detected.
const top0 = parseSwitcher(fx('switcher-top-u0'));
assert.deepStrictEqual(top0.usernames.slice(0, 3), ['arnoldkawat', 'bambangpacul2025', 'anditeknologi']);
assert.ok(!top0.usernames.some((u) => /Tutup|Komentar/.test(u)));
const metaSettings = { ...fx('switcher-top-u0')[0], contentDesc: 'Buka pengaturan Akun Meta', text: '',
  bounds: { x1: 0, y1: 2060, x2: 1080, y2: 2210 }, clickable: true };
assert.equal(parseSwitcher([metaSettings]).reachedEnd, true, 'updated Meta settings footer');
const end0 = parseSwitcher(fx('switcher-end-u0'));
assert.ok(end0.reachedEnd && end0.usernames.includes('yanimarmer'));

// 3. Full slot scan replay: promo → main → profile → switcher (2 pages) → back. Never taps a row.
class Replay implements ScanTransport {
  taps: { x: number; y: number }[] = []; backs = 0; swipes = 0;
  constructor(private screens: UiNode[][], private user: number) {}
  async launch() {}
  async focusedUser(): Promise<number | null> { return this.user; }
  async dump() { return this.screens.length > 1 ? this.screens.shift()! : this.screens[0]; }
  async tap(x: number, y: number) { this.taps.push({ x, y }); }
  async swipeUp() { this.swipes++; }
  async back() { this.backs++; }
}
(async () => {
  const t999 = new Replay([fx('promo-u999'), fx('main-u999'), fx('own-profile-u999'), fx('switcher-top-u999'), fx('switcher-end-u999'), fx('own-profile-u999')], 999);
  const r999 = await new InstagramAccountScanner(t999, 0).scanSlot(999);
  assert.ok(r999.ok, r999.reason ?? '');
  assert.strictEqual(r999.activeUsername, 'arsitek_nusantara');
  assert.deepStrictEqual(r999.usernames, ['arsitek_nusantara', 'sketsa_struktur', 'linea.urbann', 'ruang_rencana.studio', 'form_facade_co',
    'rencana_kota', 'atelier_arjuna.arch', 'studiokaryatata', 'modus_arsitektur', 'grid_garis']);
  // Taps: "Lain kali", profile tab, username title. Nothing inside the account list.
  assert.strictEqual(t999.taps.length, 3);
  assert.ok(t999.taps.every((p) => p.y < 600 || p.y > 2000), 'no tap inside the account rows');
  assert.strictEqual(t999.backs, 1, 'sheet closed with one Back');

  const t0 = new Replay([fx('post-detail'), fx('own-profile-u0'), fx('switcher-top-u0'), fx('switcher-end-u0'), fx('own-profile-u0')], 0);
  const r0 = await new InstagramAccountScanner(t0, 0).scanSlot(0);
  assert.ok(r0.ok && r0.activeUsername === 'arnoldkawat');
  assert.strictEqual(r0.usernames.length, 10);
  assert.ok(r0.usernames.includes('budikanebo') && r0.usernames.includes('yanimarmer'));

  // A sheet that ignores the first Back gets exactly one retry, never a loop.
  const stuck = new Replay([fx('own-profile-u0'), fx('switcher-top-u0'), fx('switcher-end-u0')], 0);
  const stillOpen = await new InstagramAccountScanner(stuck, 0).scanSlot(0);
  assert.equal(stillOpen.ok, false, 'stuck switcher cannot count as a complete scan');
  const overlay = new Replay([fx('own-profile-u0'), fx('promo-u999')], 0);
  const occluded = await new InstagramAccountScanner(overlay, 0).scanSlot(0);
  assert.equal(occluded.ok, false, 'a blocked switcher is not a single-account inventory');
  assert.strictEqual(stuck.backs, 2);

  // 4. Wrong app in front → fail closed, no taps.
  const wrong = new Replay([fx('own-profile-u0')], 0);
  wrong.focusedUser = async () => null;
  const rw = await new InstagramAccountScanner(wrong, 0).scanSlot(0);
  assert.ok(!rw.ok && wrong.taps.length === 0);

  console.log('PASS android-account-scan: screens, switcher parse, u0 10 accounts, u999 10 accounts, no row taps, fail-closed focus');
})().catch((error) => { console.error(error); process.exit(1); });
