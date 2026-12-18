import { execFile } from 'child_process';
import { promisify } from 'util';
import { androidAdbPath } from '../AndroidIdentityService';
import { androidRuntime } from '../AndroidRuntimeService';
import { isAdbSerial } from '../androidSerial';
import { swipeArgs, tapArgs } from '../androidTouch';
import { AdbInstagramUiAdapter, profileIdentity, setupDecline, UiNode, INSTAGRAM_PACKAGE } from './AdbInstagramUiAdapter';

/**
 * Read-only inventory of the Instagram accounts logged in on one Android user (app slot).
 *
 * Opens Instagram for that Android user, goes to the own-profile tab, opens the account switcher
 * sheet (tap on the username title) and reads every username in it, scrolling to the end. It never
 * taps an account row, so the active account never changes. Observed on Instagram 458.0.0.58.163
 * (Indonesian UI) on a Redmi Note 9 Pro for user 0 and the MIUI XSpace clone (user 999).
 */

const ID = (name: string) => `com.instagram.android:id/${name}`;
const USERNAME_RE = /^[A-Za-z0-9._]{1,30}$/;
/** Rows that end the switcher list (Indonesian + English UI). */
const META_READY = /^Akun Meta Anda sudah siap$/i;
const SHEET_END = /^(Buka Pusat Akun|Buka pengaturan Akun Meta|Tambahkan WhatsApp|Tambahkan akun|Add account|Go to Accounts Center|Logo Meta|Meta logo)/i;
const SHEET_CLOSE = /^(Tutup|Close)$/i;
/** Dismiss buttons of Instagram's own promo dialogs ("Selesaikan penyiapan akun Anda" → "Lain kali"). */
const LATER = /^(Lain kali|Nanti saja|Bukan sekarang|Not now|Later)$/i;

export type ScanScreen = 'OWN_PROFILE' | 'SWITCHER' | 'PROMO' | 'META_READY' | 'MAIN' | 'DETAIL' | 'LOGIN' | 'UNKNOWN';

export function classifyScreen(nodes: UiNode[]): ScanScreen {
  const has = (id: string) => nodes.some((n) => n.resourceId === ID(id));
  const label = (n: UiNode) => n.text || n.contentDesc;
  if (nodes.some((n) => SHEET_CLOSE.test(label(n))) && nodes.some((n) => SHEET_END.test(label(n)) || n.resourceId === 'recycler_view_container_id' || /recycler_view_container_id$/.test(n.resourceId))) return 'SWITCHER';
  if (has('igds_promo_dialog_headline') || nodes.some((n) => n.clickable && LATER.test(label(n)))) return 'PROMO';
  // Full-screen "Akun Meta Anda sudah siap" notice (IG 458, live on a Dual app slot). Its only button is
  // "Tinjau akun" (opens Accounts Center); Back dismisses it and leaves the account untouched.
  if (nodes.some((n) => META_READY.test(label(n))) && nodes.some((n) => /^Tinjau akun$/i.test(label(n)))) return 'META_READY';
  // Classic title or the prominent-name header (see profileIdentity).
  if (profileIdentity(nodes) && (has('profile_action_bar') || nodes.some((n) => /^(Edit profil|Edit profile)$/i.test(label(n))))) return 'OWN_PROFILE';
  if (has('profile_tab')) return 'MAIN';
  if (has('action_bar_button_back')) return 'DETAIL';
  if (nodes.some((n) => /^(Masuk|Log in|Log In)$/i.test(label(n))) && nodes.some((n) => /(Kata sandi|Password)/i.test(label(n)))) return 'LOGIN';
  return 'UNKNOWN';
}

/** Usernames visible in the switcher sheet, top to bottom, and whether the end of the list is visible. */
export function parseSwitcher(nodes: UiNode[]): { usernames: string[]; reachedEnd: boolean } {
  const usernames: string[] = [];
  let reachedEnd = false;
  const rows = nodes.filter((n) => n.clickable && n.bounds.y2 > n.bounds.y1).sort((a, b) => a.bounds.y1 - b.bounds.y1);
  for (const row of rows) {
    const label = (row.contentDesc || row.text).trim();
    if (!label || SHEET_CLOSE.test(label)) continue;
    if (SHEET_END.test(label)) { reachedEnd = true; continue; }
    // "bambangpacul2025, 1 Komentar dan 13 lainnya" → "bambangpacul2025"; active account row is the bare name.
    const candidate = label.split(',')[0].trim();
    if (USERNAME_RE.test(candidate) && !usernames.includes(candidate)) usernames.push(candidate);
  }
  if (nodes.some((n) => SHEET_END.test((n.contentDesc || n.text).trim()) && n.bounds.y2 > n.bounds.y1)) reachedEnd = true;
  return { usernames, reachedEnd };
}

export interface SlotScanResult {
  /** Absent on Instagram results produced before TikTok scanning existed. */
  platform?: 'Instagram' | 'TikTok';
  userId: number;
  ok: boolean;
  activeUsername: string | null;
  usernames: string[];
  reason: string | null;
  steps: string[];
  /** Instagram accounts Android has on record for this slot (AccountManager). An upper bound: it also
   *  keeps accounts that logged out earlier, so it is only a cross-check, never the inventory. */
  systemAccounts?: number | null;
}

export interface ScanTransport {
  launch(userId: number): Promise<void>;
  focusedUser(): Promise<number | null>;
  dump(): Promise<UiNode[]>;
  tap(x: number, y: number): Promise<void>;
  swipeUp(): Promise<void>;
  back(): Promise<void>;
}

const runFile = promisify(execFile);
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

export class AdbScanTransport implements ScanTransport {
  constructor(private readonly serial: string) { if (!isAdbSerial(serial)) throw new Error('Invalid ADB device serial'); }
  private async adb(args: string[], timeout = 20000) {
    const { stdout } = await runFile(androidAdbPath(), ['-s', this.serial, ...args], { timeout, windowsHide: true, maxBuffer: 8 * 1024 * 1024 });
    return String(stdout);
  }
  private adapter?: AdbInstagramUiAdapter;
  launch(userId: number) {
    this.adapter = new AdbInstagramUiAdapter(this.serial, undefined, userId);
    return androidRuntime.launchApp(this.serial, INSTAGRAM_PACKAGE, userId);
  }
  async focusedUser() {
    const out = await this.adb(['shell', 'dumpsys', 'window']).catch(() => '');
    const m = /mCurrentFocus=Window\{[^}]*?\s+u(\d+)\s+([\w.]+)\//.exec(out);
    return m && m[2] === INSTAGRAM_PACKAGE ? Number(m[1]) : null;
  }
  async dump() {
    if (!this.adapter) throw new Error('Scan slot not selected');
    return this.adapter.dumpHierarchy();
  }
  async tap(x: number, y: number) { await this.adb(['shell', ...tapArgs(x, y)]); }
  async swipeUp() { await this.adb(['shell', ...swipeArgs(540, 1900, 540, 1000, 600)]); }
  async back() { await this.adb(['shell', 'input', 'keyevent', 'KEYCODE_BACK']); }
}

export class InstagramAccountScanner {
  constructor(private readonly transport: ScanTransport, private readonly pauseMs = 1500,
    private readonly onStep: (step: string) => void = () => undefined) {}

  async scanSlot(userId: number): Promise<SlotScanResult> {
    const steps: string[] = [];
    const step = (s: string) => { steps.push(s); this.onStep(s); };
    const fail = (reason: string): SlotScanResult => ({ userId, ok: false, activeUsername: null, usernames: [], reason, steps });
    step(`Buka Instagram (${userId === 0 ? 'utama' : `user ${userId}`})`);
    await this.transport.launch(userId);
    await sleep(this.pauseMs * 3);
    const focused = await this.transport.focusedUser();
    if (focused !== userId) return fail(`Instagram user ${userId} did not come to the foreground (focus: ${focused ?? 'other app'})`);

    // Navigate to the own profile. Bounded: never more than 11 screens, never taps unknown things.
    // A slot that starts cold (Dual app especially) shows a blank/splash screen for a few seconds:
    // an unknown screen is waited on up to 3 times before it counts as unrecognised.
    let nodes: UiNode[] = [];
    let screen: ScanScreen = 'UNKNOWN';
    let waits = 0;
    for (let attempt = 0; attempt < 11; attempt++) {
      nodes = await this.transport.dump();
      screen = classifyScreen(nodes);
      if (screen === 'OWN_PROFILE') break;
      if (screen === 'LOGIN') return fail('Instagram shows a login screen in this slot');
      if (screen === 'SWITCHER') { step('Tutup daftar akun yang masih terbuka'); await this.transport.back(); }
      else if (screen === 'META_READY') {
        // Back only, once: "Tinjau akun" is never tapped.
        if (steps.includes('Tutup pemberitahuan Akun Meta (Back)')) return fail('Akun Meta notice did not close with Back; close it on the phone');
        step('Tutup pemberitahuan Akun Meta (Back)'); await this.transport.back();
      } else if (screen === 'PROMO') {
        const later = setupDecline(nodes);
        if (!later || steps.includes('Tutup popup Instagram (Lain kali)')) return fail('Unconfirmed Instagram overlay');
        step('Tutup popup Instagram (Lain kali)'); await this.transport.tap(later.center.x, later.center.y);
      } else if (screen === 'MAIN') {
        const profile = nodes.find((n) => n.resourceId === ID('profile_tab'))!;
        step('Buka tab profil'); await this.transport.tap(profile.center.x, Math.min(profile.center.y, profile.bounds.y2 - 4));
      } else if (screen === 'DETAIL') {
        const back = nodes.find((n) => n.resourceId === ID('action_bar_button_back'))!;
        step('Kembali dari halaman detail'); await this.transport.tap(back.center.x, back.center.y);
      } else if (waits < 3) { waits++; step('Menunggu Instagram selesai terbuka'); await sleep(this.pauseMs * 2); continue; }
      else return fail('Unrecognised Instagram screen; review the phone');
      await sleep(this.pauseMs);
    }
    if (screen !== 'OWN_PROFILE') return fail('Could not reach the own profile within 11 steps');

    const identity = profileIdentity(nodes);
    const title = identity?.opener;
    const active = identity && USERNAME_RE.test(identity.username) ? identity.username : null;
    if (!title || !active) return fail('Profile username title not readable');
    step(`Akun aktif: @${active}`);

    step('Buka daftar akun');
    await this.transport.tap(title.center.x, title.center.y);
    await sleep(this.pauseMs * 1.5);
    // Right after the profile appears the first tap on the title is often swallowed (seen live on a
    // second phone). The title only opens the list, so one more tap is safe while the profile is
    // still showing; a list that is already open is never tapped.
    let opened = await this.transport.dump();
    if (classifyScreen(opened) === 'OWN_PROFILE') {
      step('Buka daftar akun (ulang)');
      await this.transport.tap(title.center.x, title.center.y);
      await sleep(this.pauseMs * 1.5);
      opened = await this.transport.dump();
    }
    const found: string[] = [];
    let reachedEnd = false, stagnant = 0;
    for (let page = 0; page < 12 && !reachedEnd; page++) {
      const sheet = page ? await this.transport.dump() : opened;
      if (classifyScreen(sheet) !== 'SWITCHER') {
        if (classifyScreen(sheet) !== 'OWN_PROFILE') return fail('Account list blocked by another screen');
        if (!found.includes(active)) found.unshift(active);
        return { userId, ok: true, activeUsername: active, usernames: found, reason: 'Account list not confirmed', steps };
      }
      const parsed = parseSwitcher(sheet);
      const before = found.length;
      for (const name of parsed.usernames) if (!found.includes(name)) found.push(name);
      reachedEnd = parsed.reachedEnd;
      stagnant = found.length === before ? stagnant + 1 : 0;
      if (reachedEnd || stagnant >= 2 || page === 11) break;
      step(`Gulir daftar (${found.length} akun)`);
      await this.transport.swipeUp();
      await sleep(this.pauseMs);
    }
    step(`Tutup daftar akun (${found.length} akun)`);
    // Leave the phone as found: close the sheet and confirm it is gone (one retry, never more).
    for (let attempt = 0; attempt < 2; attempt++) {
      await this.transport.back();
      await sleep(this.pauseMs);
      const after = classifyScreen(await this.transport.dump());
      if (after === 'OWN_PROFILE') break;
      if (attempt || after !== 'SWITCHER') return fail('Account list did not close to the profile');
    }
    if (!found.includes(active)) found.unshift(active);
    return { userId, ok: true, activeUsername: active, usernames: found, reason: reachedEnd ? null : 'End of the account list was not confirmed', steps };
  }
}
