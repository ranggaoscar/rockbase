/**
 * Account scanner against real Instagram 458 (Indonesian UI) hierarchies captured from a Redmi
 * Note 9 Pro: user 0 and the MIUI XSpace clone (user 999). No device needed.
 *   npx ts-node --transpile-only src/scripts/android-account-scan-test.ts
 */
import assert from 'assert';
import { readFileSync } from 'fs';
import * as path from 'path';
import { humanCheckSubject, metaReadySheet, parseUiXml, profileIdentity, recordAudioPrompt, UiNode } from '../services/instagram/AdbInstagramUiAdapter';
import { classifyScreen, parseSwitcher, InstagramAccountScanner, ScanTransport } from '../services/instagram/InstagramAccountScanner';
import { instagramSystemAccounts, slotIssue } from '../services/AccountScanService';
import { swipeArgs, tapArgs } from '../services/androidTouch';
import { ensureGalleryAccess, grantedFor } from '../services/androidGallery';

const fx = (name: string) => parseUiXml(readFileSync(path.join(__dirname, 'fixtures', 'instagram-458', `${name}.xml`), 'utf8'));

// 1. Screen classification on every captured screen.
assert.strictEqual(classifyScreen(fx('post-detail')), 'DETAIL');
assert.strictEqual(classifyScreen(fx('own-profile-u0')), 'OWN_PROFILE');
assert.strictEqual(classifyScreen(fx('own-profile-u999')), 'OWN_PROFILE');
assert.strictEqual(classifyScreen(fx('promo-u999')), 'PROMO');
assert.strictEqual(classifyScreen(fx('main-u999')), 'MAIN');
for (const s of ['switcher-top-u0', 'switcher-end-u0', 'switcher-top-u999', 'switcher-end-u999']) assert.strictEqual(classifyScreen(fx(s)), 'SWITCHER', s);
assert.strictEqual(classifyScreen(fx('meta-account-ready')), 'META_READY', 'live "Akun Meta Anda sudah siap" notice');
assert.ok(metaReadySheet(fx('meta-account-ready')) && !metaReadySheet(fx('own-profile-u0')), 'Meta sheet: one Back closes it');

// Profile identity: classic title and the prominent-name header (live 18 Dec, Dual app, sanitized).
const classic = profileIdentity(fx('own-profile-u0'))!;
assert.strictEqual(classic.layout, 'classic');
assert.ok(/action_bar_title$/.test(classic.opener.resourceId));
const prominent = fx('own-profile-prominent-u999');
assert.strictEqual(classifyScreen(prominent), 'OWN_PROFILE', 'prominent-name header is the own profile');
assert.deepStrictEqual((({ username, displayName, layout }) => ({ username, displayName, layout }))(profileIdentity(prominent)!),
  { username: 'studio.fixture', displayName: 'Studio Fixture', layout: 'prominent' });
assert.ok(/profile_header_prominent_name$/.test(profileIdentity(prominent)!.opener.resourceId), 'the name button opens the switcher');
assert.strictEqual(profileIdentity(prominent.filter((n) => !/prominent_name_chevron$/.test(n.resourceId))), null, 'no chevron: not trusted');
assert.strictEqual(profileIdentity(prominent.map((n) => /full_name_above_vanity$/.test(n.resourceId) ? { ...n, text: 'Studio Fixture Two' } : n)), null, 'line below is not a username');
assert.strictEqual(profileIdentity(prominent.map((n) => /full_name_above_vanity$/.test(n.resourceId) ? { ...n, bounds: { ...n.bounds, y1: 900, y2: 940 } } : n)), null, 'line not directly below the name');

// Human verification wall: names its account, never tapped.
assert.strictEqual(humanCheckSubject(fx('human-check')), 'other.fixture');
assert.strictEqual(classifyScreen(fx('human-check')), 'UNKNOWN', 'the scanner never treats it as a profile');
assert.strictEqual(humanCheckSubject(fx('own-profile-u0')), null);

// Microphone prompts over the Reel editor (live 18 Dec): recognised so the job stops; RockBase never picks a permission.
{
  const b = (y: number) => ({ x1: 140, y1: y, x2: 940, y2: y + 110 });
  const node = (text: string, y: number, clickable = true): UiNode => ({ text, contentDesc: '', resourceId: '', className: 'android.widget.Button',
    clickable, enabled: true, selected: false, bounds: b(y), center: { x: 540, y: y + 55 } } as UiNode);
  const mic = [node('Izinkan Instagram merekam audio?', 700, false), node('Saat aplikasi digunakan', 900), node('Hanya kali ini', 1020), node('Jangan izinkan', 1140)];
  assert.ok(recordAudioPrompt(mic), 'system microphone dialog');
  assert.ok(recordAudioPrompt([node('Izinkan Instagram Mengakses Kamera dan Mikrofon Anda', 1118, false)]), "Instagram's own sheet after a deny");
  assert.ok(!recordAudioPrompt(mic.slice(1)), 'buttons alone: not the dialog');
  assert.ok(!recordAudioPrompt([node('Izinkan Instagram mengakses kontak?', 700, false), ...mic.slice(1)]), 'another permission');
}

// Touch: every gesture first pokes user activity (a dimmed phone drops the first touch), taps are a short press.
assert.deepStrictEqual(tapArgs(100.4, 2264.6, () => 0.5), ['input', 'keyevent', 'KEYCODE_UNKNOWN', ';', 'input', 'swipe', '100', '2265', '100', '2265', '95']);
for (const r of [0, 1]) { const ms = Number(tapArgs(1, 1, () => r).at(-1)); assert.ok(ms >= 70 && ms <= 120, 'press stays far below a long press'); }
assert.deepStrictEqual(swipeArgs(540, 1900, 540, 1000, 600).slice(0, 4), ['input', 'keyevent', 'KEYCODE_UNKNOWN', ';']);

// Gallery access: only images/video are granted, only for the slot's own user, and verified afterwards.
{
  const dumpsys = (u0: string[], u999: string[]) => ['  Packages:', '    User 0: ceDataInode=1', '      runtime permissions:',
    ...u0.map((p) => `        ${p}: granted=true, flags=[ USER_SET ]`), '    User 999: ceDataInode=2', '      runtime permissions:',
    ...u999.map((p) => `        ${p}: granted=true, flags=[ USER_SET ]`), '        android.permission.READ_CONTACTS: granted=false'].join('\n');
  const IMG = 'android.permission.READ_MEDIA_IMAGES', VID = 'android.permission.READ_MEDIA_VIDEO', CAM = 'android.permission.CAMERA';
  assert.deepStrictEqual([...grantedFor(dumpsys([IMG, VID], [CAM]), 999)], [CAM]);
  const fakePhone = (sdk: number, u999: string[], stick = true) => {
    const calls: string[] = [];
    const run = async (args: string[]) => {
      calls.push(args.join(' '));
      if (args[1] === 'getprop') return `${sdk}\n`;
      if (args[1] === 'pm' && stick) u999.push(args[6]);
      return dumpsys([IMG, VID], u999);
    };
    return { run, calls };
  };
  const a = fakePhone(35, [CAM]);
  void ensureGalleryAccess(a.run, 999, 'com.instagram.android').then((granted) => {
    assert.deepStrictEqual(granted, [IMG, VID]);
    assert.deepStrictEqual(a.calls.filter((c) => c.includes(' pm ')), [
      `shell pm grant --user 999 com.instagram.android ${IMG}`, `shell pm grant --user 999 com.instagram.android ${VID}`]);
  });
  const b = fakePhone(35, [IMG, VID]);
  void ensureGalleryAccess(b.run, 999, 'com.instagram.android').then((granted) => {
    assert.deepStrictEqual(granted, []);
    assert.ok(!b.calls.some((c) => c.includes(' pm ')), 'nothing granted when already allowed');
  });
  const old = fakePhone(29, []);
  void ensureGalleryAccess(old.run, 999, 'com.instagram.android').then((granted) => assert.deepStrictEqual(granted, ['android.permission.READ_EXTERNAL_STORAGE']));
  void ensureGalleryAccess(fakePhone(35, [], false).run, 999, 'com.instagram.android').then(
    () => assert.fail('a grant that did not stick must throw'), (e: Error) => assert.match(e.message, /could not be granted/));
}

// Android's own account records (dumpsys account): per user, unique Instagram ids, other types ignored.
const dumpsys = [
  'Accounts: 3', '  User UserInfo{0:Owner:13}:', '    Account {name=1001, type=www.instagram.com}', '    Account {name=1002, type=www.instagram.com}',
  '    Account {name=1001, type=www.instagram.com}', '    Account {name=x@y.z, type=com.google}', '    Account {name=Tt, type=com.ss.android.ugc.trill}',
  '  User UserInfo{999:XSpace:800010}:', '    Account {name=2001, type=www.instagram.com}'].join('\r\n');
assert.deepStrictEqual([...instagramSystemAccounts(dumpsys)], [[0, 2], [999, 1]]);
assert.match(slotIssue({ platform: 'Instagram', userId: 0, ok: true, activeUsername: 'a', usernames: ['a'], reason: 'Account list not confirmed', steps: [], systemAccounts: 41 }),
  /baru 1 akun terbaca, Android mencatat hingga 41 akun Instagram/);
assert.strictEqual(slotIssue({ platform: 'Instagram', userId: 0, ok: false, activeUsername: null, usernames: [], reason: 'x', steps: [], systemAccounts: null }), 'x');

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

  // Second phone: the first title tap is swallowed (profile still showing) → exactly one more tap.
  const swallowed = new Replay([fx('own-profile-u0'), fx('own-profile-u0'), fx('switcher-top-u0'), fx('switcher-end-u0'), fx('own-profile-u0')], 0);
  const rsw = await new InstagramAccountScanner(swallowed, 0).scanSlot(0);
  assert.ok(rsw.ok && rsw.reason === null && rsw.usernames.length === 10, rsw.reason ?? '');
  assert.strictEqual(swallowed.taps.length, 2, 'title tapped twice, nothing else');
  // Dual app cold start: blank screens are waited on (bounded), then a normal scan.
  const blankIg = [{ ...fx('own-profile-u0')[0], text: '', contentDesc: '', resourceId: 'android:id/content', clickable: false }];
  const cold = new Replay([blankIg, blankIg, fx('own-profile-u999'), fx('switcher-top-u999'), fx('switcher-end-u999'), fx('own-profile-u999')], 999);
  const rc = await new InstagramAccountScanner(cold, 0).scanSlot(999);
  assert.ok(rc.ok && rc.usernames.length === 10, rc.reason ?? '');
  const neverIg = new Replay([blankIg], 0);
  const rni = await new InstagramAccountScanner(neverIg, 0).scanSlot(0);
  assert.ok(!rni.ok && /Unrecognised/.test(rni.reason!) && neverIg.taps.length === 0, 'unknown screen still fails closed after 3 waits');

  // "Akun Meta Anda sudah siap" in front: one Back, never "Tinjau akun"; then a normal scan.
  const meta = new Replay([fx('meta-account-ready'), fx('own-profile-u999'), fx('switcher-top-u999'), fx('switcher-end-u999'), fx('own-profile-u999')], 999);
  const rm = await new InstagramAccountScanner(meta, 0).scanSlot(999);
  assert.ok(rm.ok && rm.usernames.length === 10, rm.reason ?? '');
  assert.strictEqual(meta.backs, 2, 'one Back for the notice, one for the sheet');
  assert.ok(meta.taps.every((p) => p.y < 1900), 'never taps "Tinjau akun" at the bottom');
  const metaStuck = new Replay([fx('meta-account-ready')], 999);
  const rms = await new InstagramAccountScanner(metaStuck, 0).scanSlot(999);
  assert.ok(!rms.ok && metaStuck.backs === 1 && metaStuck.taps.length === 0, 'a notice that ignores Back fails closed after one try');

  // 4. Wrong app in front → fail closed, no taps.
  const wrong = new Replay([fx('own-profile-u0')], 0);
  wrong.focusedUser = async () => null;
  const rw = await new InstagramAccountScanner(wrong, 0).scanSlot(0);
  assert.ok(!rw.ok && wrong.taps.length === 0);

  console.log('PASS android-account-scan: screens, switcher parse, u0 10 accounts, u999 10 accounts, no row taps, fail-closed focus');
})().catch((error) => { console.error(error); process.exit(1); });
