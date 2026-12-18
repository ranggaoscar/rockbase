import { execFile } from 'child_process';
import { promises as fs } from 'fs';
import path from 'path';
import { promisify } from 'util';
import { androidAdbPath } from '../AndroidIdentityService';
import { androidRuntime } from '../AndroidRuntimeService';
import { isAdbSerial } from '../androidSerial';
import { swipeArgs, tapArgs } from '../androidTouch';
import { ensureGalleryAccess } from '../androidGallery';
import { inputTextCommand, parseInputTarget, parseRawScreencap, parseUiXml, RawScreen, UiDumpUnavailableError, UiNode } from '../instagram/AdbInstagramUiAdapter';
import {
  InstagramImageSelection, InstagramPreparedState, InstagramPublishExpectation, InstagramPublishNotApprovedError,
  InstagramPublishVerification, InstagramScreenExpectationError, InstagramSecurityError, InstagramSecurityState, InstagramUiAdapter,
} from '../instagram/InstagramUiAdapter';
import type { ReelPublish } from '../instagram/ReelPublish';
import { classifyTikTokScreen, ownHandle, parseTikTokSwitcher, switcherOpener, switcherRetryPoint, TIKTOK_USERNAME_RE } from './TikTokAccountScanner';
import { TIKTOK_PACKAGES } from './tiktokPackages';

/**
 * TikTok photo post on a real phone, behind the same adapter contract as Instagram so the proven
 * worker (identity, single Share boundary, daily limit, verification, evidence) runs unchanged.
 *
 * Observed live on TikTok 48.0.4 (com.ss.android.ugc.trill, Indonesian UI, Redmi Note 9 Pro), 17 Dec 2026:
 *   profile → "Buat" tab → camera → gallery (upload_hot_area) → album "RockBase" (exactly 1 item) →
 *   selection circle → "Berikutnya" → editor (auto song pill "dreamcore ✕" → ✕ → "Tambah suara") →
 *   "Berikutnya" → post screen (title + description EditTexts, "Draf" / "Posting").
 *
 * Hard rules:
 * - "Story Anda" sits next to "Berikutnya" in the editor and publishes a Story at once: every tap is
 *   checked against its box and refused when it would land there.
 * - Account switching taps the CENTER OF THE USERNAME TEXT of exactly one switcher row, as a short
 *   press, only above "Tambah akun". (An instant `input tap` there removed accounts on 16 Dec; the
 *   press-and-release used here switched and kept all six accounts, both directions.)
 * - Posting is pressed at most once, only with ANDROID_PUBLISH_APPROVED=true; the worker enforces the
 *   at-most-once boundary in the database before calling pressShare.
 * - A composer left open by an earlier run is closed with force-stop (nothing is published by it).
 * - Resource ids are obfuscated per release: screens are matched on text / content-desc, plus the few
 *   ids that stayed stable (upload_hot_area, tv_title, tv_top_text, tv_play_count, upload_work).
 */

const ID = (name: string) => new RegExp(`:id/${name}$`);
/** True for TikTok's own placeholder in an empty description field (never for text someone typed). */
export const isDescriptionHint = (text: string) => T.hint.test(text.trim());
const label = (n: UiNode) => (n.contentDesc || n.text || '').trim();
const visible = (n: UiNode) => n.bounds.x2 > n.bounds.x1 && n.bounds.y2 > n.bounds.y1;
const inside = (n: UiNode, x: number, y: number) => x >= n.bounds.x1 && x <= n.bounds.x2 && y >= n.bounds.y1 && y <= n.bounds.y2;
const isText = (n: UiNode, re: RegExp) => re.test(n.text.trim());
const isDesc = (n: UiNode, re: RegExp) => re.test(n.contentDesc.trim());
const delay = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const normalizeCaption = (value: string) => value.replace(/\r\n?/g, '\n').trim();

const T = {
  create: /^(Buat|Create)$/i,
  home: /^(Beranda|Home)$/i,
  profile: /^(Profil|Profile)$/i,
  camera: /^(KAMERA|CAMERA)$/,
  next: /^(Berikutnya|Next)$/i,
  story: /^(Story Anda|Your Story)$/i,
  noSound: /^(Tambah suara|Add sound)$/i,
  close: /^(Tutup|Close)$/i,
  post: /^(Posting|Post)$/i,
  drafts: /^(Draf|Drafts?)$/i,
  all: /^(Semua|All)$/i,
  photo: /^(Foto|Photos?)$/i,
  cover: /^(Sampul|Cover|Edit sampul|Edit cover)$/i,
  videoCover: /^(Edit sampul|Edit cover)$/i,
  emptyGrid: /^(Unggah|Upload)$/i,
  videoTab: /^(Video|Videos|Postingan|Posts)$/i,
  // Placeholder text read back from the empty field. 48.2.3 English: "Writing a long description can help get 3x more views...".
  hint: /^(Buat deskripsi|Tambah deskripsi|Tambahkan deskripsi|Add description|Describe your|Writ(e|ing) a long description)/i,
  album: 'RockBase',
};

export interface TikTokUiTransport {
  readonly userId: number;
  launch(): Promise<void>;
  warmRelaunch(): Promise<void>;
  forceStop(): Promise<void>;
  /** Focused window: Android user and package, or null. */
  focused(): Promise<{ user: number; pkg: string } | null>;
  /** Throws UiDumpUnavailableError while video autoplays (the For You feed). */
  dump(): Promise<UiNode[]>;
  tap(x: number, y: number): Promise<void>;
  swipe(x1: number, y1: number, x2: number, y2: number, durationMs: number): Promise<void>;
  back(): Promise<void>;
  key(code: 'KEYCODE_ENTER' | 'KEYCODE_SPACE'): Promise<void>;
  sendText(line: string): Promise<void>;
  keyboardShown(): Promise<boolean>;
  screenSize(): Promise<{ width: number; height: number }>;
  screenshot(): Promise<Buffer>;
  /** Raw RGBA frame: for the resume banner, which TikTok draws outside the accessibility tree. */
  screenRaw(): Promise<RawScreen>;
  ensureGalleryAccess(): Promise<string[]>;
  packageName(): Promise<string>;
}

const runFile = promisify(execFile);

export class AdbTikTokUiTransport implements TikTokUiTransport {
  private pkg: string | null;
  constructor(private readonly serial: string, readonly userId = 0, packageName?: string) {
    if (!isAdbSerial(serial)) throw new Error('Invalid ADB device serial');
    if (packageName && !(TIKTOK_PACKAGES as readonly string[]).includes(packageName)) throw new Error('Unknown TikTok package');
    this.pkg = packageName ?? null;
  }
  private async adb(args: string[], timeout = 20000) {
    const { stdout } = await runFile(androidAdbPath(), ['-s', this.serial, ...args], { timeout, windowsHide: true, maxBuffer: 16 * 1024 * 1024 });
    return String(stdout);
  }
  async packageName() {
    if (this.pkg) return this.pkg;
    for (const candidate of TIKTOK_PACKAGES) {
      if (await androidRuntime.packageInstalled(this.serial, candidate, this.userId)) { this.pkg = candidate; return candidate; }
    }
    throw new InstagramScreenExpectationError(`TikTok is not installed for Android user ${this.userId}`);
  }
  async launch() { await androidRuntime.launchApp(this.serial, await this.packageName(), this.userId); }
  async forceStop() { await this.adb(['shell', 'am', 'force-stop', '--user', String(this.userId), await this.packageName()]); }
  async focused() {
    const out = await this.adb(['shell', 'dumpsys', 'window']).catch(() => '');
    const m = /mCurrentFocus=Window\{[^}]*?\s+u(\d+)\s+([\w.]+)\//.exec(out);
    return m ? { user: Number(m[1]), pkg: m[2] } : null;
  }
  async warmRelaunch() {
    await this.adb(['shell', 'input', 'keyevent', 'KEYCODE_HOME']);
    await delay(1500);
    await this.launch();
    await delay(4000);
  }
  async dump() {
    const remote = '/sdcard/rockbase-ui-dump.xml';
    let out = '';
    let refocused = false;
    for (let attempt = 0; attempt < 3; attempt++) {
      // uiautomator reports "null root node" on stderr (MIUI adds a stack trace there too): read both.
      const r = await runFile(androidAdbPath(), ['-s', this.serial, 'shell', `rm -f ${remote}; uiautomator dump ${remote}`],
        { timeout: 30000, windowsHide: true, maxBuffer: 16 * 1024 * 1024 });
      out = `${r.stdout}\n${r.stderr}`;
      if (/dumped to/i.test(out)) return parseUiXml(await this.adb(['shell', 'cat', remote]));
      // After an account switch TikTok rebuilds its activity and accessibility keeps a stale root
      // ("null root node", for minutes). Home + warm relaunch resumes the same screen with a fresh
      // window, after which dumps work (live 17 Dec). The notification shade does NOT work: it leaves
      // the status bar as the active window.
      if (/null root node/i.test(out) && !refocused) {
        refocused = true;
        await this.warmRelaunch();
      } else if (attempt === 1) break;
    }
    const reason = out.split(/\r?\n/).map((l) => l.trim()).find((l) => /^ERROR|idle state|null root/i.test(l));
    throw new UiDumpUnavailableError(reason || out.trim().split(/\r?\n/).pop() || 'no output');
  }
  async tap(x: number, y: number) { await this.adb(['shell', ...tapArgs(x, y)]); }
  async swipe(x1: number, y1: number, x2: number, y2: number, ms: number) { await this.adb(['shell', ...swipeArgs(x1, y1, x2, y2, ms)]); }
  async back() { await this.adb(['shell', 'input', 'keyevent', 'KEYCODE_BACK']); }
  async key(code: 'KEYCODE_ENTER' | 'KEYCODE_SPACE') { await this.adb(['shell', 'input', 'keyevent', code]); }
  async sendText(line: string) { await this.adb(['shell', inputTextCommand(line)]); }
  async keyboardShown() { return parseInputTarget(await this.adb(['shell', 'dumpsys', 'input_method']).catch(() => '')).shown; }
  async screenSize() {
    const out = await this.adb(['shell', 'wm', 'size']);
    const m = /Override size:\s*(\d+)x(\d+)/.exec(out) ?? /Physical size:\s*(\d+)x(\d+)/.exec(out);
    return m ? { width: Number(m[1]), height: Number(m[2]) } : { width: 1080, height: 2400 };
  }
  async screenshot() { return androidRuntime.screenshot(this.serial); }
  async screenRaw() {
    const { stdout } = await runFile(androidAdbPath(), ['-s', this.serial, 'exec-out', 'screencap'],
      { encoding: 'buffer', timeout: 20000, windowsHide: true, maxBuffer: 64 * 1024 * 1024 });
    return parseRawScreencap(stdout as unknown as Buffer);
  }
  async ensureGalleryAccess() { return ensureGalleryAccess((args) => this.adb(args), this.userId, await this.packageName()); }
}

export type TikTokScreenKind = 'LOGIN' | 'SWITCHER' | 'OWN_PROFILE' | 'MAIN' | 'POST' | 'EDITOR' | 'ALBUMS' | 'PICKER' | 'CAMERA' | 'UNKNOWN';

/** Album rows of the picker's album list: a name with its item count right below it. */
export function albumRows(nodes: UiNode[]): { name: UiNode; count: number }[] {
  const out: { name: UiNode; count: number }[] = [];
  for (const name of nodes) {
    if (!visible(name) || !name.text.trim() || name.clickable) continue;
    const count = nodes.find((m) => m !== name && /^\d+$/.test(m.text.trim()) && Math.abs(m.bounds.x1 - name.bounds.x1) <= 6
      && m.bounds.y1 - name.bounds.y2 >= 0 && m.bounds.y1 - name.bounds.y2 <= 30);
    if (count) out.push({ name, count: Number(count.text.trim()) });
  }
  return out;
}

export function classifyTikTokPostScreen(nodes: UiNode[]): TikTokScreenKind {
  const base = classifyTikTokScreen(nodes);
  if (base === 'LOGIN' || base === 'SWITCHER') return base;
  const hasEdit = nodes.some((n) => (n.className ?? '').endsWith('EditText') && visible(n));
  if (hasEdit && nodes.some((n) => n.clickable && isText(n, T.post)) && nodes.some((n) => isText(n, T.drafts))) return 'POST';
  if (nodes.some((n) => isText(n, T.story)) && nodes.some((n) => isText(n, T.next)) && nodes.some((n) => ID('tv_top_text').test(n.resourceId))) return 'EDITOR';
  const picker = nodes.some((n) => ID('tv_title').test(n.resourceId)) && nodes.some((n) => isText(n, T.all)) && nodes.some((n) => isText(n, T.photo));
  if (picker && albumRows(nodes).length >= 2) return 'ALBUMS';
  if (picker) return 'PICKER';
  if (nodes.some((n) => ID('upload_hot_area').test(n.resourceId)) && nodes.some((n) => isText(n, T.camera))) return 'CAMERA';
  if (base === 'OWN_PROFILE' || base === 'MAIN') return base;
  return 'UNKNOWN';
}

/** TikTok 48.0.4: the frozen two-dot loader is absent from XML. Only match the measured layout. */
export function gallerySpinner({ width, height, rgba }: RawScreen): boolean {
  if (width !== 1080 || height !== 2400 || rgba.length !== width * height * 4) return false;
  const near = (x: number, r: number, g: number, b: number) => {
    const i = (1139 * width + x) * 4;
    return Math.abs(rgba[i] - r) <= 8 && Math.abs(rgba[i + 1] - g) <= 8 && Math.abs(rgba[i + 2] - b) <= 8;
  };
  // The two dots swap places while animating (18 Dec: all three HP-1 stalls were caught cyan-left).
  const pink = (x: number) => near(x, 254, 44, 85);
  const cyan = (x: number) => near(x, 37, 244, 238);
  return [456, 503, 581, 624].every(x => near(x, 54, 58, 65))
    && ((pink(522) && cyan(555)) || (cyan(522) && pink(555)));
}

/** The clickable container of the editor's "Story Anda" button (a tap there publishes a Story). */
export function storyBox(nodes: UiNode[]): UiNode['bounds'] | null {
  const text = nodes.find((n) => isText(n, T.story) && visible(n));
  if (!text) return null;
  const box = nodes.filter((n) => n.clickable && inside(n, text.center.x, text.center.y))
    .sort((a, b) => (a.bounds.x2 - a.bounds.x1) - (b.bounds.x2 - b.bounds.x1))[0];
  return box?.bounds ?? text.bounds;
}

/** Throws when (x, y) would land on "Story Anda" (its box extends below the clipped accessibility bounds). */
export function guardStory(nodes: UiNode[], x: number, y: number): void {
  const box = storyBox(nodes);
  if (box && x >= box.x1 - 12 && x <= box.x2 + 12 && y >= box.y1 - 24) {
    throw new InstagramScreenExpectationError('Refused a tap on "Story Anda" (it would publish a Story)');
  }
}

/** The clickable container that holds a text node (bottom bar buttons expose the label as a child). */
function containerOf(nodes: UiNode[], text: UiNode): UiNode | null {
  if (text.clickable) return text;
  return nodes.filter((n) => n.clickable && visible(n) && inside(n, text.center.x, text.center.y))
    .sort((a, b) => (a.bounds.x2 - a.bounds.x1) * (a.bounds.y2 - a.bounds.y1) - (b.bounds.x2 - b.bounds.x1) * (b.bounds.y2 - b.bounds.y1))[0] ?? null;
}

/** The description EditText of the post screen: the tallest editable field. */
export function descriptionField(nodes: UiNode[]): UiNode | null {
  return nodes.filter((n) => (n.className ?? '').endsWith('EditText') && visible(n))
    .sort((a, b) => (b.bounds.y2 - b.bounds.y1) - (a.bounds.y2 - a.bounds.y1))[0] ?? null;
}

/**
 * Safe tap point for a switcher row: the center of the row's username text. Refused unless exactly one
 * row and one text node match, the point lies inside that row and strictly above "Tambah akun".
 */
export function switcherRowPoint(nodes: UiNode[], username: string): { x: number; y: number } | null {
  const target = username.toLowerCase();
  const parsed = parseTikTokSwitcher(nodes);
  const rows = parsed.rows.filter((r) => r.contentDesc.trim().toLowerCase() === target);
  if (!rows.length) return null;
  if (rows.length > 1) throw new InstagramScreenExpectationError(`Account @${target} appears twice in the switcher`);
  const row = rows[0];
  const texts = nodes.filter((n) => visible(n) && n.text.trim().toLowerCase() === target && inside(row, n.center.x, n.center.y));
  if (texts.length !== 1) throw new InstagramScreenExpectationError(`Unsafe switcher row for @${target}: name text not found exactly once`);
  const add = nodes.find((n) => visible(n) && /^(Tambah akun|Add account)$/i.test(label(n)));
  const { x, y } = texts[0].center;
  const rowHeight = row.bounds.y2 - row.bounds.y1;
  const tallest = Math.max(...parsed.rows.map((r) => r.bounds.y2 - r.bounds.y1));
  if (!inside(row, x, y) || (add && y >= add.bounds.y1) || rowHeight < tallest * 0.6) {
    throw new InstagramScreenExpectationError(`Unsafe switcher row for @${target}; review the phone`);
  }
  return { x, y };
}

/**
 * "Lanjut mengedit postingan ini?" [Simpan draf] [Edit]: after TikTok was closed with a post open it shows
 * this card over the top of the profile, OUTSIDE the accessibility tree, right where the name button is.
 * Found by its wide TikTok-red "Edit" pill in the top band (a profile has no red control that wide there).
 * Returns the row of the pill, or null.
 */
export function resumeBannerRow(screen: RawScreen): number | null {
  const { width, height, rgba } = screen;
  const red = (i: number) => rgba[i] > 200 && rgba[i + 1] < 100 && rgba[i + 2] > 50 && rgba[i + 2] < 150;
  for (let y = Math.round(height * 0.04); y < Math.round(height * 0.2); y += 2) {
    let run = 0, best = 0;
    for (let x = 0; x < width; x++) {
      run = red((y * width + x) * 4) ? run + 1 : 0;
      if (run > best) best = run;
    }
    if (best >= width * 0.23) return y;
  }
  return null;
}

/**
 * Optional TikTok sheets that only ask for something (never required to post). Whitelisted by title;
 * the only control ever pressed is the sheet's own close button. Nothing is typed into them.
 */
const OPTIONAL_SHEETS = /^(Tambah nomor telepon|Add phone number)$/i;
export function optionalSheetClose(nodes: UiNode[]): UiNode | null {
  const title = nodes.find((n) => visible(n) && OPTIONAL_SHEETS.test(n.text.trim()));
  if (!title) return null;
  const closes = nodes.filter((n) => n.clickable && visible(n) && isDesc(n, T.close)
    && n.bounds.y2 <= title.bounds.y1 + 20 && n.bounds.y1 >= title.bounds.y1 - 260 && n.center.x > title.center.x);
  return closes.length === 1 ? closes[0] : null;
}

/**
 * Marketing e-mail opt-in over the For You feed (HP-1, 18 Dec): "Dapatkan info terbaru melalui email Anda?"
 * [Dapatkan info terbaru]. Its close ✕ carries no label: the one small clickable, text-free control in the
 * panel's top-right, above the title. Only that ✕ is ever pressed; when it is not found, nothing is.
 */
const EMAIL_OPT_IN = /^Dapatkan info terbaru melalui email Anda\?$/;
export function emailOptInClose(nodes: UiNode[]): UiNode | null {
  const title = nodes.find((n) => visible(n) && EMAIL_OPT_IN.test(n.text.trim()));
  if (!title) return null;
  const closes = nodes.filter((n) => n.clickable && visible(n) && !n.text.trim() && (!n.contentDesc.trim() || isDesc(n, T.close))
    && n.bounds.x2 - n.bounds.x1 <= 220 && n.bounds.y2 - n.bounds.y1 <= 220
    && n.bounds.y2 <= title.bounds.y1 && n.bounds.y1 >= title.bounds.y1 - 500 && n.bounds.x1 >= title.center.x);
  return closes.length === 1 ? closes[0] : null;
}

/**
 * TikTok terms-update notice (HP-7D73, 48.2.3 English, 18 Dec): "Updates to our Terms" with a single [OK];
 * system Back does not close it. The owner approved acknowledging this notice on every TikTok account
 * (18 Dec). Only that exact title, and only the one "OK" button inside the same dialog, is ever pressed.
 */
const plain = (s: string) => s.replace(/[\u200b-\u200f\u202a-\u202e\u2060\ufeff]/g, '').trim();
const TERMS_NOTICE = /^Updates to our Terms$/;
export function termsNoticeOk(nodes: UiNode[]): UiNode | null {
  const title = nodes.find((n) => visible(n) && TERMS_NOTICE.test(plain(n.text)));
  if (!title) return null;
  const dialog = nodes.find((n) => isDesc(n, /^Dialog$/) && inside(n, title.center.x, title.center.y));
  if (!dialog) return null;
  const oks = nodes.filter((n) => n.clickable && visible(n) && plain(n.text) === 'OK' && inside(dialog, n.center.x, n.center.y));
  const others = nodes.filter((n) => /Button$/.test(n.className ?? '') && visible(n) && inside(dialog, n.center.x, n.center.y) && plain(n.text) !== 'OK');
  return oks.length === 1 && !others.length ? oks[0] : null;
}

/**
 * Informational sheet over the own profile (HP-7D73, 48.2.3 English, 18 Dec): "Viewer history turned on"
 * with a Viewer history switch, [Save] and a ✕ in its top-right. Closing it keeps the account's current
 * setting. Only the ✕ is pressed — never the switch, never Save. Seen on a screenshot only so far: when the
 * ✕ is not exactly one small control above the title, nothing is pressed (the job stops for review).
 */
const INFO_SHEETS = /^(Viewer history turned on)$/;
export function infoSheetClose(nodes: UiNode[]): UiNode | null {
  const title = nodes.find((n) => visible(n) && INFO_SHEETS.test(plain(n.text)));
  if (!title) return null;
  const closes = nodes.filter((n) => n.clickable && visible(n) && !plain(n.text) && (!n.contentDesc.trim() || isDesc(n, T.close))
    && n.bounds.x2 - n.bounds.x1 <= 220 && n.bounds.y2 - n.bounds.y1 <= 220
    && n.bounds.y2 <= title.bounds.y1 && n.bounds.y1 >= title.bounds.y1 - 900 && n.bounds.x1 >= title.bounds.x2 - 40);
  return closes.length === 1 ? closes[0] : null;
}

/**
 * Prompts TikTok (or MIUI on its behalf) shows after a post or a switch. Each is matched on its exact
 * wording and answered with its refusal / close control only; nothing is ever allowed or filled in.
 * `system` = drawn by MIUI's permission manager, not by TikTok (focus is on that dialog).
 */
const MIUI_PERMISSION = 'com.lbe.security.miui';
export function promptDismissal(nodes: UiNode[]): { node: UiNode; what: string; system: boolean } | null {
  const sheet = optionalSheetClose(nodes);
  if (sheet) return { node: sheet, what: 'phone number sheet', system: false };
  const email = emailOptInClose(nodes);
  if (email) return { node: email, what: 'e-mail updates prompt', system: false };
  const info = infoSheetClose(nodes);
  if (info) return { node: info, what: 'viewer history sheet', system: false };
  const terms = termsNoticeOk(nodes);
  if (terms) return { node: terms, what: 'terms update notice (owner-approved OK)', system: false };
  // 48.2.3 English (HP-7D73, 18 Dec): "TikTok is more fun with friends. By syncing your phone contacts, ..." [Don't allow][OK].
  const contacts = nodes.some((n) => visible(n) && /izinkan akses ke kontak Anda|allow access to your contacts|By syncing your phone contacts/i.test(plain(n.text)));
  if (contacts) {
    const deny = nodes.filter((n) => n.clickable && visible(n) && /^(Jangan izinkan|Don['\u2019]t allow)$/i.test(plain(n.text)));
    if (deny.length === 1) return { node: deny[0], what: 'contacts prompt', system: false };
  }
  // 48.2.3 English (HP-7D73, 18 Dec, over the feed after a switch): "Link email" / "Get discovered by people you
  // may know ... by linking your Android email addresses." [Not now][OK]. Only "Not now"; OK is never pressed.
  if (nodes.some((n) => visible(n) && /^(Link email|Tautkan email)$/i.test(plain(n.text)))
    && nodes.some((n) => visible(n) && /linking your Android email|menautkan alamat email Android/i.test(plain(n.text)))) {
    const later = nodes.filter((n) => n.clickable && visible(n) && /^(Not now|Lain kali|Jangan sekarang)$/i.test(plain(n.text)));
    if (later.length === 1) return { node: later[0], what: 'link e-mail prompt', system: false };
  }
  const shortcut = nodes.some((n) => n.resourceId === `${MIUI_PERMISSION}:id/permission_group_title` && /pintasan ke Layar utama|home screen shortcut/i.test(n.text));
  if (shortcut) {
    const deny = nodes.filter((n) => n.clickable && visible(n) && n.resourceId === `${MIUI_PERMISSION}:id/button2` && /^(Tolak|Deny|Reject)\b/i.test(n.text.trim()));
    if (deny.length === 1) return { node: deny[0], what: 'home screen shortcut request', system: true };
  }
  return null;
}

/**
 * "Posting video secara publik?" [Posting Sekarang] [Batalkan]: TikTok's confirmation on an account's
 * first public post. Pressing "Posting Sekarang" IS the publish action already approved; the button is
 * returned only for that exact dialog.
 */
export function publicPostConfirm(nodes: UiNode[]): UiNode | null {
  if (!nodes.some((n) => visible(n) && /^(Posting (video|foto|postingan) secara publik\?|Post (video|photo)s? publicly\?)$/i.test(n.text.trim()))) return null;
  const now = nodes.filter((n) => n.clickable && visible(n) && /^(Posting Sekarang|Post now)$/i.test(n.text.trim()));
  return now.length === 1 ? now[0] : null;
}

/** Profile grid: 0 for the empty state, the tile count when the whole grid is on screen, else null. */
export function readGrid(nodes: UiNode[], screenHeight: number): number | null {
  if (nodes.some((n) => visible(n) && (isText(n, T.emptyGrid) || ID('upload_work').test(n.resourceId)))) return 0;
  const tiles = nodes.filter((n) => visible(n) && ID('tv_play_count').test(n.resourceId));
  if (!tiles.length) return null;
  const lowest = Math.max(...tiles.map((t) => t.bounds.y2));
  // A grid that reaches the bottom of the screen may continue below it: the count is unknown.
  return lowest > screenHeight * 0.82 ? null : tiles.length;
}

export class TikTokPostAdapter implements InstagramUiAdapter {
  private tabs: { profile?: { x: number; y: number }; home?: { x: number; y: number } } = {};
  galleryGranted: string[] = [];
  /** Prompts answered during this session (refusals / closes only), for the job evidence. */
  dismissed: string[] = [];

  constructor(private readonly transport: TikTokUiTransport, private readonly pauseMs = 1500,
    private readonly random: () => number = Math.random) {}

  static forDevice(serial: string, userId = 0): TikTokPostAdapter {
    return new TikTokPostAdapter(new AdbTikTokUiTransport(serial, userId));
  }

  // ── reading ──────────────────────────────────────────────────────────────────────────────────
  private async read(tries = 3): Promise<UiNode[] | null> {
    for (let i = 0; i < tries; i++) {
      try { return await this.transport.dump(); } catch (error) {
        if (!(error instanceof UiDumpUnavailableError)) throw error;
        if (i < tries - 1) await delay(this.pauseMs);
      }
    }
    return null;
  }

  private async waitFor(want: TikTokScreenKind[], failure: string, attempts = 8): Promise<UiNode[]> {
    for (let i = 0; i < attempts; i++) {
      const nodes = await this.read(1);
      if (nodes) {
        const kind = classifyTikTokPostScreen(nodes);
        if (kind === 'LOGIN') throw new InstagramSecurityError('LOGIN_REQUIRED', 'TikTok shows a login screen; sign in manually on the phone');
        if (want.includes(kind)) return nodes;
      }
      await delay(this.pauseMs);
    }
    throw new InstagramScreenExpectationError(failure);
  }

  private async ownsForeground(): Promise<boolean> {
    const f = await this.transport.focused();
    return !!f && f.user === this.transport.userId && f.pkg === await this.transport.packageName();
  }

  private async requireForeground() {
    // Activity changes (e.g. Back from the video editor to the gallery) leave no focused window for a moment.
    for (let i = 0; i < 3; i++) {
      if (await this.ownsForeground()) return;
      await delay(Math.min(500, this.pauseMs));
    }
    throw new InstagramScreenExpectationError('TikTok (this app slot) is not in the foreground');
  }

  private rememberTabs(nodes: UiNode[]) {
    const tab = (re: RegExp) => nodes.find((n) => n.clickable && isDesc(n, re) && n.bounds.y1 > 1500);
    const p = tab(T.profile); const h = tab(T.home);
    if (p) this.tabs.profile = p.center;
    if (h) this.tabs.home = h.center;
  }

  private async tapPoint(nodes: UiNode[] | null, x: number, y: number) {
    if (nodes) guardStory(nodes, x, y);
    await this.requireForeground();
    await this.transport.tap(x, y);
  }

  /**
   * Tap a navigation control and wait for the next screen. Re-tapped (at most twice) only while the
   * screen is still exactly the source screen: a dropped touch changes nothing.
   */
  private async navigate(nodes: UiNode[], point: { x: number; y: number }, source: TikTokScreenKind, want: TikTokScreenKind[], failure: string) {
    for (let tap = 1; tap <= 3; tap++) {
      await this.tapPoint(nodes, point.x, point.y);
      try { return await this.waitFor(want, failure, tap === 3 ? 8 : 4); } catch (error) {
        if (!(error instanceof InstagramScreenExpectationError) || tap === 3) throw error;
      }
      const now = await this.read(2);
      if (!now) throw new InstagramScreenExpectationError(failure);
      const kind = classifyTikTokPostScreen(now);
      if (want.includes(kind)) return now;
      if (kind !== source) throw new InstagramScreenExpectationError(`${failure} (screen changed to ${kind})`);
      nodes = now;
    }
    throw new InstagramScreenExpectationError(failure);
  }

  /** Reach the own profile without Back (Back on the main feed leaves TikTok). */
  private async toProfile(): Promise<UiNode[]> {
    let waits = 0, blind = 0;
    for (let attempt = 0; attempt < 10; attempt++) {
      const nodes = await this.read(2);
      if (!nodes) {
        // For You feed: undumpable while video plays. Tap the Profile tab where it was last seen.
        if (blind++ >= 3) throw new InstagramScreenExpectationError('TikTok screen could not be read (video playing)');
        const { width, height } = await this.transport.screenSize();
        const p = this.tabs.profile ?? { x: Math.round(width * 0.9), y: Math.round(height - height / 12) };
        await this.tapPoint(null, p.x, p.y);
        await delay(this.pauseMs * 2);
        continue;
      }
      if (await this.dismissPrompt(nodes)) { await delay(this.pauseMs * 1.5); continue; }
      const kind = classifyTikTokPostScreen(nodes);
      if (kind === 'OWN_PROFILE') {
        this.rememberTabs(nodes);
        if (await this.dismissResumeBanner()) continue; // re-read the profile under the card
        return nodes;
      }
      if (kind === 'LOGIN') throw new InstagramSecurityError('LOGIN_REQUIRED', 'TikTok shows a login screen; sign in manually on the phone');
      if (kind === 'SWITCHER') {
        const close = parseTikTokSwitcher(nodes).close;
        if (!close) throw new InstagramScreenExpectationError('Account list open without a close button');
        await this.tapPoint(nodes, close.center.x, close.center.y);
      } else if (kind === 'MAIN') {
        this.rememberTabs(nodes);
        const tab = nodes.find((n) => n.clickable && isDesc(n, T.profile))!;
        await this.tapPoint(nodes, tab.center.x, tab.center.y);
      } else if (kind === 'POST' || kind === 'EDITOR' || kind === 'PICKER' || kind === 'ALBUMS' || kind === 'CAMERA') {
        throw new InstagramScreenExpectationError(`TikTok composer is open (${kind}); expected the profile`);
      } else if (waits++ < 3) { await delay(this.pauseMs * 2); continue; }
      else throw new InstagramScreenExpectationError('Unrecognised TikTok screen; review the phone');
      await delay(this.pauseMs * 1.5);
    }
    throw new InstagramScreenExpectationError('Could not reach the TikTok profile');
  }

  /** Answer a known prompt with its refusal / close control. True when one was answered. */
  private async dismissPrompt(nodes: UiNode[]): Promise<boolean> {
    const prompt = promptDismissal(nodes);
    if (!prompt) return false;
    if (prompt.system) {
      // MIUI's dialog holds the focus, not TikTok: require exactly that dialog in front.
      const f = await this.transport.focused();
      if (!f || f.pkg !== MIUI_PERMISSION) return false;
      await this.transport.tap(prompt.node.center.x, prompt.node.center.y);
    } else {
      await this.tapPoint(nodes, prompt.node.center.x, prompt.node.center.y);
    }
    this.dismissed.push(prompt.what);
    return true;
  }

  /**
   * Swipe the resume card away (never "Edit", never "Simpan draf"). True when one was dismissed;
   * throws when it stays, so nothing is tapped underneath it.
   */
  private async dismissResumeBanner(): Promise<boolean> {
    let row = resumeBannerRow(await this.transport.screenRaw());
    if (row === null) return false;
    for (let i = 0; i < 2 && row !== null; i++) {
      const { width } = await this.transport.screenSize();
      await this.requireForeground();
      await this.transport.swipe(Math.round(width / 2), row, Math.round(width / 2), Math.max(5, row - 230), 250);
      await delay(this.pauseMs * 1.5);
      row = resumeBannerRow(await this.transport.screenRaw());
    }
    if (row !== null) throw new InstagramScreenExpectationError('TikTok "continue editing" card stays on screen; dismiss it on the phone');
    return true;
  }

  /**
   * Leave an unpublished composer the way a person does: Back from the post screen and editor, "Tutup"
   * on the gallery and the camera. Observed to save no draft and to show no resume card afterwards.
   */
  private async closeComposer(): Promise<boolean> {
    for (let i = 0; i < 8; i++) {
      const nodes = await this.read(2);
      const kind = nodes ? classifyTikTokPostScreen(nodes) : 'UNKNOWN';
      if (kind === 'OWN_PROFILE' || kind === 'MAIN') return true;
      if (!nodes) return false;
      if (kind === 'POST' || kind === 'EDITOR') {
        await this.hideKeyboard().catch(() => undefined);
        await this.requireForeground();
        await this.transport.back();
      } else if (kind === 'PICKER' || kind === 'ALBUMS' || kind === 'CAMERA') {
        const close = nodes.filter((n) => n.clickable && visible(n) && isDesc(n, T.close) && n.bounds.y1 < 600)
          .sort((a, b) => a.bounds.y1 - b.bounds.y1)[0];
        if (!close) return false;
        await this.tapPoint(nodes, close.center.x, close.center.y);
      } else return false;
      await delay(this.pauseMs * 1.5);
    }
    return false;
  }

  /** Close any composer left open; force-stop only as the last resort (then the resume card is swiped away). */
  private async leaveComposer(): Promise<void> {
    if (await this.closeComposer()) return;
    await this.transport.forceStop();
    await delay(this.pauseMs);
    await this.transport.launch();
    await delay(this.pauseMs * 4);
  }

  // ── session ──────────────────────────────────────────────────────────────────────────────────
  async beginSession(): Promise<void> {
    try { this.galleryGranted = await this.transport.ensureGalleryAccess(); } catch (error) {
      throw new InstagramScreenExpectationError(`TikTok cannot open the gallery in this slot; allow Photos and videos for TikTok on the phone (${(error as Error).message})`);
    }
  }

  async endSession(): Promise<void> { /* nothing to restore */ }

  /** Close an unpublished composer and return to the profile (nothing is published or saved). */
  async discardDraft(): Promise<boolean> {
    await this.leaveComposer();
    await this.toProfile();
    return true;
  }

  async ensureInstagramForeground(): Promise<void> {
    await this.transport.launch();
    await delay(this.pauseMs * 3);
    if (!await this.ownsForeground()) throw new InstagramScreenExpectationError('TikTok did not come to the foreground in this app slot');
    try { await this.toProfile(); } catch (error) {
      if (!(error instanceof InstagramScreenExpectationError)) throw error;
      if (/composer is open/.test(error.message)) {
        // An earlier run left an unpublished composer open: close it (nothing is posted by leaving).
        await this.leaveComposer();
        await this.toProfile();
        return;
      }
      if (!/could not be read/.test(error.message)) throw error;
      // Observed on HP-1 (17 Dec): after hours on the profile TikTok kept rendering an invisible animation at
      // ~60 fps, so uiautomator never saw an idle screen. A warm relaunch kept it; a cold start cleared it.
      // Only at the start of a job, once: nothing of this job is open yet.
      await this.transport.forceStop();
      await delay(this.pauseMs);
      await this.transport.launch();
      await delay(this.pauseMs * 6);
      if (!await this.ownsForeground()) throw new InstagramScreenExpectationError('TikTok did not come back to the foreground after a restart');
      await this.toProfile();
    }
  }

  async detectSecurityState(): Promise<InstagramSecurityState> {
    let nodes = await this.read(3);
    for (let i = 0; i < 3 && nodes && await this.dismissPrompt(nodes); i++) {
      await delay(this.pauseMs * 1.5);
      nodes = await this.read(3);
    }
    if (!nodes) return 'UNKNOWN';
    const kind = classifyTikTokPostScreen(nodes);
    if (kind === 'LOGIN') return 'LOGIN_REQUIRED';
    return kind === 'UNKNOWN' ? 'UNKNOWN' : 'OK';
  }

  async readActiveUsername(): Promise<string | null> {
    const nodes = await this.toProfile();
    return ownHandle(nodes)?.username.toLowerCase() ?? null;
  }

  // ── account switch ───────────────────────────────────────────────────────────────────────────
  async switchAccount(username: string): Promise<boolean> {
    const target = username.replace(/^@/, '').toLowerCase();
    if (!TIKTOK_USERNAME_RE.test(target)) return false;
    let nodes = await this.toProfile();
    if (ownHandle(nodes)?.username.toLowerCase() === target) return true;
    const opener = switcherOpener(nodes);
    if (!opener) throw new InstagramScreenExpectationError('TikTok account list button not found');
    await this.tapPoint(nodes, opener.center.x, opener.center.y);
    let sheet = await this.waitFor(['SWITCHER', 'OWN_PROFILE'], 'Account list did not open', 4);
    if (classifyTikTokPostScreen(sheet) === 'OWN_PROFILE') {
      const retry = switcherRetryPoint(opener);
      await this.tapPoint(sheet, retry.x, retry.y);
      sheet = await this.waitFor(['SWITCHER'], 'Account list did not open');
    }
    for (let page = 0; page < 8; page++) {
      const point = switcherRowPoint(sheet, target);
      if (point) {
        const before = parseTikTokSwitcher(sheet).active;
        await this.tapPoint(sheet, point.x, point.y);
        return this.finishSwitch(target, point, before);
      }
      const parsed = parseTikTokSwitcher(sheet);
      if (parsed.reachedEnd || !parsed.rows.length) break;
      const { width } = await this.transport.screenSize();
      const rows = parsed.rows;
      await this.transport.swipe(Math.round(width / 2), rows[rows.length - 1].center.y, Math.round(width / 2),
        Math.max(rows[0].bounds.y1, rows[rows.length - 1].center.y - 700), 600);
      await delay(this.pauseMs);
      sheet = await this.waitFor(['SWITCHER'], 'Account list closed while scrolling');
    }
    const close = parseTikTokSwitcher(sheet).close;
    if (close) await this.tapPoint(sheet, close.center.x, close.center.y); else await this.transport.back();
    await delay(this.pauseMs);
    return false;
  }

  /** After the row tap TikTok reloads to the feed (~12–15 s). A dropped tap leaves the sheet as it was. */
  private async finishSwitch(target: string, point: { x: number; y: number }, before: string | null): Promise<boolean> {
    let retried = false;
    let lastError = '';
    const deadline = Date.now() + 45_000;
    await delay(this.pauseMs * 4);
    while (Date.now() < deadline) {
      const nodes = await this.read(1);
      if (nodes && classifyTikTokPostScreen(nodes) === 'SWITCHER') {
        const parsed = parseTikTokSwitcher(nodes);
        if (parsed.active?.toLowerCase() === target) { await delay(this.pauseMs); continue; }
        if (!retried && parsed.active === before) {
          const again = switcherRowPoint(nodes, target);
          if (again && Math.abs(again.x - point.x) <= 4 && Math.abs(again.y - point.y) <= 4) {
            retried = true;
            await this.tapPoint(nodes, again.x, again.y);
            await delay(this.pauseMs * 4);
            continue;
          }
        }
        throw new InstagramScreenExpectationError(`Switch to @${target} did not start; review the account list`);
      }
      if (nodes && classifyTikTokPostScreen(nodes) === 'OWN_PROFILE') {
        return ownHandle(nodes)?.username.toLowerCase() === target;
      }
      await delay(this.pauseMs * 2);
      if (!nodes || classifyTikTokPostScreen(nodes) !== 'SWITCHER') {
        const profile = await this.toProfile().catch((error: Error) => { lastError = error.message; return null; });
        if (profile) return ownHandle(profile)?.username.toLowerCase() === target;
      }
    }
    throw new InstagramScreenExpectationError(`Switch to @${target} did not finish${lastError ? ` (${lastError})` : ''}`);
  }

  // ── compose ──────────────────────────────────────────────────────────────────────────────────
  async openCreatePost(expectedUsername?: string): Promise<void> {
    const nodes = await this.toProfile();
    const handle = ownHandle(nodes)?.username.toLowerCase();
    if (!handle || (expectedUsername !== undefined && handle !== expectedUsername.replace(/^@/, '').toLowerCase())) {
      throw new InstagramScreenExpectationError('TikTok profile changed before Create; review the phone');
    }
    try {
      await this.openGallery(nodes);
    } catch (error) {
      // Only before selection, after the normal navigation retries. Never repeat a publish or leave an editor.
      if (!(error instanceof InstagramScreenExpectationError) || error.message !== 'TikTok gallery did not open') throw error;
      const current = await this.read(1);
      if (!current || classifyTikTokPostScreen(current) !== 'CAMERA' || !gallerySpinner(await this.transport.screenRaw())) throw error;
      await this.requireForeground();
      await this.transport.back();
      const checkProfile = async () => {
        const profile = await this.waitFor(['OWN_PROFILE'], 'TikTok profile missing during gallery recovery', 3);
        if (ownHandle(profile)?.username.toLowerCase() !== handle) {
          throw new InstagramScreenExpectationError('TikTok profile changed during gallery recovery');
        }
        await this.requireForeground();
        return profile;
      };
      await checkProfile();
      // A warm relaunch did not clear the loader on HP-1 (18 Dec, twice on the same account); a cold start
      // cleared the related idle-state freeze. Only from the verified empty profile: nothing is open to lose.
      await this.transport.forceStop();
      await delay(this.pauseMs);
      await this.transport.launch();
      await delay(this.pauseMs * 6);
      if (!await this.ownsForeground()) throw new InstagramScreenExpectationError('TikTok did not come back to the foreground after a restart');
      const restored = await this.toProfile();
      if (ownHandle(restored)?.username.toLowerCase() !== handle) {
        throw new InstagramScreenExpectationError('TikTok profile changed during gallery recovery');
      }
      if (gallerySpinner(await this.transport.screenRaw())) throw error;
      await this.openGallery(restored);
    }
  }

  private async openGallery(nodes: UiNode[]): Promise<void> {
    const create = nodes.find((n) => n.clickable && isDesc(n, T.create) && n.bounds.y1 > 1500);
    if (!create) throw new InstagramScreenExpectationError('TikTok Create tab not found');
    const camera = await this.navigate(nodes, create.center, 'OWN_PROFILE', ['CAMERA', 'PICKER'], 'TikTok camera did not open');
    if (classifyTikTokPostScreen(camera) === 'PICKER') return;
    const gallery = camera.find((n) => ID('upload_hot_area').test(n.resourceId) && visible(n));
    if (!gallery) throw new InstagramScreenExpectationError('TikTok gallery button not found');
    // The thumbnail is drawn at the bottom of its (nav-bar clipped) box: tap inside the thumbnail.
    await this.navigate(camera, { x: gallery.center.x, y: gallery.bounds.y2 - 12 }, 'CAMERA', ['PICKER', 'ALBUMS'], 'TikTok gallery did not open');
  }

  async selectStagedImage(remotePath: string): Promise<InstagramImageSelection> {
    if (!/\.(jpe?g|png|mp4)$/i.test(remotePath)) throw new InstagramScreenExpectationError('TikTok posting supports one photo (JPG/PNG) or one video (MP4)');
    let nodes = await this.waitFor(['PICKER', 'ALBUMS'], 'TikTok gallery is not open');
    const title = () => nodes.find((n) => ID('tv_title').test(n.resourceId));
    if (classifyTikTokPostScreen(nodes) === 'PICKER' && title()?.text.trim() !== T.album) {
      const t = title()!;
      nodes = await this.navigate(nodes, t.center, 'PICKER', ['ALBUMS'], 'TikTok album list did not open');
    }
    if (classifyTikTokPostScreen(nodes) === 'ALBUMS') {
      const albums = albumRows(nodes).filter((a) => a.name.text.trim() === T.album);
      if (albums.length !== 1) throw new InstagramScreenExpectationError('Album RockBase not found in the TikTok gallery');
      if (albums[0].count !== 1) throw new InstagramScreenExpectationError(`Album RockBase holds ${albums[0].count} items; exactly 1 (this post) is required`);
      nodes = await this.navigate(nodes, albums[0].name.center, 'ALBUMS', ['PICKER'], 'Album RockBase did not open');
      if (title()?.text.trim() !== T.album) throw new InstagramScreenExpectationError('TikTok gallery did not switch to album RockBase');
    }
    // Selection circles: small clickable buttons in the grid, below the picker's "Semua" tab. (The camera
    // layer underneath stays in the dump; its upper-case mode label "FOTO" must not be taken for the tab.)
    const tabs = nodes.filter((n) => n.text.trim() === 'Semua' || n.text.trim() === 'All').sort((a, b) => a.bounds.y1 - b.bounds.y1)[0];
    if (!tabs) throw new InstagramScreenExpectationError('TikTok gallery tabs not found');
    const tabsBottom = tabs.bounds.y2;
    const circles = (list: UiNode[]) => list.filter((n) => n.clickable && (n.className ?? '').endsWith('Button') && visible(n)
      && n.bounds.y1 >= tabsBottom && n.bounds.x2 - n.bounds.x1 <= 110 && n.bounds.y2 - n.bounds.y1 <= 110 && /^\d*$/.test(n.text.trim()));
    let found = circles(nodes);
    // Tiles load after the album switch.
    for (let i = 0; i < 4 && found.length === 0; i++) {
      await delay(this.pauseMs);
      nodes = await this.waitFor(['PICKER'], 'TikTok gallery closed while loading');
      found = circles(nodes);
    }
    if (found.length !== 1) throw new InstagramScreenExpectationError(`Album RockBase shows ${found.length} tiles; exactly 1 is required`);
    for (let tap = 0; tap < 2 && found[0].text.trim() !== '1'; tap++) {
      if (found[0].text.trim()) throw new InstagramScreenExpectationError('Unexpected selection number on the staged tile');
      await this.tapPoint(nodes, found[0].center.x, found[0].center.y);
      await delay(this.pauseMs * 1.5);
      nodes = await this.waitFor(['PICKER'], 'TikTok gallery closed while selecting');
      found = circles(nodes);
      if (found.length !== 1) throw new InstagramScreenExpectationError('Selection changed the gallery; review the phone');
    }
    if (found[0].text.trim() !== '1') throw new InstagramScreenExpectationError('The staged photo could not be selected');
    const nextText = nodes.find((n) => isText(n, T.next) && visible(n));
    const next = nextText && containerOf(nodes, nextText);
    if (!next) throw new InstagramScreenExpectationError('TikTok gallery Next button not found');
    await this.navigate(nodes, next.center, 'PICKER', ['EDITOR'], 'TikTok editor did not open');
    return { selectedTile: `album ${T.album}, 1 item`, selectedImageCount: 1 };
  }

  async enterCaption(caption: string): Promise<void> {
    let nodes = await this.waitFor(['EDITOR', 'POST'], 'TikTok editor is not open');
    if (classifyTikTokPostScreen(nodes) === 'EDITOR') {
      // TikTok adds a suggested song. Remove it: the post keeps its own (silent) audio.
      for (let i = 0; i < 2; i++) {
        const removeButton = (list: UiNode[]) => {
          const p = list.find((n) => ID('tv_top_text').test(n.resourceId));
          return p && list.find((n) => n.clickable && visible(n) && n.bounds.x1 >= p.bounds.x2 - 12 && n.bounds.x1 <= p.bounds.x2 + 60
            && n.bounds.y1 < p.bounds.y2 && n.bounds.y2 > p.bounds.y1
            && list.some((c) => isDesc(c, T.close) && inside(n, c.center.x, c.center.y)));
        };
        // The suggested song is still loading right after the editor opens ("Loading..." pill without an X,
        // HP-7D73 48.2.3, 18 Dec): wait for it, bounded, instead of giving up.
        for (let wait = 0; wait < 5; wait++) {
          const p = nodes.find((n) => ID('tv_top_text').test(n.resourceId));
          if (p && (T.noSound.test(p.text.trim()) || removeButton(nodes))) break;
          await delay(this.pauseMs * 2);
          nodes = await this.waitFor(['EDITOR'], 'TikTok editor closed while the song loaded');
        }
        const pill = nodes.find((n) => ID('tv_top_text').test(n.resourceId));
        if (!pill) throw new InstagramScreenExpectationError('TikTok sound control not found');
        if (T.noSound.test(pill.text.trim())) break;
        const x = removeButton(nodes);
        if (!x) throw new InstagramScreenExpectationError('Could not find the remove-song button');
        await this.tapPoint(nodes, x.center.x, x.center.y);
        await delay(this.pauseMs);
        nodes = await this.waitFor(['EDITOR'], 'TikTok editor closed while removing the song');
      }
      const pill = nodes.find((n) => ID('tv_top_text').test(n.resourceId));
      if (!pill || !T.noSound.test(pill.text.trim())) throw new InstagramScreenExpectationError('The suggested song could not be removed');
      const story = storyBox(nodes);
      const nextText = nodes.find((n) => isText(n, T.next) && visible(n) && (!story || n.bounds.x1 > story.x2));
      const next = nextText && containerOf(nodes, nextText);
      if (!next || (story && next.bounds.x1 <= story.x2)) throw new InstagramScreenExpectationError('TikTok editor Next button not found');
      nodes = await this.navigate(nodes, next.center, 'EDITOR', ['POST'], 'TikTok post screen did not open');
    }
    const field = descriptionField(nodes);
    if (!field) throw new InstagramScreenExpectationError('TikTok description field not found');
    const current = normalizeCaption(field.text);
    if (current && !isDescriptionHint(current) && current !== normalizeCaption(caption)) {
      throw new InstagramScreenExpectationError('TikTok description already holds other text; review the phone');
    }
    if (current !== normalizeCaption(caption)) {
      await this.tapPoint(nodes, field.center.x, field.center.y);
      await delay(this.pauseMs);
      if (!await this.transport.keyboardShown()) throw new InstagramScreenExpectationError('Keyboard did not open for the TikTok description');
      const lines = normalizeCaption(caption).split('\n');
      for (let i = 0; i < lines.length; i++) {
        if (lines[i]) await this.transport.sendText(lines[i]);
        if (i < lines.length - 1) await this.transport.key('KEYCODE_ENTER');
      }
      // A trailing #tag / @mention leaves a suggestion list over Draf/Posting; a space closes it.
      if (/(^|\s)[#@][^\s]*$/.test(lines[lines.length - 1])) await this.transport.key('KEYCODE_SPACE');
      await delay(this.pauseMs);
    }
    await this.hideKeyboard();
    nodes = await this.waitFor(['POST'], 'TikTok post screen closed after typing');
    const typed = descriptionField(nodes);
    if (!typed || normalizeCaption(typed.text) !== normalizeCaption(caption)) {
      throw new InstagramScreenExpectationError('TikTok description does not match the approved caption');
    }
  }

  private async hideKeyboard() {
    if (!await this.transport.keyboardShown()) return;
    await this.transport.back();
    await delay(this.pauseMs);
    if (await this.transport.keyboardShown()) throw new InstagramScreenExpectationError('Keyboard stayed open on the TikTok post screen');
  }

  private postButton(nodes: UiNode[], height: number): UiNode | null {
    const draft = nodes.find((n) => isText(n, T.drafts) && visible(n) && n.bounds.y1 > height * 0.75);
    const posts = nodes.filter((n) => n.clickable && isText(n, T.post) && visible(n) && n.bounds.y1 > height * 0.75
      && (!draft || n.bounds.x1 > draft.bounds.x2));
    return posts.length === 1 ? posts[0] : null;
  }

  /**
   * 'direct': the post screen is open with its own sound (enterCaption removed TikTok's suggested song and
   * verified "Tambah suara"), no other prompt in between. The only surface a TikTok video may publish from.
   */
  async reachPublishBoundary(_mode?: ReelPublish): Promise<'direct'> {
    await this.hideKeyboard();
    const nodes = await this.waitFor(['POST'], 'TikTok post screen is not open');
    const { height } = await this.transport.screenSize();
    if (!this.postButton(nodes, height)) throw new InstagramScreenExpectationError('TikTok Posting button is not reachable');
    return 'direct';
  }

  async verifyPreparedState(expected: { caption: string }): Promise<InstagramPreparedState> {
    const nodes = await this.read(2);
    const none = { shareSelector: null, captionText: null, selectedImageCount: 0 };
    if (!nodes || classifyTikTokPostScreen(nodes) !== 'POST') return { ok: false, detail: 'not on the TikTok post screen', ...none };
    const { height } = await this.transport.screenSize();
    const button = this.postButton(nodes, height);
    const field = descriptionField(nodes);
    const covers = nodes.filter((n) => isText(n, T.cover) && visible(n)).length;
    const video = nodes.some((n) => isText(n, T.videoCover) && visible(n));
    const captionText = field ? normalizeCaption(field.text) : null;
    const captionOk = captionText === normalizeCaption(expected.caption);
    const ok = !!button && captionOk && covers === 1 && !await this.transport.keyboardShown();
    return { ok, detail: ok ? `TikTok post screen prepared with one ${video ? 'video' : 'photo'} and the approved caption`
      : `post screen incomplete (posting button ${button ? 'ok' : 'missing'}, caption ${captionOk ? 'ok' : 'differs'}, covers ${covers})`,
      shareSelector: button ? 'text=Posting (bottom bar, right of Draf)' : null, captionText, captionReadable: true, selectedImageCount: covers };
  }

  async pressShare(): Promise<void> {
    if (process.env.ANDROID_PUBLISH_APPROVED !== 'true') throw new InstagramPublishNotApprovedError();
    await this.hideKeyboard();
    const nodes = await this.transport.dump();
    if (classifyTikTokPostScreen(nodes) !== 'POST') throw new InstagramScreenExpectationError('Not on the TikTok post screen; Posting was not pressed');
    const { height } = await this.transport.screenSize();
    const button = this.postButton(nodes, height);
    if (!button) throw new InstagramScreenExpectationError('TikTok Posting button not found; Posting was not pressed');
    // Exactly one press. Never retried: the worker records the boundary before this call.
    await this.tapPoint(nodes, button.center.x, button.center.y);
    // An account's first public post asks "Posting video secara publik?". "Posting Sekarang" completes the
    // same approved publish (pressed at most once); "Batalkan" is never touched. Any other screen is left
    // to the verification, which fails closed.
    for (let i = 0; i < 5; i++) {
      await delay(this.pauseMs);
      const after = await this.read(1);
      if (!after) continue;
      const confirm = publicPostConfirm(after);
      if (confirm) { await this.tapPoint(after, confirm.center.x, confirm.center.y); return; }
      if (classifyTikTokPostScreen(after) !== 'POST') return;
    }
  }

  /** A video publishes through the same single Posting press, after the worker re-checked its Reel approval. */
  async pressReelShare(_mode: ReelPublish): Promise<void> {
    await this.pressShare();
  }

  /** Discard the video this session staged and never shared; true only back on this account's profile. */
  async abandonUnsharedReel(username: string): Promise<boolean> {
    await this.leaveComposer();
    const nodes = await this.toProfile();
    return ownHandle(nodes)?.username.toLowerCase() === username.replace(/^@/, '').toLowerCase();
  }

  // ── after publishing ─────────────────────────────────────────────────────────────────────────
  async readPostCount(): Promise<number | null> {
    let nodes = await this.toProfile();
    const tab = nodes.find((n) => n.clickable && isDesc(n, T.videoTab) && n.bounds.y1 < 1400);
    if (tab && !tab.selected) {
      await this.tapPoint(nodes, tab.center.x, tab.center.y);
      await delay(this.pauseMs);
      nodes = await this.toProfile();
    }
    const { height } = await this.transport.screenSize();
    return readGrid(nodes, height);
  }

  async verifyPublished(_at: Date, expected?: InstagramPublishExpectation): Promise<InstagramPublishVerification> {
    const before = expected?.postCountBefore;
    if (before === null || before === undefined) return { published: null, detail: 'profile grid count before posting unknown' };
    const deadline = Date.now() + (expected?.windowMs ?? 180_000);
    let last: number | null = null;
    while (Date.now() < deadline) {
      await delay(this.pauseMs * 5);
      try { last = await this.readPostCount(); } catch { last = null; }
      if (last === before + 1) return { published: true, detail: `profile grid ${before} → ${last}` };
      if (last !== null && last > before + 1) return { published: null, detail: `profile grid ${before} → ${last}; more than one new post` };
    }
    return { published: null, detail: `new post not visible on the profile grid yet (${before} → ${last ?? '?'})` };
  }

  async browseFeed(options: { durationMs: number; random?: () => number }): Promise<{ swipes: number; ms: number }> {
    const rnd = options.random ?? this.random;
    const nodes = await this.toProfile();
    const home = nodes.find((n) => n.clickable && isDesc(n, T.home) && n.bounds.y1 > 1500);
    if (!home) throw new InstagramScreenExpectationError('TikTok Home tab not found');
    await this.tapPoint(nodes, home.center.x, home.center.y);
    await delay(this.pauseMs * 2);
    const { width: w, height: h } = await this.transport.screenSize();
    const started = Date.now();
    let swipes = 0;
    while (Date.now() - started < options.durationMs) {
      await this.requireForeground();
      const x = Math.round(w * (0.4 + 0.25 * rnd()));
      await this.transport.swipe(x, Math.round(h * (0.7 + 0.08 * rnd())), x, Math.round(h * (0.22 + 0.1 * rnd())), Math.round(280 + 300 * rnd()));
      swipes++;
      const r = rnd();
      await delay(r < 0.6 ? 2500 + 4000 * rnd() : 6000 + 8000 * rnd());
    }
    await this.toProfile();
    return { swipes, ms: Date.now() - started };
  }

  async captureEvidence(tag: string): Promise<string> {
    const directory = path.resolve(process.cwd(), 'uploads', 'android-evidence');
    await fs.mkdir(directory, { recursive: true });
    const safeTag = tag.replace(/[^a-zA-Z0-9-]+/g, '-').slice(0, 80);
    const file = path.join(directory, `${Date.now()}-tiktok-${safeTag || 'evidence'}.png`);
    const image = await this.transport.screenshot();
    if (image.subarray(1, 4).toString('ascii') !== 'PNG') throw new Error('Evidence screenshot is not a PNG');
    await fs.writeFile(file, image);
    return file;
  }
}
