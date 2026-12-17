import { execFile } from 'child_process';
import { promisify } from 'util';
import { androidAdbPath } from '../AndroidIdentityService';
import { androidRuntime } from '../AndroidRuntimeService';
import { isAdbSerial } from '../androidSerial';
import { AdbInstagramUiAdapter, UiNode } from '../instagram/AdbInstagramUiAdapter';
import type { SlotScanResult } from '../instagram/InstagramAccountScanner';

/**
 * Read-only inventory of the TikTok accounts saved on one Android user (app slot).
 *
 * Opens TikTok, goes to the own profile, opens the "Beralih akun" sheet (the blank dropdown at the
 * end of the name row) and reads every account row. Observed on TikTok 48.0.4 (Indonesian UI,
 * com.ss.android.ugc.trill) on a Redmi Note 9 Pro.
 *
 * HARD RULE: an injected tap on a switcher row does not switch the account on that phone; it
 * removed the tapped account from the phone's list (seen twice live, 16 Dec 2026). Inside the sheet
 * this scanner taps only "Tutup", and `guardTap` refuses any tap that lands on an account row.
 * Resource ids are obfuscated and change per release, so everything is matched on text/content-desc.
 */

import { TIKTOK_PACKAGES } from './tiktokPackages';
export { TIKTOK_PACKAGES };
/** TikTok usernames: letters, digits, underscore and period, up to 24 characters. */
export const TIKTOK_USERNAME_RE = /^[A-Za-z0-9._]{2,24}$/;
const HANDLE_RE = /^@([A-Za-z0-9._]{2,24})$/;
const SHEET_TITLE = /^(Beralih akun|Switch account)$/i;
const SHEET_CLOSE = /^(Tutup|Close)$/i;
const SHEET_END = /^(Tambah akun|Add account)$/i;
const PROFILE_TAB = /^(Profil|Profile)$/i;
const PROFILE_MENU = /^(Menu profil|Profile menu)$/i;
const LOGIN_TEXT = /^(Masuk ke TikTok|Daftar ke TikTok|Log in to TikTok|Sign up for TikTok|Gunakan nomor telepon\/email\/nama pengguna|Use phone \/ email \/ username)$/i;

export type TikTokScreen = 'OWN_PROFILE' | 'SWITCHER' | 'MAIN' | 'LOGIN' | 'UNKNOWN';
const label = (n: UiNode) => (n.contentDesc || n.text || '').trim();
const visible = (n: UiNode) => n.bounds.x2 > n.bounds.x1 && n.bounds.y2 > n.bounds.y1;

export function classifyTikTokScreen(nodes: UiNode[]): TikTokScreen {
  if (nodes.some((n) => SHEET_TITLE.test(label(n))) && nodes.some((n) => n.clickable && SHEET_CLOSE.test(label(n)))) return 'SWITCHER';
  if (nodes.some((n) => LOGIN_TEXT.test(label(n)))) return 'LOGIN';
  const tab = nodes.find((n) => n.clickable && PROFILE_TAB.test(n.contentDesc.trim()));
  const ownTab = nodes.some((n) => PROFILE_TAB.test(label(n)) && n.selected);
  if (tab && ownTab && ownHandle(nodes) && nodes.some((n) => PROFILE_MENU.test(label(n)))) return 'OWN_PROFILE';
  if (tab) return 'MAIN';
  return 'UNKNOWN';
}

/** The "@handle" line under the name on the own profile. */
export function ownHandle(nodes: UiNode[]): { username: string; node: UiNode } | null {
  for (const n of nodes) {
    const m = HANDLE_RE.exec(n.text.trim());
    if (m && visible(n)) return { username: m[1], node: n };
  }
  return null;
}

/**
 * The control that opens "Beralih akun". Two TikTok 48 layouts exist:
 *  - a separate dropdown at the right end of the name row, directly above the @handle (blank, or the
 *    other accounts' unread badge "10", "99+"); there the name button opens name editing instead;
 *  - no dropdown: the name and the unread badge are ONE button (text = name + badge digits) and tapping
 *    it opens the switcher. Live 17 Dec: on TikTok 48.0.4 a tap at the badge end opened it; on 48.2.3
 *    the badge ignored taps and only the name text worked. So the name text start is tapped first and
 *    the badge end is the one retry (see `switcherRetryPoint`).
 * The separate dropdown always wins when present.
 */
export function switcherOpener(nodes: UiNode[]): UiNode | null {
  const handle = ownHandle(nodes);
  if (!handle) return null;
  const top = handle.node.bounds.y1;
  const nameRow = (n: UiNode) => n.clickable && visible(n) && n.bounds.y2 <= top + 12 && n.bounds.y1 >= top - 220;
  const dropdown = nodes.filter((n) => nameRow(n) && (!label(n) || /^\d{1,3}\+?$/.test(label(n)))
    && n.bounds.x1 > handle.node.bounds.x1 && n.bounds.x2 - n.bounds.x1 < 220).sort((a, b) => b.bounds.x1 - a.bounds.x1)[0];
  if (dropdown) return dropdown;
  // The display name is free text: match the button by position (left-aligned, right above the @handle).
  const name = nodes.filter((n) => nameRow(n) && n.text.trim() && !HANDLE_RE.test(n.text.trim()) && Math.abs(n.bounds.x1 - handle.node.bounds.x1) <= 12)
    .sort((a, b) => b.bounds.y2 - a.bounds.y2)[0];
  if (!name) return null;
  // Tap point: the start of the name text (left edge + 46 px, inside even a 2-letter name).
  const x = Math.min(name.bounds.x2 - 1, name.bounds.x1 + 46);
  return { ...name, center: { x, y: name.center.y } };
}

/** Second tap point when the first opener tap did not open the list: the badge end of a name button. */
export function switcherRetryPoint(opener: UiNode): { x: number; y: number } {
  if (!opener.text.trim()) return opener.center;
  return { x: Math.max(opener.bounds.x1 + 1, opener.bounds.x2 - 40), y: opener.center.y };
}

export interface TikTokSwitcher { usernames: string[]; active: string | null; reachedEnd: boolean; rows: UiNode[]; close: UiNode | null }

/** Account rows of the sheet (content-desc = username), the selected one, and the close button. */
export function parseTikTokSwitcher(nodes: UiNode[]): TikTokSwitcher {
  const title = nodes.find((n) => SHEET_TITLE.test(label(n)) && visible(n));
  const top = title ? title.bounds.y1 - 80 : 0;
  // "Tutup" is also a valid-looking username: sheet controls are excluded by label first.
  const control = (s: string) => SHEET_END.test(s) || SHEET_CLOSE.test(s) || SHEET_TITLE.test(s);
  const rows = nodes.filter((n) => n.clickable && visible(n) && n.bounds.y1 >= top && TIKTOK_USERNAME_RE.test(n.contentDesc.trim())
    && !control(n.contentDesc.trim())).sort((a, b) => a.bounds.y1 - b.bounds.y1);
  const usernames: string[] = [];
  for (const row of rows) if (!usernames.includes(row.contentDesc.trim())) usernames.push(row.contentDesc.trim());
  const active = rows.find((r) => r.selected)?.contentDesc.trim() ?? null;
  const reachedEnd = nodes.some((n) => SHEET_END.test(label(n)) && visible(n));
  const close = nodes.find((n) => n.clickable && visible(n) && SHEET_CLOSE.test(label(n)) && n.bounds.y1 >= top) ?? null;
  return { usernames, active, reachedEnd, rows, close };
}

/** Refuses a tap that would land on an account row of an open switcher. */
export function guardTap(nodes: UiNode[], x: number, y: number): void {
  if (classifyTikTokScreen(nodes) !== 'SWITCHER') return;
  const hit = parseTikTokSwitcher(nodes).rows.find((r) => x >= r.bounds.x1 && x <= r.bounds.x2 && y >= r.bounds.y1 && y <= r.bounds.y2);
  if (hit) throw new Error(`Refused tap on TikTok account row @${hit.contentDesc.trim()} (it would remove the account from this phone)`);
}

export interface TikTokScanTransport {
  readonly packageName: string;
  launch(userId: number): Promise<void>;
  focusedUser(): Promise<number | null>;
  /** Throws while TikTok autoplays video (uiautomator cannot reach an idle state). */
  dump(): Promise<UiNode[]>;
  tap(x: number, y: number): Promise<void>;
  swipe(x: number, fromY: number, toY: number): Promise<void>;
  back(): Promise<void>;
  screenSize(): Promise<{ width: number; height: number }>;
}

const runFile = promisify(execFile);
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

export class AdbTikTokScanTransport implements TikTokScanTransport {
  private adapter?: AdbInstagramUiAdapter;
  constructor(private readonly serial: string, readonly packageName: string) {
    if (!isAdbSerial(serial)) throw new Error('Invalid ADB device serial');
    if (!(TIKTOK_PACKAGES as readonly string[]).includes(packageName)) throw new Error('Unknown TikTok package');
  }
  private async adb(args: string[], timeout = 20000) {
    const { stdout } = await runFile(androidAdbPath(), ['-s', this.serial, ...args], { timeout, windowsHide: true, maxBuffer: 8 * 1024 * 1024 });
    return String(stdout);
  }
  launch(userId: number) {
    this.adapter = new AdbInstagramUiAdapter(this.serial, undefined, userId);
    return androidRuntime.launchApp(this.serial, this.packageName, userId);
  }
  async focusedUser() {
    const out = await this.adb(['shell', 'dumpsys', 'window']).catch(() => '');
    const m = /mCurrentFocus=Window\{[^}]*?\s+u(\d+)\s+([\w.]+)\//.exec(out);
    return m && m[2] === this.packageName ? Number(m[1]) : null;
  }
  async dump() {
    if (!this.adapter) throw new Error('Scan slot not selected');
    return this.adapter.dumpHierarchy();
  }
  async tap(x: number, y: number) { await this.adb(['shell', 'input', 'tap', String(Math.round(x)), String(Math.round(y))]); }
  async swipe(x: number, fromY: number, toY: number) {
    await this.adb(['shell', 'input', 'swipe', String(Math.round(x)), String(Math.round(fromY)), String(Math.round(x)), String(Math.round(toY)), '600']);
  }
  async back() { await this.adb(['shell', 'input', 'keyevent', 'KEYCODE_BACK']); }
  async screenSize() {
    const out = await this.adb(['shell', 'wm', 'size']);
    const m = /Override size:\s*(\d+)x(\d+)/.exec(out) ?? /Physical size:\s*(\d+)x(\d+)/.exec(out);
    return m ? { width: Number(m[1]), height: Number(m[2]) } : { width: 1080, height: 2400 };
  }
}

export class TikTokAccountScanner {
  constructor(private readonly transport: TikTokScanTransport, private readonly pauseMs = 1500,
    private readonly onStep: (step: string) => void = () => undefined) {}

  /** null while the screen cannot be read (video playing, or the app still busy). */
  private async read(tries = 3): Promise<UiNode[] | null> {
    for (let i = 0; i < tries; i++) {
      try { return await this.transport.dump(); } catch { if (i < tries - 1) await sleep(this.pauseMs); }
    }
    return null;
  }

  private async tapNode(current: UiNode[], node: UiNode) {
    const y = Math.min(node.center.y, node.bounds.y2 - 4);
    guardTap(current, node.center.x, y);
    await this.transport.tap(node.center.x, y);
  }

  async scanSlot(userId: number): Promise<SlotScanResult & { platform: 'TikTok' }> {
    const steps: string[] = [];
    const step = (s: string) => { steps.push(s); this.onStep(s); };
    const result = (r: Omit<SlotScanResult, 'userId' | 'steps'>) => ({ ...r, userId, steps, platform: 'TikTok' as const });
    const fail = (reason: string) => result({ ok: false, activeUsername: null, usernames: [], reason });

    step(`Buka TikTok (${userId === 0 ? 'utama' : `user ${userId}`})`);
    await this.transport.launch(userId);
    await sleep(this.pauseMs * 3);
    if (await this.transport.focusedUser() !== userId) return fail(`TikTok user ${userId} did not come to the foreground`);

    // Reach the own profile: at most 6 moves, never a tap on an unrecognised control.
    let nodes: UiNode[] | null = null;
    let screen: TikTokScreen = 'UNKNOWN';
    let blind = 0, backs = 0, waits = 0;
    for (let attempt = 0; attempt < 9; attempt++) {
      nodes = await this.read();
      if (!nodes) {
        // For You feed / a playing video. One Back leaves a video; then tap the Profile tab by position.
        if (!backs) { backs++; step('Layar video, kembali'); await this.transport.back(); }
        else if (blind < 2) {
          blind++;
          const { width, height } = await this.transport.screenSize();
          step('Buka tab Profil'); await this.transport.tap(width * 0.9, height - height / 12);
        } else return fail('TikTok screen could not be read (video playing); open the TikTok profile and scan again');
        await sleep(this.pauseMs * 1.5);
        continue;
      }
      screen = classifyTikTokScreen(nodes);
      if (screen === 'OWN_PROFILE') break;
      if (screen === 'LOGIN') return fail('TikTok shows a login screen in this slot');
      if (screen === 'SWITCHER') {
        const close = parseTikTokSwitcher(nodes).close;
        if (!close) return fail('Account list open without a close button');
        step('Tutup daftar akun yang masih terbuka'); await this.tapNode(nodes, close);
      } else if (screen === 'MAIN') {
        const tab = nodes.find((n) => n.clickable && PROFILE_TAB.test(n.contentDesc.trim()))!;
        step('Buka tab Profil'); await this.tapNode(nodes, tab);
      } else if (waits < 3) { waits++; step('Menunggu TikTok selesai terbuka'); await sleep(this.pauseMs * 2); continue; }
      else return fail('Unrecognised TikTok screen; review the phone');
      await sleep(this.pauseMs);
    }
    if (screen !== 'OWN_PROFILE' || !nodes) return fail('Could not reach the TikTok profile within 9 steps');

    const handle = ownHandle(nodes)!;
    step(`Akun aktif: @${handle.username}`);
    const opener = switcherOpener(nodes);
    if (!opener) return result({ ok: true, activeUsername: handle.username, usernames: [handle.username], reason: 'Account list button not found; only the active account was read' });

    step('Buka daftar akun');
    await this.tapNode(nodes, opener);
    await sleep(this.pauseMs * 1.5);
    // One retry while the profile is still showing: the first tap after the profile appears can be
    // swallowed, and on some versions only one part of the name button reacts.
    let opened = await this.read();
    if (opened && classifyTikTokScreen(opened) === 'OWN_PROFILE') {
      step('Buka daftar akun (ulang)');
      const p = switcherRetryPoint(opener);
      guardTap(opened, p.x, p.y);
      await this.transport.tap(p.x, p.y);
      await sleep(this.pauseMs * 1.5);
      opened = await this.read();
    }
    const found: string[] = [];
    let active: string | null = null, reachedEnd = false, stagnant = 0, last: UiNode[] | null = null;
    for (let page = 0; page < 10; page++) {
      const sheet = page ? await this.read() : opened;
      if (!sheet || classifyTikTokScreen(sheet) !== 'SWITCHER') {
        if (!page) {
          if (sheet && classifyTikTokScreen(sheet) !== 'OWN_PROFILE') { step('Kembali ke profil'); await this.transport.back(); }
          return result({ ok: true, activeUsername: handle.username, usernames: [handle.username], reason: 'Account list did not open; only the active account was read' });
        }
        break;
      }
      last = sheet;
      const parsed = parseTikTokSwitcher(sheet);
      const before = found.length;
      for (const name of parsed.usernames) if (!found.includes(name)) found.push(name);
      active = parsed.active ?? active;
      reachedEnd = parsed.reachedEnd;
      stagnant = found.length === before ? stagnant + 1 : 0;
      if (reachedEnd || stagnant >= 2 || !parsed.rows.length) break;
      step(`Gulir daftar (${found.length} akun)`);
      const rows = parsed.rows;
      const { width } = await this.transport.screenSize();
      // A long, slow swipe is a scroll, never a click (movement far beyond the touch slop).
      await this.transport.swipe(width / 2, rows[rows.length - 1].center.y, Math.max(rows[0].bounds.y1, rows[rows.length - 1].center.y - 700));
      await sleep(this.pauseMs);
    }

    step(`Tutup daftar akun (${found.length} akun)`);
    let closed = false;
    for (let attempt = 0; attempt < 2 && !closed; attempt++) {
      const close = last ? parseTikTokSwitcher(last).close : null;
      if (close && last && !attempt) await this.tapNode(last, close);
      else await this.transport.back();
      await sleep(this.pauseMs);
      const after = await this.read(4);
      if (after && classifyTikTokScreen(after) === 'OWN_PROFILE') closed = true;
      else if (after && classifyTikTokScreen(after) === 'SWITCHER') last = after;
    }
    if (!closed) return fail('Account list did not close to the profile; review the phone');
    if (!found.includes(handle.username)) found.unshift(handle.username);
    const mismatch = active && active !== handle.username ? `Selected row @${active} differs from profile @${handle.username}` : null;
    return result({ ok: true, activeUsername: handle.username, usernames: found,
      reason: mismatch ?? (reachedEnd ? null : 'End of the account list was not confirmed') });
  }
}
