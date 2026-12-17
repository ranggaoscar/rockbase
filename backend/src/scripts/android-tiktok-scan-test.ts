/**
 * TikTok account scanner against real TikTok 48 (Indonesian UI) hierarchies captured from a Redmi
 * Note 9 Pro (usernames and bio pseudonymized). No device needed.
 *   npx ts-node --transpile-only src/scripts/android-tiktok-scan-test.ts
 *
 * Live finding behind the hard rule tested here: an injected tap on a "Beralih akun" row removed
 * that account from the phone instead of switching to it. The sheet also moves when it shrinks, so
 * a fixed coordinate lands on another row.
 */
import assert from 'assert';
import { readFileSync } from 'fs';
import * as path from 'path';
import { parseUiXml, UiNode } from '../services/instagram/AdbInstagramUiAdapter';
import { classifyTikTokScreen, guardTap, ownHandle, parseTikTokSwitcher, switcherOpener, switcherRetryPoint, TikTokAccountScanner, TikTokScanTransport } from '../services/tiktok/TikTokAccountScanner';

const fx = (name: string) => parseUiXml(readFileSync(path.join(__dirname, 'fixtures', 'tiktok-48', `${name}.xml`), 'utf8'));
const profile = fx('own-profile');
const sheets = { 7: fx('switcher-7'), 6: fx('switcher-6'), 5: fx('switcher-5') };
const center = (n: UiNode) => [n.center.x, n.center.y];

// 1. Screens and anchors (text/content-desc only; resource ids are obfuscated per release).
assert.strictEqual(classifyTikTokScreen(profile), 'OWN_PROFILE');
for (const s of Object.values(sheets)) assert.strictEqual(classifyTikTokScreen(s), 'SWITCHER');
assert.strictEqual(ownHandle(profile)?.username, 'tt.alpha');
const opener = switcherOpener(profile)!;
assert.deepStrictEqual(opener.bounds, { x1: 374, y1: 280, x2: 471, y2: 385 }, 'dropdown at the end of the name row, not the name button');
// Live variant: the dropdown carries the other accounts' unread badge ("10"); stats (181/81/891) sit below the handle.
const badge = fx('own-profile-badge');
assert.strictEqual(classifyTikTokScreen(badge), 'OWN_PROFILE');
assert.deepStrictEqual(switcherOpener(badge)!.bounds, { x1: 374, y1: 280, x2: 527, y2: 385 }, 'badge dropdown is the opener');
assert.strictEqual(switcherOpener(badge)!.text, '10');
// Live variant (17 Dec): no dropdown; name + unread badge are one button that opens the switcher. Tap its badge end.
const nameOpener = fx('own-profile-name-opener');
assert.strictEqual(classifyTikTokScreen(nameOpener), 'OWN_PROFILE');
assert.strictEqual(ownHandle(nameOpener)?.username, 'tt.hotel');
const byName = switcherOpener(nameOpener)!;
assert.deepStrictEqual(byName.bounds, { x1: 44, y1: 260, x2: 674, y2: 359 }, 'name button is the opener when no dropdown exists');
assert.deepStrictEqual([byName.center.x, byName.center.y], [90, 310], 'first tap on the name text (48.2.3 ignores the badge)');
assert.deepStrictEqual(switcherRetryPoint(byName), { x: 634, y: 310 }, 'retry at the badge end (48.0.4 opened there)');
const s6n = parseTikTokSwitcher(fx('switcher-6-name-opener'));
assert.deepStrictEqual(s6n.usernames, ['tt.hotel', 'tt.india', 'tt.juliet', 'tt.kilo', 'tt.lima', 'tt.mike2025']);
assert.ok(s6n.active === 'tt.hotel' && s6n.close);
for (const row of s6n.rows) assert.throws(() => guardTap(fx('switcher-6-name-opener'), row.center.x, row.center.y), /Refused tap/);
const notOwn = profile.map((n) => (n.contentDesc === 'Profil' ? { ...n, selected: false } : n.text === 'Profil' ? { ...n, selected: false } : n));
assert.strictEqual(classifyTikTokScreen(notOwn), 'MAIN', 'another tab is not the own profile');
const login = [{ ...profile[0], text: 'Masuk ke TikTok', contentDesc: '', clickable: false }];
assert.strictEqual(classifyTikTokScreen(login), 'LOGIN');
console.log('PASS screens: own profile, three sheet heights, other tab, login; opener = name-row dropdown');

// 2. Sheet parsing at three heights (7, 6 and 5 accounts: top 499, 697, 906).
const s7 = parseTikTokSwitcher(sheets[7]);
assert.deepStrictEqual(s7.usernames, ['tt.alpha', 'tt.golf', 'tt.foxtrot', 'tt.bravo', 'user1000000000001', 'tt.delta', 'tt.echo']);
assert.ok(s7.active === 'tt.alpha' && s7.reachedEnd);
assert.deepStrictEqual(s7.close!.bounds, { x1: 948, y1: 510, x2: 1058, y2: 631 });
const s6 = parseTikTokSwitcher(sheets[6]);
assert.deepStrictEqual(s6.usernames, ['tt.alpha', 'tt.foxtrot', 'tt.bravo', 'user1000000000001', 'tt.delta', 'tt.echo']);
assert.deepStrictEqual(s6.close!.bounds, { x1: 948, y1: 708, x2: 1058, y2: 829 });
const s5 = parseTikTokSwitcher(sheets[5]);
assert.deepStrictEqual(s5.usernames, ['tt.alpha', 'tt.bravo', 'user1000000000001', 'tt.delta', 'tt.echo']);
assert.deepStrictEqual(s5.close!.bounds, { x1: 948, y1: 906, x2: 1058, y2: 1027 });
assert.ok(!s7.usernames.includes('Tambah akun') && !s7.usernames.includes('Tutup'));
console.log('PASS sheet parse: 7/6/5 accounts in order, selected = active, end marker, close button follows the sheet');

// 3. No tap may land on an account row. (540, 961) is the row the live probe hit after the sheet moved.
for (const sheet of Object.values(sheets)) {
  for (const row of parseTikTokSwitcher(sheet).rows) assert.throws(() => guardTap(sheet, row.center.x, row.center.y), /Refused tap/);
  const close = parseTikTokSwitcher(sheet).close!;
  assert.doesNotThrow(() => guardTap(sheet, close.center.x, close.center.y));
}
assert.throws(() => guardTap(sheets[6], 540, 961), /tt\.alpha/, 'fixed coordinate from the 7-row sheet hits the active row of the 6-row sheet');
assert.throws(() => guardTap(sheets[5], 540, 1159), /tt\.alpha/);
assert.doesNotThrow(() => guardTap(profile, 540, 961), 'profile screen is not a sheet');
console.log('PASS row guard: every row refused at every sheet height, close allowed, live mis-tap reproduced and refused');

// 4. Full slot scans replayed through a fake transport.
type Step = UiNode[] | 'THROW';
class Replay implements TikTokScanTransport {
  readonly packageName = 'com.ss.android.ugc.trill';
  taps: number[][] = []; backs = 0; swipes: number[][] = []; current: UiNode[] = [];
  constructor(private steps: Step[], private user = 0) {}
  async launch() {}
  async focusedUser(): Promise<number | null> { return this.user; }
  async dump() {
    const next = this.steps.length > 1 ? this.steps.shift()! : this.steps[0];
    if (next === 'THROW') throw new Error('ERROR: could not get idle state.');
    this.current = next;
    return next;
  }
  async tap(x: number, y: number) { guardTap(this.current, x, y); this.taps.push([x, y]); }
  async swipe(x: number, fromY: number, toY: number) { this.swipes.push([x, fromY, toY]); }
  async back() { this.backs++; }
  async screenSize() { return { width: 1080, height: 2400 }; }
}

(async () => {
  const plain = new Replay([profile, sheets[6], profile]);
  const r = await new TikTokAccountScanner(plain, 0).scanSlot(0);
  assert.ok(r.ok && r.reason === null, r.reason ?? '');
  assert.strictEqual(r.platform, 'TikTok');
  assert.strictEqual(r.activeUsername, 'tt.alpha');
  assert.deepStrictEqual(r.usernames, s6.usernames);
  assert.deepStrictEqual(plain.taps, [center(opener), center(s6.close!)], 'only the dropdown and Tutup');
  assert.strictEqual(plain.backs, 0);
  console.log('PASS scan replay: profile → sheet (6) → Tutup → profile; taps = dropdown + Tutup only');

  // Cold start on the For You feed: unreadable → one Back → still unreadable → Profile tab by position.
  const feed = new Replay(['THROW', 'THROW', 'THROW', 'THROW', 'THROW', 'THROW', profile, sheets[5], profile]);
  const rf = await new TikTokAccountScanner(feed, 0).scanSlot(0);
  assert.ok(rf.ok && rf.usernames.length === 5, rf.reason ?? '');
  assert.strictEqual(feed.backs, 1);
  assert.deepStrictEqual(feed.taps[0], [972, 2200]);
  console.log('PASS feed start: one Back, then the Profile tab by position, then a normal scan');

  // Long list: no end marker on the first page → one scroll swipe (never a tap), then the end.
  const page1 = sheets[7].filter((n) => !/^Tambah akun$/.test((n.contentDesc || n.text).trim()));
  const long = new Replay([profile, page1, sheets[7], profile]);
  const rl = await new TikTokAccountScanner(long, 0).scanSlot(0);
  assert.ok(rl.ok && rl.reason === null && rl.usernames.length === 7, rl.reason ?? '');
  assert.strictEqual(long.swipes.length, 1);
  assert.ok(long.swipes[0][1] - long.swipes[0][2] >= 500, 'scroll distance far beyond the touch slop');
  assert.deepStrictEqual(long.taps, [center(opener), center(s7.close!)]);
  console.log('PASS long list: scroll swipe until "Tambah akun", no row tap');

  // Second phone (TikTok 48.2.3, English): the first opener tap is swallowed; the retry opens 7 accounts.
  const enProfile = fx('own-profile-en'), en7 = fx('switcher-7-en');
  assert.strictEqual(classifyTikTokScreen(enProfile), 'OWN_PROFILE');
  assert.strictEqual(classifyTikTokScreen(en7), 'SWITCHER');
  const enOpener = switcherOpener(enProfile)!;
  assert.deepStrictEqual([enOpener.center.x, enOpener.center.y], [90, 335], 'name text start (name + badge in one button)');
  const en = new Replay([enProfile, enProfile, en7, enProfile]);
  const ren = await new TikTokAccountScanner(en, 0).scanSlot(0);
  assert.ok(ren.ok && ren.reason === null, ren.reason ?? '');
  assert.deepStrictEqual(ren.usernames, ['tt.november', 'tt.oscar', 'tt.papa', 'tt.quebec', 'tt.romeo', 'tt.sierra3', 'tt.tango']);
  assert.strictEqual(en.taps.length, 3, 'name, one retry, Close');
  assert.deepStrictEqual(en.taps[1], [205, 335], 'retry at the badge end');
  assert.ok(en.taps.every(([, y]) => y < 700), 'no tap reaches an account row');
  // Slow cold start: unknown (blank) screens are waited on, then a normal scan.
  const blank = [{ ...profile[0], text: '', contentDesc: '', clickable: false, resourceId: 'android:id/content' }];
  const slow = new Replay([blank, blank, profile, sheets[6], profile]);
  const rsl = await new TikTokAccountScanner(slow, 0).scanSlot(0);
  assert.ok(rsl.ok && rsl.usernames.length === 6 && slow.taps.length === 2, rsl.reason ?? '');
  const never = new Replay([blank]);
  const rn = await new TikTokAccountScanner(never, 0).scanSlot(0);
  assert.ok(!rn.ok && /Unrecognised/.test(rn.reason!) && never.taps.length === 0, 'an unknown screen still fails closed after 3 waits');
  console.log('PASS second phone: English 48.2.3, swallowed first tap retried once, 7 accounts; slow start waited, unknown still fails closed');

  // Fail closed.
  const signedOut = new Replay([login]);
  const rs = await new TikTokAccountScanner(signedOut, 0).scanSlot(0);
  assert.ok(!rs.ok && /login/.test(rs.reason!) && signedOut.taps.length === 0);
  const wrongApp = new Replay([profile]); wrongApp.focusedUser = async () => null;
  const rw = await new TikTokAccountScanner(wrongApp, 0).scanSlot(0);
  assert.ok(!rw.ok && wrongApp.taps.length === 0);
  const stuck = new Replay([profile, sheets[6]]);
  const rst = await new TikTokAccountScanner(stuck, 0).scanSlot(0);
  assert.ok(!rst.ok && /did not close/.test(rst.reason!), 'sheet that stays open is not a complete scan');
  assert.strictEqual(stuck.backs, 1, 'Tutup, then exactly one Back');
  const unreadable = new Replay(['THROW']);
  const ru = await new TikTokAccountScanner(unreadable, 0).scanSlot(0);
  assert.ok(!ru.ok && unreadable.taps.length === 2 && unreadable.backs === 1, 'bounded: one Back and two Profile-tab taps');
  const noOpener = profile.filter((n) => !(n.clickable && !(n.contentDesc || n.text).trim() && n.bounds.x1 === 374));
  const ro = await new TikTokAccountScanner(new Replay([noOpener]), 0).scanSlot(0);
  assert.ok(ro.ok && ro.usernames.join() === 'tt.alpha' && /only the active account/.test(ro.reason!), 'partial: active account only, flagged');
  console.log('PASS fail-closed: login, wrong app, sheet stuck open, unreadable screen bounded, opener missing = partial');
  console.log('PASS android-tiktok-scan');
})().catch((error) => { console.error(error); process.exit(1); });
