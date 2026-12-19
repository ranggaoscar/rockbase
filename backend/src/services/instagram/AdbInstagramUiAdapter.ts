import { ReelPublish, reelPublishMode } from './ReelPublish';
import { createHash } from 'crypto';
import { execFile } from 'child_process';
import { promises as fs } from 'fs';
import * as path from 'path';
import { promisify } from 'util';
import { androidRuntime } from '../AndroidRuntimeService';
import {
  InstagramImageSelection, InstagramPreparedState, InstagramPublishNotApprovedError,
  InstagramPublishExpectation, InstagramPublishVerification, InstagramAboutReelError, InstagramReelReviewError, InstagramScreenExpectationError, InstagramSecurityError, InstagramSecurityState,
  InstagramUiAdapter, InstagramUiNotInspectedError,
} from './InstagramUiAdapter';
import { isAdbSerial } from '../androidSerial';
import { IG_TEXT, isOneOf, parsePostCount, parseTileCreatedAt, tileSelected, toMinutes } from './instagramLocale';
import { swipeArgs, tapArgs } from '../androidTouch';
import { ensureGalleryAccess } from '../androidGallery';

export { parseTileCreatedAt } from './instagramLocale';

const runFile = promisify(execFile);
const delay = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

const sdkAdb = () => {
  const root = process.env.ANDROID_SDK_ROOT || process.env.ANDROID_HOME
    || (process.env.LOCALAPPDATA && path.join(process.env.LOCALAPPDATA, 'Android', 'Sdk'));
  return root ? path.join(root, 'platform-tools', process.platform === 'win32' ? 'adb.exe' : 'adb') : 'adb';
};

export interface UiNode {
  text: string;
  resourceId: string;
  contentDesc: string;
  /** Fully qualified widget class as reported by uiautomator (optional: older dumps may omit it). */
  className?: string;
  clickable: boolean;
  enabled: boolean;
  /** uiautomator `selected` (bottom tabs). Optional: hand-built fixtures may omit it. */
  selected?: boolean;
  bounds: { x1: number; y1: number; x2: number; y2: number };
  center: { x: number; y: number };
}

const decodeXml = (value: string) => value.replace(/&(#x[0-9a-f]+|#\d+|amp|lt|gt|quot|apos);/gi, (_m, code: string) => {
  const named: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" };
  if (named[code.toLowerCase()]) return named[code.toLowerCase()];
  const n = code[1] === 'x' || code[1] === 'X' ? parseInt(code.slice(2), 16) : parseInt(code.slice(1), 10);
  return Number.isFinite(n) ? String.fromCodePoint(n) : _m;
});

/** Parse a `uiautomator dump` XML document into flat nodes (generic Android tooling). */
export function parseUiXml(xml: string): UiNode[] {
  const nodes: UiNode[] = [];
  const tagRe = /<node\b([^>]*?)\/?>/g;
  let match: RegExpExecArray | null;
  while ((match = tagRe.exec(xml))) {
    const attrs: Record<string, string> = {};
    const attrRe = /([\w:-]+)="([^"]*)"/g;
    let attr: RegExpExecArray | null;
    while ((attr = attrRe.exec(match[1]))) attrs[attr[1]] = attr[2];
    const bounds = /\[(-?\d+),(-?\d+)\]\[(-?\d+),(-?\d+)\]/.exec(attrs.bounds || '');
    if (!bounds) continue;
    const x1 = Number(bounds[1]), y1 = Number(bounds[2]), x2 = Number(bounds[3]), y2 = Number(bounds[4]);
    nodes.push({
      text: decodeXml(attrs.text || ''),
      resourceId: attrs['resource-id'] || '',
      contentDesc: decodeXml(attrs['content-desc'] || ''),
      className: attrs.class || '',
      clickable: attrs.clickable === 'true',
      enabled: attrs.enabled !== 'false',
      selected: attrs.selected === 'true',
      bounds: { x1, y1, x2, y2 },
      center: { x: Math.round((x1 + x2) / 2), y: Math.round((y1 + y2) / 2) },
    });
  }
  return nodes;
}

/**
 * Resource-ids observed on the officially installed Instagram 447.0.0.55.81 (versionCode
 * 385411990, installer com.android.vending) running on the test AVD. Nothing here is guessed:
 * every id below comes from a real `uiautomator dump` recorded in
 * working/android-instagram-ui-notes.md.
 */
export const INSTAGRAM_ID = {
  feedTab: 'com.instagram.android:id/feed_tab',
  profileTab: 'com.instagram.android:id/profile_tab',
  /** 458: bottom Reels tab; Instagram lands here after a Reel is shared. */
  clipsTab: 'com.instagram.android:id/clips_tab',
  /** 458: display name above the profile header; grid tiles name the owner by it when set. */
  profileFullName: 'com.instagram.android:id/profile_header_full_name_above_vanity',
  postHeader: 'com.instagram.android:id/row_feed_profile_header',
  profileActionBar: 'com.instagram.android:id/profile_action_bar',
  usernameTitle: 'com.instagram.android:id/action_bar_title',
  createEntry: 'com.instagram.android:id/profile_header_create_button',
  newPostTitle: 'com.instagram.android:id/new_post_title',
  galleryNext: 'com.instagram.android:id/next_button_textview',
  galleryTile: 'com.instagram.android:id/gallery_grid_item_thumbnail',
  editorThumb: 'com.instagram.android:id/thumbnail_image',
  editorNext: 'com.instagram.android:id/media_thumbnail_tray_button',
  captionField: 'com.instagram.android:id/caption_input_text_view',
  postPreview: 'com.instagram.android:id/media_preview_recycler_view',
  screenTitle: 'com.instagram.android:id/action_bar_textview_title',
  shareButton: 'com.instagram.android:id/share_footer_button',
  // ── observed on Instagram 458 (Indonesian, Redmi Note 9 Pro), fixtures/instagram-458 ──
  postCountValue: 'com.instagram.android:id/profile_header_familiar_post_count_value',
  mainFeedActionBar: 'com.instagram.android:id/main_feed_action_bar',
  reelsTray: 'com.instagram.android:id/reels_tray_container',
  feedPostHeader: 'com.instagram.android:id/row_feed_profile_header',
  /** 458 "quick edit" editor: its Next pill is drawn outside the accessibility tree. */
  quickEdit: 'com.instagram.android:id/quick_edit_fragment',
  editorBack: 'com.instagram.android:id/button_back',
  /** 458 caption screen body; the caption field itself is not exposed to accessibility there. */
  shareContent: 'com.instagram.android:id/followers_share_content',
  captionDone: 'com.instagram.android:id/caption_done_button',
  pickerCancel: 'com.instagram.android:id/action_bar_cancel',
  alertPrimary: 'com.instagram.android:id/igds_alert_dialog_primary_button',
  gridTile: 'com.instagram.android:id/image_button',
  /** Plain text view Instagram uses inside its own informational sheets (e.g. the "Sharing posts" sheet). */
  sheetText: 'ig_text',
} as const;

export const INSTAGRAM_PACKAGE = 'com.instagram.android';

/**
 * Parse the timestamp column of `adb shell ls -l <file>` (toybox `stat -c %Y` is unavailable on the
 * Android 16 test image, so the listing is the portable source of truth), e.g.
 * "-rw-rw---- 1 u0_a213 media_rw 25983 2026-09-28 15:45 p3c-inspection.png".
 */
export function parseLsMinutes(listing: string): number | null {
  const m = /(\d{4})-(\d{2})-(\d{2})\s+(\d{2}):(\d{2})/.exec(listing);
  if (!m) return null;
  return toMinutes(Number(m[1]), Number(m[2]), Number(m[3]), Number(m[4]), Number(m[5]));
}

/**
 * Device-level primitives this adapter needs. Production uses ADB; tests inject the same calls
 * backed by real captured hierarchies, so Instagram logic is covered without a device.
 */
export interface InstagramUiTransport {
  launchInstagram(): Promise<void>;
  focusedPackage(): Promise<string | null>;
  /** Some MIUI dialogs have an untitled window. Require the focused app AND the same slot. */
  ownsUntitledDialog?(): Promise<boolean>;
  dumpHierarchy(): Promise<UiNode[]>;
  tap(x: number, y: number): Promise<void>;
  sendText(value: string): Promise<void>;
  pressBack(): Promise<void>;
  /** Optional: scroll gesture (used to page through the account switcher). */
  swipe?(x1: number, y1: number, x2: number, y2: number, durationMs: number): Promise<void>;
  /** Optional: Enter key (a newline inside a multi-line caption). */
  pressEnter?(): Promise<void>;
  /** Optional: raw RGBA framebuffer, for controls Instagram draws outside the accessibility tree. */
  screenRaw?(): Promise<RawScreen>;
  /** Optional: cold-restart this slot's Instagram app (force-stop, then launch). */
  restartInstagram?(): Promise<void>;
  /** Optional: read / write the three global animation scales (window, transition, animator). */
  animationScales?(): Promise<string[]>;
  setAnimationScales?(values: string[]): Promise<void>;
  /** Minutes-since-epoch of a file's modification time on the device, or null when unreadable. */
  fileTimestampMinutes(remotePath: string): Promise<number | null>;
  /** Optional: grant this slot's Instagram read access to photos/videos when missing; returns what was granted. */
  ensureGalleryAccess?(): Promise<string[]>;
  /** Optional: whether the soft keyboard is shown and the resource id (without package) of the view it serves. */
  inputTarget?(): Promise<{ shown: boolean; view: string | null }>;
  screenshot(): Promise<Buffer>;
}

export function ownsInstagramDialog(focus: string, userId: number): boolean {
  const window = /mCurrentFocus=Window\{[^}]*?\s+u(\d+)\s+\.\s*\}/.exec(focus);
  const app = /mFocusedApp=[^\r\n]*?ActivityRecord\{\S+\s+u(\d+)\s+([\w.]+)\//.exec(focus);
  return !!window && !!app && Number(window[1]) === userId && Number(app[1]) === userId && app[2] === INSTAGRAM_PACKAGE;
}

class AdbInstagramUiTransport implements InstagramUiTransport {
  /** userId = Android user hosting the app slot (0 main, 999 MIUI dual app). */
  constructor(private readonly serial: string, private readonly userId = 0) {}

  private async run(args: string[], timeout = 20000): Promise<string> {
    const { stdout } = await runFile(sdkAdb(), ['-s', this.serial, ...args], { timeout, windowsHide: true, maxBuffer: 8 * 1024 * 1024 });
    return String(stdout);
  }

  async ensureGalleryAccess(): Promise<string[]> {
    return ensureGalleryAccess((args) => this.run(args), this.userId, INSTAGRAM_PACKAGE);
  }

  async launchInstagram(): Promise<void> {
    // launchApp throws when the official app is not installed or does not start.
    await androidRuntime.launchApp(this.serial, INSTAGRAM_PACKAGE, this.userId);
  }

  async restartInstagram(): Promise<void> {
    // Cold start: a warm relaunch resumes the same stuck loading skeleton.
    await this.run(['shell', 'am', 'force-stop', '--user', String(this.userId), INSTAGRAM_PACKAGE]).catch(() => '');
    await new Promise((resolve) => setTimeout(resolve, 1500));
    await this.launchInstagram();
  }

  async focusedPackage(): Promise<string | null> {
    // `dumpsys window` (without the `windows` sub-list) is where API 34+ reports mCurrentFocus.
    const focus = await this.run(['shell', 'dumpsys', 'window']).catch(() => '');
    const m = /mCurrentFocus=Window\{[^}]*?\s+u(\d+)\s+([\w.]+)\/[^\s}]+/.exec(focus);
    return m && Number(m[1]) === this.userId ? m[2] : null;
  }

  async ownsUntitledDialog(): Promise<boolean> {
    const focus = await this.run(['shell', 'dumpsys', 'window']);
    return ownsInstagramDialog(focus, this.userId);
  }

  async inputTarget(): Promise<{ shown: boolean; view: string | null }> {
    return parseInputTarget(await this.run(['shell', 'dumpsys', 'input_method']).catch(() => ''));
  }

  async dumpHierarchy(): Promise<UiNode[]> {
    // Delete first and require uiautomator's own success line: when the UI never goes idle (video,
    // animations) uiautomator prints "could not get idle state" and writes nothing — reading the old
    // file then would describe a screen that is no longer there.
    const remote = '/sdcard/rockbase-ui-dump.xml';
    let out = '';
    for (let attempt = 0; attempt < 2; attempt++) {
      out = await this.run(['shell', `rm -f ${remote}; uiautomator dump ${remote}`], 30000);
      if (/dumped to/i.test(out)) return parseUiXml(await this.run(['shell', 'cat', remote]));
    }
    throw new UiDumpUnavailableError(out.trim().split(/\r?\n/).pop() || 'no output');
  }

  async animationScales(): Promise<string[]> {
    const out = await this.run(['shell', 'settings get global window_animation_scale; settings get global transition_animation_scale; settings get global animator_duration_scale']);
    return out.trim().split(/\r?\n/).map((v) => v.trim());
  }

  async setAnimationScales(values: string[]): Promise<void> {
    const safe = values.map((v) => (/^(\d+(\.\d+)?|null)$/.test(v) ? v : '1.0'));
    const put = (key: string, v: string) => (v === 'null' ? `settings delete global ${key}` : `settings put global ${key} ${v}`);
    await this.run(['shell', [put('window_animation_scale', safe[0]), put('transition_animation_scale', safe[1]), put('animator_duration_scale', safe[2])].join('; ')]);
  }

  async tap(x: number, y: number): Promise<void> {
    await this.run(['shell', ...tapArgs(x, y)]);
  }

  async sendText(value: string): Promise<void> {
    // `input text` types key events: printable ASCII only, and "%s" is its escape for a space.
    // The whole command is one single-quoted device-shell word, so ' & # ( ) $ never reach sh.
    await this.run(['shell', inputTextCommand(value)]);
  }

  async pressEnter(): Promise<void> {
    await this.run(['shell', 'input', 'keyevent', 'KEYCODE_ENTER']);
  }

  async screenRaw(): Promise<RawScreen> {
    const { stdout } = await runFile(sdkAdb(), ['-s', this.serial, 'exec-out', 'screencap'],
      { encoding: 'buffer', timeout: 20000, windowsHide: true, maxBuffer: 64 * 1024 * 1024 });
    return parseRawScreencap(stdout as unknown as Buffer);
  }

  async pressBack(): Promise<void> {
    await this.run(['shell', 'input', 'keyevent', 'KEYCODE_BACK']);
  }

  async swipe(x1: number, y1: number, x2: number, y2: number, durationMs: number): Promise<void> {
    await this.run(['shell', ...swipeArgs(x1, y1, x2, y2, durationMs)]);
  }

  async fileTimestampMinutes(remotePath: string): Promise<number | null> {
    const listing = await this.run(['shell', 'ls', '-l', remotePath]).catch(() => '');
    const fileMinute = parseLsMinutes(listing);
    if (!/\.mp4$/i.test(remotePath)) return fileMinute;
    // Instagram reads MediaStore, not ls. Never select a neighbouring video by proximity.
    const filename = /^\/sdcard\/Pictures\/RockBase\/([a-f0-9-]{36}\.mp4)$/.exec(remotePath)?.[1];
    const size = /\s(\d+)\s+\d{4}-\d{2}-\d{2}\s/.exec(listing)?.[1];
    if (!filename || !size || fileMinute === null) throw new InstagramScreenExpectationError('Missing or invalid staged Reel');
    const query = (projection: string, where: string) => this.run(['shell',
      `content query --uri content://media/external/video/media --projection ${projection} --where "${where}"`]);
    for (let attempt = 0; attempt < 6; attempt++) {
      if (attempt) await delay(650);
      const raw = await query('_id:_data:date_added:date_modified:datetaken:_size', `_display_name='${filename}'`);
      const rows = raw.split(/\r?\n/).filter(line => line.startsWith('Row:'));
      if (!rows.length) continue;
      if (rows.length !== 1) throw new InstagramScreenExpectationError('Duplicate staged Reel in MediaStore');
      const row = rows[0];
      const field = (key: string) => new RegExp(`(?: |^)${key}=([^,]+)`).exec(row)?.[1]?.trim();
      const id = field('_id');
      if (!id || !/^\d+$/.test(id) || field('_data') !== `/storage/emulated/0/Pictures/RockBase/${filename}`)
        throw new InstagramScreenExpectationError('MediaStore Reel path mismatch');
      // Android 11+ leaves datetaken NULL for a video without a creation time (RockBase strips all metadata,
      // GPS included). MediaStore then dates it by the file (HP-7D73, Android 15, 18 Dec); Android 10 filled
      // datetaken from the file itself. Same clock either way, so fall back to date_modified / date_added.
      const takenField = field('datetaken');
      const fileSeconds = Number(field('date_modified') ?? field('date_added'));
      const taken = takenField && /^\d+$/.test(takenField) && Number(takenField) > 0 ? Number(takenField)
        : Number.isSafeInteger(fileSeconds) && fileSeconds > 1e9 ? fileSeconds * 1000 : NaN;
      if (field('_size') !== size || !Number.isSafeInteger(taken) || taken < 1e12) continue;
      const start = Math.floor(taken / 60000) * 60;
      const local = await this.run(['shell', `date -d @${start} "+%F %R"`]);
      const minute = parseLsMinutes(local);
      if (minute === null || Math.abs(minute - fileMinute) > 1) throw new InstagramScreenExpectationError('Stale MediaStore Reel timestamp');
      const same = await query('_id', `date_added BETWEEN ${start} AND ${start+59} OR datetaken BETWEEN ${start*1000} AND ${start*1000+59999} OR date_modified BETWEEN ${start} AND ${start+59}`);
      if (same.trim() !== `Row: 0 _id=${id}`) throw new InstagramScreenExpectationError('Ambiguous video selection in MediaStore');
      return minute;
    }
    throw new InstagramScreenExpectationError('Reel not indexed with matching size and timestamp');
  }

  async screenshot(): Promise<Buffer> {
    return androidRuntime.screenshot(this.serial);
  }
}

export interface RawScreen { width: number; height: number; rgba: Buffer }

/**
 * Own-profile username and the control that opens the account switcher. Two Instagram 458 layouts:
 *  - classic: action_bar_title holds the username and opens the switcher;
 *  - prominent name (rolling out per account; live 18 Dec on HP-1 Dual app): no action_bar_title, the display
 *    name is a large button with a chevron (opens the switcher) and the line right below it
 *    (profile_header_full_name_above_vanity) holds the username.
 * Anything else (both, neither, duplicates, misplaced line, not a username) is null: never guessed.
 */
export function profileIdentity(nodes: UiNode[]): { username: string; opener: UiNode; displayName: string | null; layout: 'classic' | 'prominent' } | null {
  const shown = (n: UiNode) => n.bounds.x2 > n.bounds.x1 && n.bounds.y2 > n.bounds.y1;
  const pick = (id: string) => nodes.filter(n => n.resourceId === `com.instagram.android:id/${id}` && shown(n));
  const titles = pick('action_bar_title');
  const names = pick('profile_header_prominent_name');
  const valid = (v: string) => /^[A-Za-z0-9._]{1,30}$/.test(v) ? v : null;
  if (titles.length === 1 && !names.length) {
    const username = valid((titles[0].text || titles[0].contentDesc).replace(/^@/, '').trim());
    if (!username) return null;
    const full = pick('profile_header_full_name_above_vanity');
    return { username, opener: titles[0], displayName: full.length === 1 ? full[0].text.trim() || null : null, layout: 'classic' };
  }
  if (titles.length || names.length !== 1 || pick('profile_header_prominent_name_chevron').length !== 1) return null;
  const lines = pick('profile_header_full_name_above_vanity');
  const name = names[0];
  if (lines.length !== 1 || !name.clickable) return null;
  const line = lines[0];
  if (line.bounds.y1 < name.bounds.y2 || line.bounds.y1 - name.bounds.y2 > 120 || Math.abs(line.bounds.x1 - name.bounds.x1) > 12) return null;
  const username = valid(line.text.replace(/^@/, '').trim());
  return username ? { username, opener: name, displayName: name.text.trim() || null, layout: 'prominent' } : null;
}

/**
 * Instagram's human-verification wall ("Konfirmasikan bahwa Anda adalah manusia untuk menggunakan akun Anda,
 * <username>", ChallengeActivity, live 18 Dec on HP-7D73). Returns the username it names, or null.
 * RockBase never taps through it: a person must finish it on the phone.
 */
export function humanCheckSubject(nodes: UiNode[]): string | null {
  for (const n of nodes) {
    const m = /^(?:Konfirmasikan bahwa Anda adalah manusia untuk menggunakan akun Anda|Confirm (?:that )?you(?:'|\u2019)?re (?:a )?human to use your account),\s*@?([A-Za-z0-9._]{1,30})\.?$/i
      .exec((n.text || n.contentDesc).replace(/\s+/g, ' ').trim());
    if (m) return m[1];
  }
  return null;
}

/**
 * System dialog "Izinkan Instagram merekam audio?" over the Reel editor (live 18 Dec, HP-7D73 Dual app, a slot
 * where Instagram never had the microphone). Denying it leaves Instagram's own "allow camera and microphone"
 * sheet over the editor (no way forward), and allowing changes the phone's permissions: neither is RockBase's
 * call. Recognised only, so the job stops with a clear message.
 */
export function recordAudioPrompt(nodes: UiNode[]): boolean {
  const shown = (n: UiNode) => n.bounds.x2 > n.bounds.x1 && n.bounds.y2 > n.bounds.y1;
  const text = (n: UiNode) => (n.text || n.contentDesc).replace(/\s+/g, ' ').trim();
  return nodes.some(n => shown(n) && /^(Izinkan Instagram merekam audio\?|Allow Instagram to record audio\?)$/i.test(text(n)))
    || nodes.some(n => shown(n) && /^Izinkan Instagram Mengakses Kamera dan Mikrofon Anda$/i.test(text(n)));
}

/** "Akun Meta Anda sudah siap" sheet over the feed (only button: Tinjau akun). One Back closes it (live 18 Dec, HP-1). */
export function metaReadySheet(nodes: UiNode[]): boolean {
  const label = (n: UiNode) => (n.text || n.contentDesc).trim();
  return nodes.some(n => /^(Akun Meta Anda sudah siap|Your Meta account is ready)$/i.test(label(n)))
    && nodes.some(n => n.clickable && /^(Tinjau akun|Review account)$/i.test(label(n)));
}

/** Only the exact secondary action on the observed optional setup dialog. */
export function setupDecline(nodes: UiNode[]): UiNode | null {
  const one = (id: string) => {
    const found = nodes.filter(n => n.resourceId === `${INSTAGRAM_PACKAGE}:id/${id}`);
    return found.length === 1 ? found[0] : null;
  };
  const primary = one('igds_headline_primary_action_button');
  const secondary = one('igds_headline_secondary_action_text_button');
  if (!one('igds_promo_dialog_headline') || one('igds_headline_headline')?.text !== 'Selesaikan penyiapan akun Anda'
      || !primary?.clickable || primary.contentDesc !== 'Lanjutkan' || !secondary?.clickable || secondary.contentDesc !== 'Lain kali') return null;
  const box = secondary.bounds;
  const labels = nodes.slice(nodes.indexOf(secondary) + 1).filter(n => n.text && box.x1 <= n.bounds.x1
    && n.bounds.x2 <= box.x2 && box.y1 <= n.bounds.y1 && n.bounds.y2 <= box.y2);
  return labels.length === 1 && labels[0].text === 'Lain kali' ? secondary : null;
}

// On MIUI the hierarchy can describe the profile *behind* a sheet. Dim + white is a veto,
// never permission to tap. Only the exact previously inspected title AND both actions qualify.
function profileOverlay({ width, height, rgba }: RawScreen): 'clear' | 'unknown' | 'setup' {
  if (width < 100 || height < 100 || rgba.length !== width * height * 4) return 'unknown';
  function neutralFraction(start: number, end: number, min: number, max: number) {
    let n = 0, hits = 0;
    for (let y = start; y < end; y += 2) for (let x = 10; x < 90; x += 2) {
      const i = 4 * (Math.floor(height * y / 100) * width + Math.floor(width * x / 100));
      n++;
      if (rgba[i] >= min && rgba[i] <= max && Math.abs(rgba[i] - rgba[i+1]) < 5 && Math.abs(rgba[i] - rgba[i+2]) < 5) hits++;
    }
    return hits / n;
  }
  if (neutralFraction(6, 32, 60, 155) < 0.35 || neutralFraction(50, 87, 245, 255) < 0.45) return 'clear';
  if (width !== 1080 || height !== 2400) return 'unknown';
  const rgb = Buffer.alloc((995 - 85) * (2160 - 1510) * 3);
  let pos = 0;
  for (let y = 1510; y < 2160; y++) for (let x = 85; x < 995; x++) {
    const i = (y * width + x) * 4;
    rgb[pos++] = rgba[i]; rgb[pos++] = rgba[i+1]; rgb[pos++] = rgba[i+2];
  }
  return createHash('sha256').update(rgb).digest('hex') === 'b543a0569df47936de45bc1f8ea98e49ab06928779505b6830256ae415b490b3' ? 'setup' : 'unknown';
}

/**
 * A profile header still drawn as the flat grey loading skeleton (observed on the Dual app after
 * several account switches: RGB 102,102,102 across the whole header while the accessibility tree
 * already lists the real profile). Different from the dimmed promo sheet: the band 10–26% of the
 * screen is flat mid-grey across its full width. Never tapped — the app is cold-restarted instead.
 */
export function profileSkeleton({ width, height, rgba }: RawScreen): boolean {
  if (width < 100 || height < 100 || rgba.length !== width * height * 4) return false;
  let n = 0, flat = 0;
  for (let y = Math.floor(height * 0.10); y < Math.floor(height * 0.26); y += 2) {
    for (let x = 0; x < width; x += 2) {
      const i = 4 * (y * width + x), r = rgba[i], g = rgba[i + 1], b = rgba[i + 2];
      n++;
      if (Math.abs(r - g) <= 3 && Math.abs(g - b) <= 3 && r >= 96 && r <= 108) flat++;
    }
  }
  return flat / n >= 0.6;
}

/** Labels of "not now" buttons on Instagram's own upsell sheets. */
const NOT_NOW = /^(Lain kali|Nanti saja|Bukan sekarang|Not now|Later|Maybe later)$/i;

/** uiautomator could not capture the screen (typically: the UI never went idle). Never a stale read. */
export class UiDumpUnavailableError extends Error {
  constructor(detail: string) {
    super(`UI hierarchy unavailable: ${detail}`);
    this.name = 'UiDumpUnavailableError';
  }
}

/** Parse `screencap` raw output: width, height, format (1 = RGBA_8888) header, then pixels. */
export function parseRawScreencap(buffer: Buffer): RawScreen {
  if (buffer.length < 16) throw new Error('screencap returned no frame');
  const width = buffer.readUInt32LE(0);
  const height = buffer.readUInt32LE(4);
  const format = buffer.readUInt32LE(8);
  const size = width * height * 4;
  if (format !== 1 || !width || !height || buffer.length < size + 12) throw new Error(`unsupported screencap frame (${width}x${height}, format ${format})`);
  return { width, height, rgba: buffer.subarray(buffer.length - size) };
}

/**
 * Device-shell command that types one line. `input text` takes printable ASCII with "%s" as its
 * space; the text travels as ONE single-quoted sh word so ' & # ( ) $ ; are typed, never executed.
 */
export function inputTextCommand(value: string): string {
  const problem = textInputProblem(value);
  if (problem) throw new Error(`Refusing to type text: ${problem}`);
  return `input text '${value.replace(/ /g, '%s').replace(/'/g, `'\\''`)}'`;
}

/** Why a caption line cannot be typed through `input text`, or null when it can. */
export function textInputProblem(value: string): string | null {
  if (!value) return 'empty text';
  if (/[^\x20-\x7E]/.test(value)) return 'only printable ASCII can be typed (no emoji, accents or tabs)';
  if (value.includes('%s')) return 'the sequence "%s" cannot be typed literally';
  return null;
}

/**
 * Locate Instagram's primary blue button (rgb 74,93,249 on the 458 build) inside a region of the
 * raw frame. Used only where Instagram draws the control outside the accessibility tree; every tap
 * made from this is confirmed by the screen that must follow it.
 */
export function findPrimaryButton(screen: RawScreen, region: { x1: number; y1: number; x2: number; y2: number }): { x: number; y: number; box: [number, number, number, number] } | null {
  const { width, rgba } = screen;
  let minX = Infinity, minY = Infinity, maxX = -1, maxY = -1, hits = 0;
  for (let y = Math.max(0, region.y1); y < Math.min(screen.height, region.y2); y += 2) {
    for (let x = Math.max(0, region.x1); x < Math.min(width, region.x2); x += 2) {
      const i = (y * width + x) * 4;
      const r = rgba[i], g = rgba[i + 1], b = rgba[i + 2];
      if (b > 215 && Math.abs(r - 74) < 30 && Math.abs(g - 93) < 30) {
        hits++;
        if (x < minX) minX = x; if (x > maxX) maxX = x;
        if (y < minY) minY = y; if (y > maxY) maxY = y;
      }
    }
  }
  if (hits < 50) return null;
  const w = maxX - minX, h = maxY - minY;
  // A pill, not a stray icon: wide enough, not taller than a button, and mostly filled.
  if (w < 120 || h < 40 || h > 260 || hits < (w * h) / 4 * 0.55) return null;
  return { x: Math.round((minX + maxX) / 2), y: Math.round((minY + maxY) / 2), box: [minX, minY, maxX, maxY] };
}

/**
 * `dumpsys input_method`: Instagram 458 draws the Reel caption field with Compose and keeps it out of
 * the accessibility tree, but the input method still names the view it serves
 * (observed: `mServedView=...IgAutoCompleteTextView{... app:id/caption_input_text_view ...}`).
 */
export function parseInputTarget(dump: string): { shown: boolean; view: string | null } {
  const shown = /\bmInputShown=true\b/.test(dump);
  const served = /mServedView=[^\n]*?\bapp:id\/([A-Za-z0-9_]+)/.exec(dump);
  return { shown, view: served ? served[1] : null };
}

/** Darkest pixel (sum of RGB) inside a box: grey placeholder text vs black typed text. */
function darkestSum(screen: RawScreen, box: { x1: number; x2: number; y1: number; y2: number }): number {
  let min = 765;
  for (let y = Math.max(0, box.y1); y < Math.min(screen.height, box.y2); y++) {
    for (let x = Math.max(0, box.x1); x < Math.min(screen.width, box.x2); x++) {
      const i = (y * screen.width + x) * 4;
      const sum = screen.rgba[i] + screen.rgba[i + 1] + screen.rgba[i + 2];
      if (sum < min) min = sum;
    }
  }
  return min;
}

/**
 * Instagram's dark theme (HP-7D73, 18 Dec): near-black background, light-grey placeholder, white typed text.
 * True when the whole first row of the box is near-black.
 */
export function darkBackground(screen: RawScreen, box: { x1: number; x2: number; y1: number }): boolean {
  const y = Math.max(0, Math.min(screen.height - 1, box.y1));
  for (let x = Math.max(0, box.x1); x < Math.min(screen.width, box.x2); x += 2) {
    const i = (y * screen.width + x) * 4;
    if (screen.rgba[i] + screen.rgba[i + 1] + screen.rgba[i + 2] > 120) return false;
  }
  return true;
}

/** Colour-inverted copy: lets the light-theme ink rules read a dark-theme screen unchanged. */
export function invertScreen(screen: RawScreen): RawScreen {
  const rgba = Buffer.alloc(screen.rgba.length);
  for (let i = 0; i < rgba.length; i += 4) {
    rgba[i] = 255 - screen.rgba[i]; rgba[i + 1] = 255 - screen.rgba[i + 1]; rgba[i + 2] = 255 - screen.rgba[i + 2]; rgba[i + 3] = 255;
  }
  return { ...screen, rgba };
}

/**
 * First short horizontal band of "ink" (non-white pixels) in a column strip, skipping tall bands
 * (an image preview). On the 458 caption screen that band is the "Tambahkan keterangan…" placeholder.
 */
export function findFirstTextBand(screen: RawScreen, strip: { x1: number; x2: number; y1: number; y2: number }): { y: number; height: number } | null {
  const { width, rgba } = screen;
  const inkRow = (y: number) => {
    for (let x = strip.x1; x < strip.x2; x += 2) {
      const i = (y * width + x) * 4;
      if (rgba[i] < 235 || rgba[i + 1] < 235 || rgba[i + 2] < 235) return true;
    }
    return false;
  };
  let start = -1;
  for (let y = strip.y1; y < strip.y2; y++) {
    const ink = inkRow(y);
    if (ink && start < 0) start = y;
    if (!ink && start >= 0) {
      const height = y - start;
      if (height >= 18 && height <= 90) return { y: Math.round(start + height / 2), height };
      start = -1;
    }
  }
  return null;
}

type QueryValue = string | readonly string[];
interface NodeQuery { resourceId?: string; contentDesc?: QueryValue; text?: QueryValue }

export interface AdapterClock { sleep(ms: number): Promise<void>; now(): number }
const realClock: AdapterClock = { sleep: (ms) => delay(ms).then(() => undefined), now: () => Date.now() };

/**
 * ADB/uiautomator implementation of the Instagram UI adapter for one emulator.
 *
 * Every step asserts both the screen it starts from and the screen it must arrive at; when a
 * required control is missing or ambiguous it raises InstagramScreenExpectationError instead of
 * tapping something that merely looks close. Share is detected but never pressed here: pressing it
 * is refused with InstagramPublishNotApprovedError until publish is explicitly approved.
 */
export class AdbInstagramUiAdapter implements InstagramUiAdapter {
  private readonly transport: InstagramUiTransport;

  private readonly clock: AdapterClock;
  private stagedReel?: string;
  private reelTarget?: { mode: ReelPublish; kind: 'direct' | 'audio' | 'about'; node: UiNode };
  private audioReviewPending = false;
  private aboutPending = false;
  /** Set before the approved Reel Share tap: from then on the composer is never discarded. */
  private reelShareTapped = false;
  /** Set once this session selected the staged Reel and typed its caption on the current composer. */
  private reelComposed = false;
  /** Username named by the last human-verification wall seen by detectSecurityState. */
  checkpointSubject: string | null = null;

  constructor(private readonly serial: string, transport?: InstagramUiTransport, userId = 0, clock: AdapterClock = realClock) {
    if (!isAdbSerial(serial)) throw new Error('Invalid ADB device serial');
    this.transport = transport ?? new AdbInstagramUiTransport(serial, userId);
    this.clock = clock;
  }

  /**
   * Make `username` the active Instagram account of this app slot, through the account switcher on
   * the own profile (observed on Instagram 458). Taps only the row whose username is an exact match
   * and confirms the switch by reading the profile title again. Returns false when the account is not
   * in this slot's switcher, so the caller fails closed.
   */
  async switchAccount(username: string): Promise<boolean> {
    const target = username.replace(/^@/, '').toLowerCase();
    if (!/^[a-z0-9._]{1,30}$/.test(target)) return false;
    await this.requireSlotFocus();
    let nodes = await this.dump();
    if (!this.isProfileScreen(nodes)) {
      await this.openProfileTab(nodes);
      nodes = await this.waitForScreen((n) => this.isProfileScreen(n), 'own profile did not open');
    }
    const identity = profileIdentity(nodes);
    if (!identity) throw new InstagramScreenExpectationError('Profile username title not found');
    if (identity.username.toLowerCase() === target) return true;
    await this.requireSlotFocus();
    const { classifyScreen, parseSwitcher } = await import('./InstagramAccountScanner');
    await this.tapAndArrive(nodes, { resourceId: identity.opener.resourceId, text: identity.opener.text }, 'open account switcher', (n) => classifyScreen(n) === 'SWITCHER',
      (n) => this.isProfileScreen(n), 'Account switcher did not open');
    for (let page = 0; page < 12; page++) {
      await delay(1200);
      const sheet = await this.dump();
      if (classifyScreen(sheet) !== 'SWITCHER') throw new InstagramScreenExpectationError('Account switcher did not open');
      await this.requireSlotFocus();
      const lists = sheet.filter(n => n.resourceId.endsWith('recycler_view_container_id')
        && n.bounds.x2 > n.bounds.x1 && n.bounds.y2 > n.bounds.y1);
      const matches = sheet.filter(n => n.clickable && n.bounds.y2 > n.bounds.y1 && n.bounds.x2 > n.bounds.x1
        && (n.contentDesc || n.text).split(',')[0].trim().toLowerCase() === target);
      const row = matches[0];
      const box = lists[0]?.bounds;
      if (lists.length !== 1 || matches.length > 1 || (row && (!row.enabled || row.className !== 'android.view.ViewGroup'
          || row.bounds.y1 < box.y1 || row.bounds.y2 > box.y2 || row.bounds.x1 < box.x1 || row.bounds.x2 > box.x2))) {
        throw new InstagramScreenExpectationError(`Unsafe account row for @${target}; review the switcher`);
      }
      // The last visible row can be just a sliver. Compare against other rows on this device.
      const rowHeight = Math.max(0, ...sheet.filter(n => n.clickable && n.className === 'android.view.ViewGroup'
        && n.contentDesc && n.bounds.y1 >= box.y1 && n.bounds.y2 <= box.y2).map(n => n.bounds.y2 - n.bounds.y1));
      if (row && rowHeight > 0 && row.bounds.y2 - row.bounds.y1 >= rowHeight * 0.6) {
        await this.tapNode(row, `switch to @${target}`);
        await this.waitForScreen(async (n) => {
          await this.checkSwitchLogout(n, target);
          // The switch itself can raise Instagram's human-verification wall (18 Dec, HP-7D73).
          const wall = humanCheckSubject(n);
          if (wall) {
            this.checkpointSubject = wall;
            throw new InstagramSecurityError('CHECKPOINT', `Instagram asks to confirm a human for @${wall}; finish it on the phone`);
          }
          return this.isProfileScreen(n) && profileIdentity(n)?.username.toLowerCase() === target;
        }, `switch to @${target} did not complete`);
        await this.requireSlotFocus();
        return true;
      }
      if (parseSwitcher(sheet).reachedEnd) {
        if (row) throw new InstagramScreenExpectationError(`Unsafe account row for @${target}: clipped at list end`);
        break;
      }
      if (!this.transport.swipe || page === 11) throw new InstagramScreenExpectationError('Account list end not confirmed');
      const x = Math.round((box.x1 + box.x2) / 2);
      const inset = Math.round((box.y2 - box.y1) / 5);
      await this.transport.swipe(x, box.y2 - inset, x, box.y1 + inset, 600);
    }
    await this.transport.pressBack();
    return false;
  }

  /** IG 458 can still list a signed-out account, then show this alert in an untitled window.
   * Do not dismiss during detection. Only recover after the named skip has been recorded. */
  private signedOutUser(nodes: UiNode[]): string | null {
    const one = (id: string) => this.find(nodes, { resourceId: `${INSTAGRAM_PACKAGE}:id/${id}` });
    const headline = one('igds_headline_headline');
    const bodies = one('igds_headline_body');
    if (headline.length !== 1 || headline[0].text !== 'Kesalahan' || bodies.length !== 1) return null;
    const match = /^Anda telah keluar dari ([A-Za-z0-9._]{1,30})\. Pemilik akun mungkin telah mengubah kata sandi tersebut\.$/.exec(bodies[0].text.trim());
    return match?.[1].toLowerCase() ?? '';
  }

  private async ownsDialog(): Promise<boolean> {
    const pkg = await this.transport.focusedPackage();
    return pkg === INSTAGRAM_PACKAGE || (pkg === null && !!(await this.transport.ownsUntitledDialog?.()));
  }

  private async checkSwitchLogout(nodes: UiNode[], target: string): Promise<void> {
    const user = this.signedOutUser(nodes);
    if (user === null) return;
    if (user === target && await this.ownsDialog()) {
      throw new InstagramSecurityError('LOGIN_REQUIRED', `Instagram signed out @${target}; sign in manually on this phone and rescan`);
    }
    throw new InstagramScreenExpectationError('Instagram reported an error while switching; review the phone');
  }

  /** Called only after the failed switch has been recorded. Use raw dumps: no promo taps here. */
  async recoverSwitchLogout(target: string, previous: string): Promise<boolean> {
    const tr = this.transport;
    const username = target.toLowerCase();
    if (!/^[a-z0-9._]{1,30}$/.test(username) || !/^[a-z0-9._]{1,30}$/i.test(previous) || username === previous.toLowerCase()) return false;
    const classify = (nodes: UiNode[]) => {
      if (this.signedOutUser(nodes) !== username || nodes.filter(n => n.text.trim()).length !== 3
        || nodes.some(n => n.className === 'android.widget.EditText' || (n.contentDesc && n.contentDesc !== n.text))) return;
      const primary = this.find(nodes, { resourceId: `${INSTAGRAM_PACKAGE}:id/primary_button` });
      const ok = primary[0];
      if (primary.length !== 1 || ok.text !== 'Oke' || !ok.clickable) return;
      const body = nodes.find(n => n.resourceId === `${INSTAGRAM_PACKAGE}:id/igds_headline_body`);
      if (!body) return;
      // Redmi Dual App marks the heading and the wrapper around Oke as clickable.
      // Accept only those exact passive nodes in the confirmed named logout dialog.
      const title = nodes.find(n => n.resourceId === `${INSTAGRAM_PACKAGE}:id/igds_headline_headline`);
      const rows = this.find(nodes, { resourceId: `${INSTAGRAM_PACKAGE}:id/primary_button_row` });
      const row = rows[0];
      if (rows.length > 1 || (row && (row.className !== 'android.widget.FrameLayout' || row.text || row.contentDesc
          || row.bounds.x1 > ok.bounds.x1 || row.bounds.x2 < ok.bounds.x2
          || row.bounds.y1 > ok.bounds.y1 || row.bounds.y2 < ok.bounds.y2
          || row.bounds.y1 <= body.bounds.y2))) return;
      if (title?.clickable && (!row || title.className !== 'android.widget.TextView' || title.bounds.y2 > body.bounds.y1)) return;
      if (nodes.some(n => n.clickable && n !== ok && n !== body && n !== title && n !== row)) return;
      if (!body.clickable) return 'back' as const;
      if (ok.enabled && ok.bounds.x2 > ok.bounds.x1 && ok.bounds.y2 > ok.bounds.y1 && ok.center.y > body.center.y) return ok;
    };
    let nodes = await tr.dumpHierarchy();
    const first = classify(nodes);
    if (!first) return this.clearProfile(nodes, previous);
    if (!await this.ownsDialog()) return false;
    await this.clock.sleep(300);
    const second = classify(await tr.dumpHierarchy());
    if (!second || !await this.ownsDialog()) return false;
    if (first === 'back' && second === 'back') await tr.pressBack();
    else if (first !== 'back' && second !== 'back' && first.center.x === second.center.x && first.center.y === second.center.y) {
      await tr.tap(second.center.x, second.center.y);
    } else return false;
    await this.clock.sleep(1500);
    nodes = await tr.dumpHierarchy();
    if (await this.clearProfile(nodes, previous)) return true;
    // A confirmed logout can return to Home. Only open the native Profile tab, never a feed item.
    const homeTab = (list: UiNode[]) => {
      // The inactive camera host exists even on the normal Home screen.
      if (!this.isFeedScreen(list) || this.isProfileScreen(list)
          || this.reelOverlay(list.filter(n => n.resourceId !== `${INSTAGRAM_PACKAGE}:id/bottom_sheet_camera_container`))
          || list.some(n => n.className === 'android.widget.EditText' || /checkpoint|login|challenge|recycler_view_container_id/.test(n.resourceId))) return;
      const feed = this.find(list, { resourceId: INSTAGRAM_ID.feedTab });
      const tabs = this.find(list, { resourceId: INSTAGRAM_ID.profileTab });
      const tab = tabs[0];
      if (feed.length === 1 && feed[0].selected && tabs.length === 1 && tab.enabled && tab.clickable && !tab.selected
          && /^(Profil|Profile)(,|$)/.test(tab.contentDesc) && tab.center.x > feed[0].center.x
          && Math.abs(tab.center.y - feed[0].center.y) < 15) return tab;
    };
    const tab = homeTab(nodes);
    if (!tab || await tr.focusedPackage() !== INSTAGRAM_PACKAGE) return false;
    const again = homeTab(await tr.dumpHierarchy());
    if (!again || tab.center.x !== again.center.x || tab.center.y !== again.center.y || await tr.focusedPackage() !== INSTAGRAM_PACKAGE) return false;
    await tr.tap(again.center.x, again.center.y);
    await this.clock.sleep(1500);
    return this.clearProfile(await tr.dumpHierarchy(), previous);
  }

  /** Operator recheck only: never launch, switch, dismiss, or verify an account here. */
  async hasClearProfile(): Promise<boolean> {
    return this.clearProfile(await this.transport.dumpHierarchy());
  }

  private async clearProfile(nodes: UiNode[], previous?: string): Promise<boolean> {
    const tr = this.transport;
    if (await tr.focusedPackage() !== INSTAGRAM_PACKAGE || !this.isProfileScreen(nodes)
      || nodes.some(n => n.resourceId.includes(':id/igds_headline_') || n.resourceId.endsWith('recycler_view_container_id'))
      || this.isCaptionScreen(nodes) || this.isEditorScreen(nodes) || this.isGalleryScreen(nodes)) return false;
    const username = profileIdentity(nodes)?.username.toLowerCase() ?? '';
    return /^[a-z0-9._]{1,30}$/.test(username) && (!previous || username === previous.toLowerCase())
      && !!tr.screenRaw && profileOverlay(await tr.screenRaw()) === 'clear';
  }

  private savedScales: string[] | null = null;

  /**
   * Instagram keeps animating (autoplay video, shimmer), so uiautomator never sees an idle UI and
   * cannot read the screen. For the length of one job the phone's animation scales are set to 0 —
   * the standard UI-automation setting — and the previous values are restored afterwards.
   * PHONE_FREEZE_ANIMATIONS=false turns this off.
   */
  private ratingAllowed = false;
  private ratingHandled = false;

  // Match only the Indonesian review prompt. Never rate the app, touch a login,
  // or tap a generic negative button based on coordinates alone.
  private ratingDecline(nodes: UiNode[]) {
    const label = (n: UiNode) => (n.text || n.contentDesc || '').trim();
    const named = (s: string) => nodes.filter(n => label(n) === s);
    if (nodes.some(n => n.className?.endsWith('EditText') || /login|checkpoint|challenge|password|_nux_|permission|logout/.test(n.resourceId))) return;
    if (!nodes.some(n => label(n).startsWith('Jika Anda senang menggunakan Instagram') && label(n).includes('memberinya peringkat'))) return;
    const no = named('Tidak, terima kasih'), later = named('Ingatkan saya nanti'), rate = named('Beri peringkat Instagram');
    if (no.length !== 1 || later.length !== 1 || !rate.length || rate.length > 2) return;
    const target = no[0];
    if (!target.enabled || target.bounds.y2 - target.bounds.y1 < 18 || target.bounds.x2 <= target.bounds.x1
        || !rate.some(n => n.center.y < later[0].center.y) || later[0].bounds.y2 > target.bounds.y1
        || Math.abs(later[0].center.x - target.center.x) > 60) return;
    return target;
  }

  private async readWithRatingGuard(): Promise<UiNode[]> {
    const tr = this.transport;
    const nodes = await tr.dumpHierarchy();
    if (!this.ratingAllowed || !nodes.some(n => (n.text || n.contentDesc) === 'Beri peringkat Instagram')) return nodes;
    const first = this.ratingDecline(nodes);
    if (!first || this.ratingHandled || await tr.focusedPackage() !== INSTAGRAM_PACKAGE) {
      throw new InstagramScreenExpectationError('Instagram rating prompt requires review');
    }
    await this.clock.sleep(300);
    const next = this.ratingDecline(await tr.dumpHierarchy());
    if (!next || next.center.x !== first.center.x || next.center.y !== first.center.y || next.resourceId !== first.resourceId
        || await tr.focusedPackage() !== INSTAGRAM_PACKAGE) throw new InstagramScreenExpectationError('Instagram rating prompt changed');
    this.ratingHandled = true;
    await tr.tap(next.center.x, next.center.y);
    await this.clock.sleep(1100);
    const after = await tr.dumpHierarchy();
    if (await tr.focusedPackage() !== INSTAGRAM_PACKAGE || after.some(n => (n.text || n.contentDesc) === 'Beri peringkat Instagram')) {
      throw new InstagramScreenExpectationError('Instagram rating prompt did not clear');
    }
    console.info('[RockBase] Instagram rating declined');
    return after;
  }

  /** Gallery permissions granted at the start of this session (empty when already allowed). */
  galleryGranted: string[] = [];

  async beginSession(): Promise<void> {
    this.ratingAllowed = true; this.ratingHandled = false;
    // Without gallery access Android stops Create with a permission prompt (new Dual app slots).
    if (this.transport.ensureGalleryAccess) {
      try { this.galleryGranted = await this.transport.ensureGalleryAccess(); } catch (error) {
        throw new InstagramScreenExpectationError(`Instagram cannot open the gallery in this slot; allow Photos and videos for Instagram on the phone (${(error as Error).message})`);
      }
    }
    if (process.env.PHONE_FREEZE_ANIMATIONS === 'false' || !this.transport.animationScales || !this.transport.setAnimationScales) return;
    const current = await this.transport.animationScales();
    if (current.length !== 3 || current.every((v) => v === '0' || v === '0.0')) return;
    this.savedScales = current;
    await this.transport.setAnimationScales(['0', '0', '0']);
  }

  async endSession(): Promise<void> {
    this.ratingAllowed = false;
    if (!this.savedScales || !this.transport.setAnimationScales) return;
    const restore = this.savedScales;
    this.savedScales = null;
    await this.transport.setAnimationScales(restore);
  }

  /** Dump the current Android UI hierarchy through uiautomator (app-agnostic, used by inspection). */
  async dumpHierarchy(): Promise<UiNode[]> {
    return this.dump();
  }

  async ensureInstagramForeground(): Promise<void> {
    await this.transport.launchInstagram();
    for (let attempt = 0; attempt < 6; attempt++) {
      if (await this.transport.focusedPackage() === INSTAGRAM_PACKAGE) {
        await this.recoverStaleComposer();
        return;
      }
      await delay(1000);
    }
    throw new InstagramScreenExpectationError('Instagram did not come to the foreground; review the device screen');
  }

  async captureEvidence(tag: string): Promise<string> {
    const directory = path.resolve(process.cwd(), 'uploads', 'android-evidence');
    await fs.mkdir(directory, { recursive: true });
    const safeTag = tag.replace(/[^a-zA-Z0-9-]+/g, '-').slice(0, 80);
    const file = path.join(directory, `${Date.now()}-${safeTag || 'evidence'}.png`);
    const image = await this.transport.screenshot();
    if (image.subarray(1, 4).toString('ascii') !== 'PNG') throw new Error('Evidence screenshot is not a PNG');
    await fs.writeFile(file, image);
    return file;
  }

  // ── Instagram-specific steps, implemented from real observation ──

  /**
   * Screen classification.
   *
   * Positive signals are observed resource-ids. The sign-in wall is detected from the strings the
   * official app shows on its sign-in screen (observed while signed out on the same build); that
   * screen's resource-ids were never dumped, so its detection is deliberately text-based and
   * requires two independent strings before it is trusted. Anything else is UNKNOWN — never "OK".
   */
  async detectSecurityState(): Promise<InstagramSecurityState> {
    const nodes = await this.dump();
    const texts = nodes.map((n) => n.text.toLowerCase());
    const signals = [
      texts.some((t) => t.includes('username, email or mobile number')),
      texts.some((t) => t.trim() === 'log in'),
      texts.some((t) => t.includes('forgot password')),
      texts.some((t) => t.trim() === 'create new account'),
    ].filter(Boolean).length;
    if (signals >= 2) return 'LOGIN_REQUIRED';
    this.checkpointSubject = humanCheckSubject(nodes);
    if (this.checkpointSubject) return 'CHECKPOINT';
    if (this.stagedReel && this.reelClear(nodes)) return 'OK';
    if (this.reelTarget && this.reelAction(nodes, this.reelTarget.mode)?.kind === this.reelTarget.kind) return 'OK';
    if (this.hasKnownSurface(nodes)) return 'OK';
    return 'UNKNOWN';
  }

  async readActiveUsername(): Promise<string | null> {
    await this.requireSlotFocus();
    let nodes = await this.dump();
    if (!this.isProfileScreen(nodes)) {
      await this.openProfileTab(nodes);
      nodes = await this.waitForScreen((n) => this.isProfileScreen(n), 'own profile did not open');
    }
    return profileIdentity(nodes)?.username ?? null;
  }

  /**
   * Tap the own-profile tab. After a Reel Share Instagram 458 lands on the Reels tab, where the tab
   * bar reports clipped 30 px bounds and the video scrubber takes a tap at their centre (observed on
   * the Redmi: the tab never opened). One Back returns to Home; the Reels video is never tapped.
   */
  private async openProfileTab(nodes: UiNode[]): Promise<void> {
    const onReels = (list: UiNode[]) => this.find(list, { resourceId: INSTAGRAM_ID.clipsTab }).some(n => n.selected);
    if (onReels(nodes)) {
      await this.transport.pressBack();
      await this.clock.sleep(1500);
      nodes = await this.dump();
      if (onReels(nodes)) throw new InstagramScreenExpectationError('Instagram stayed on the Reels tab; review the phone');
      await this.requireSlotFocus();
    }
    await this.tapAndArrive(nodes, { resourceId: INSTAGRAM_ID.profileTab }, 'open own profile', (n) => this.isProfileScreen(n),
      (n) => this.find(n, { resourceId: INSTAGRAM_ID.profileTab }).length === 1 && !this.isProfileScreen(n), 'own profile did not open');
  }

  private async requireSlotFocus(): Promise<void> {
    if (await this.transport.focusedPackage() !== INSTAGRAM_PACKAGE) {
      throw new InstagramScreenExpectationError('Expected Instagram slot lost focus; review the phone');
    }
  }

  async openCreatePost(expectedUsername?: string): Promise<void> {
    await this.requireSlotFocus();
    let nodes = await this.dump();
    if (!this.isProfileScreen(nodes)) {
      await this.openProfileTab(nodes);
      nodes = await this.waitForScreen((n) => this.isProfileScreen(n), 'own profile did not open, cannot reach Create Post');
    }
    if (expectedUsername !== undefined) {
      const current = profileIdentity(nodes)?.username.toLowerCase();
      if (!current || current !== expectedUsername.replace(/^@/, '').toLowerCase()) {
        throw new InstagramScreenExpectationError('Instagram profile changed before Create; review the phone');
      }
    }
    await this.requireSlotFocus();
    // A tooltip anchored on Create ("Butuh inspirasi...", live on IG 458) can also swallow the first tap.
    const sheet = await this.tapAndArrive(nodes, { resourceId: INSTAGRAM_ID.createEntry }, 'open the creation sheet',
      (n) => this.find(n, { contentDesc: IG_TEXT.createNewPost }).length === 1, (n) => this.isProfileScreen(n), 'the creation sheet did not open');
    // Strictly the single-image post row: never a reel / story / live / edit entry.
    await this.tapNode(this.requireOne(sheet, { contentDesc: IG_TEXT.createNewPost }, '"Create new post" row'), 'choose "Create new post"');
    await this.waitForScreen((n) => this.isGalleryScreen(n), 'the gallery picker did not open');
  }

  /**
   * Select exactly the staged image.
   *
   * Instagram's picker shows creation time, not filenames, so the staged file is identified by its
   * modification time on the device (the same clock the picker renders) within a two-minute window,
   * and the selection is only accepted once the picker itself reports exactly one selected tile.
   */
  async selectStagedImage(remotePath: string): Promise<InstagramImageSelection> {
    this.stagedReel = undefined;
    this.reelComposed = false;
    this.aboutPending = false;
    this.reelShareTapped = false;
    this.reelTarget = undefined;
    this.audioReviewPending = false;
    const reel = /\.mp4$/i.test(remotePath);
    const fileMinutes = await this.transport.fileTimestampMinutes(remotePath);
    if (fileMinutes === null) {
      throw new InstagramScreenExpectationError(`could not read the staged image timestamp on the device (${remotePath})`);
    }
    const nodes = await this.waitForScreen((n) => this.isGalleryScreen(n), 'the gallery picker is not open');
    const initial = this.tiles(nodes).filter((t) => tileSelected(t.contentDesc));
    if (initial.length > 1) {
      throw new InstagramScreenExpectationError(`refusing to continue: ${initial.length} images are already selected (single-image post expected)`);
    }
    const matches = async () => {
      const candidates = this.tiles(await this.dump()).filter(t => {
        const at = parseTileCreatedAt(t.contentDesc);
        // One minute of slack for videos: staging at 08:02:59 showed "8:02" on the tile while the
        // device clock already read 8:03 (19 Dec, HP-7D73). The single-candidate guard below still
        // refuses any ambiguous pick, so two videos close together can never be confused.
        return (reel ? /\bvideo\b/i : /\b(photo|foto)\b/i).test(t.contentDesc)
          && at !== null && Math.abs(at - fileMinutes) <= (reel ? 1 : 2);
      });
      if (reel && candidates.length > 1) throw new InstagramScreenExpectationError('Ambiguous video selection');
      return candidates;
    };
    let target = (await matches())[0];
    for (let attempt = 0; !target && attempt < 10; attempt++) {
      await delay(2000);
      target = (await matches())[0];
    }
    if (!target) {
      const seen = this.tiles(nodes).map((t) => t.contentDesc);
      // Diagnostics: the staged minute on the device and what each tile parses to (locale mixes
      // were observed: English template with an id-ID clock, 24-hour clock without AM/PM).
      console.info('[RockBase] staged minute', fileMinutes, 'tiles', JSON.stringify(this.tiles(nodes).map((t) => [parseTileCreatedAt(t.contentDesc), t.contentDesc.slice(0, 80)])));
      throw new InstagramScreenExpectationError(`the staged image did not appear in the picker (staged ${fileMinutes}; tiles: ${JSON.stringify(seen)})`);
    }
    if (!tileSelected(target.contentDesc)) {
      await this.tapNode(target, 'select the staged image');
    }
    const after = await this.waitForScreen(
      (n) => this.tiles(n).some((t) => tileSelected(t.contentDesc)),
      'the image selection was not registered by Instagram',
    );
    const selected = this.tiles(after).filter((t) => tileSelected(t.contentDesc));
    if (selected.length !== 1) {
      throw new InstagramScreenExpectationError(`expected exactly one selected image after selecting, saw ${selected.length}`);
    }
    const selectedAt = parseTileCreatedAt(selected[0].contentDesc);
    if (selectedAt === null || Math.abs(selectedAt - fileMinutes) > (reel ? 1 : 2)
        || !(reel ? /\bvideo\b/i : /\b(photo|foto)\b/i).test(selected[0].contentDesc)) {
      throw new InstagramScreenExpectationError(`the selected image is not the staged image (selected: ${selected[0].contentDesc})`);
    }
    if (reel) this.stagedReel = selected[0].contentDesc;
    return { selectedTile: selected[0].contentDesc, selectedImageCount: 1 };
  }

  async enterCaption(caption: string): Promise<void> {
    const lines = caption.split(/\r?\n/);
    for (const line of lines) {
      const problem = line ? textInputProblem(line) : null;
      if (problem) throw new InstagramScreenExpectationError(`the caption cannot be typed on the device: ${problem}`);
    }
    if (lines.length > 1 && !this.transport.pressEnter) throw new InstagramScreenExpectationError('multi-line captions need an Enter key on this transport');
    let nodes = await this.dump();
    if (!this.isGalleryScreen(nodes)) {
      throw new InstagramScreenExpectationError('caption entry started from an unexpected screen: the picker with a selected image was expected');
    }
    const selected = this.tiles(nodes).filter((t) => tileSelected(t.contentDesc));
    if (selected.length !== 1) {
      throw new InstagramScreenExpectationError(`refusing to continue with ${selected.length} selected images (single-image post expected)`);
    }
    if (this.stagedReel) {
      if (selected[0].contentDesc !== this.stagedReel || !this.reelNode(nodes, 'video_preview_view') || this.reelOverlay(nodes)) {
        throw new InstagramScreenExpectationError('Reel selection changed');
      }
      await this.reelTap(this.reelNode(nodes, 'next_button_textview', 'Selanjutnya'), 'video picker Next');
      return this.enterReelCaption(lines);
    }
    if (/video/i.test(selected[0].contentDesc)) throw new InstagramScreenExpectationError('Unexpected video in photo picker');
    // Retried only while the picker still shows exactly this one selected image (the tap did nothing).
    const chosen = selected[0].contentDesc;
    nodes = await this.tapAndArrive(nodes, { resourceId: INSTAGRAM_ID.galleryNext, text: IG_TEXT.next }, 'picker Next', (n) => this.isEditorScreen(n),
      (n) => this.isGalleryScreen(n) && this.tiles(n).filter((t) => tileSelected(t.contentDesc)).map((t) => t.contentDesc).join('|') === chosen,
      'the post editor did not open');
    if (this.find(nodes, { resourceId: INSTAGRAM_ID.editorNext }).length === 1) {
      await this.tapNode(this.requireOne(nodes, { resourceId: INSTAGRAM_ID.editorNext }, 'editor Next'), 'editor Next');
    } else {
      // 458 quick editor: the "Selanjutnya" pill is drawn outside the accessibility tree. It is found
      // by colour in the bottom-right corner and the tap only counts if the caption screen follows.
      await this.tapPrimaryButton((w, h) => ({ x1: Math.round(w * 0.45), y1: Math.round(h * 0.82), x2: w, y2: Math.round(h * 0.97) }), 'editor Next');
    }
    nodes = await this.waitForScreen((n) => this.isCaptionScreen(n), 'the caption screen did not open');
    nodes = await this.dismissInformationalSheet(nodes);
    const field = this.find(nodes, { resourceId: INSTAGRAM_ID.captionField });
    if (field.length === 1) {
      await this.tapNode(field[0], 'focus the caption field');
    } else {
      await this.focusHiddenCaptionField();
    }
    await this.typeCaptionLines(lines);
    nodes = await this.dump();
    const done = this.find(nodes, { resourceId: INSTAGRAM_ID.captionDone });
    const inlineOk = this.inlineCaptionOk(nodes);
    if (done.length === 1) {
      // 458: "Selesai" closes the caption editor (it is not Share).
      await this.tapNode(this.clickableWithin(nodes, done[0]) ?? done[0], 'close the caption editor');
    } else if (inlineOk) {
      // 458 inline variant: "Oke" in the action bar ends caption editing (Share is the footer button).
      await this.tapNode(inlineOk, 'close the inline caption editor (Oke)');
    } else {
      // 447: focused caption field opens an in-place editor; BACK commits the text and returns.
      await this.transport.pressBack();
    }
    const filled = await this.waitForScreen(
      (n) => this.isCaptionScreen(n) && !this.isCaptionEditing(n) && (this.captionText(n) !== null || this.find(n, { resourceId: INSTAGRAM_ID.shareContent }).length === 1),
      'the caption screen did not come back after entering the caption',
    );
    const text = this.captionText(filled);
    // 458 does not expose the caption to accessibility; it is checked on the published post instead.
    if (text !== null && text !== caption) {
      throw new InstagramScreenExpectationError(`the caption on screen does not match the approved caption (saw ${JSON.stringify(text)})`);
    }
  }

  private async typeCaptionLines(lines: string[]) {
    for (let i = 0; i < lines.length; i++) {
      // The keyboard commits typed text asynchronously: an Enter sent straight after `input text`
      // was observed to lose the following line on the Redmi. Give each step a moment.
      if (lines[i]) { await this.transport.sendText(lines[i]); await this.clock.sleep(700); }
      if (i < lines.length - 1) { await this.transport.pressEnter!(); await this.clock.sleep(500); }
    }
    await delay(1200);
  }

  // Reel controls on Indonesian IG 458. In particular, share_button can mean Next OR Share.
  private reelNode(nodes: UiNode[], id: string, desc?: string) {
    const found = this.find(nodes, { resourceId: `${INSTAGRAM_PACKAGE}:id/${id}` });
    return found.length === 1 && (!desc || found[0].contentDesc === desc) ? found[0] : undefined;
  }

  private reelOverlay(nodes: UiNode[]) {
    return nodes.some(n => /bottom_sheet|action_sheet|_nux_|dialog|igds_headline/.test(n.resourceId));
  }

  private reelEditor(nodes: UiNode[]) {
    return !this.reelOverlay(nodes) && !!this.reelNode(nodes, 'clips_right_action_button', 'Berikutnya')
      && !!this.reelNode(nodes, 'capture_interactive_drawable_container', 'Pratinjau reel diputar');
  }

  private reelDetails(nodes: UiNode[]) {
    return this.reelNode(nodes, 'action_bar_title')?.text === 'Reel baru'
      && !!this.reelNode(nodes, 'save_draft_button', 'Simpan draf') && !!this.reelNode(nodes, 'share_button');
  }

  private reelClear(nodes: UiNode[]) {
    return this.reelDetails(nodes) && !this.reelOverlay(nodes) && !nodes.some(n => n.contentDesc === 'Selesai' || (n.resourceId === `${INSTAGRAM_PACKAGE}:id/action_bar_button_text` && n.text === 'Oke'));
  }

  private audioChoice(nodes: UiNode[]) {
    return this.reelDetails(nodes) && this.reelNode(nodes, 'clips_original_audio_nux_sheet_title')?.text === 'Pembaruan terhadap audio asli Anda'
      && !!this.reelNode(nodes, 'clips_original_audio_nux_sheet_share_button', 'Bagikan')
      && !!this.reelNode(nodes, 'clips_original_audio_nux_sheet_turn_off_and_share_button', 'Nonaktifkan dan bagikan');
  }

  private async reelTap(node: UiNode | undefined, label: string) {
    if (!node?.enabled || !node.clickable) throw new InstagramScreenExpectationError(`Missing or disabled ${label}`);
    await this.requireSlotFocus();
    await this.tapNode(node, label);
  }

  private async reelBack() {
    await this.requireSlotFocus();
    await this.transport.pressBack();
    await this.clock.sleep(1500);
  }

  /**
   * Caption editor "done" control in the Reel action bar: "Oke" (action_bar_button_text) or the older
   * "Selesai" (Redmi exposes it twice). Bound to the action bar itself, never to fixed coordinates.
   */
  private reelDone(nodes: UiNode[]) {
    if (!this.reelDetails(nodes) || this.reelOverlay(nodes)) return;
    const { width, height } = this.screenSize(nodes);
    const bar = this.reelNode(nodes, 'action_bar');
    const inBar = (n: UiNode) => n.enabled && n.clickable && n.center.x > width * 0.6
      && (bar ? n.center.y >= bar.bounds.y1 && n.center.y <= bar.bounds.y2 : n.center.y < height * 0.13);
    const ok = this.find(nodes, { resourceId: `${INSTAGRAM_PACKAGE}:id/action_bar_button_text` }).filter(n => n.text === 'Oke' || n.contentDesc === 'Oke');
    const done = nodes.filter(n => n.contentDesc === 'Selesai');
    if (ok.length === 1 && !done.length && inBar(ok[0])) return ok[0];
    if (!ok.length && done.length > 0 && done.length <= 2 && done.every(n => inBar(n)
        && n.center.x === done[0].center.x && n.center.y === done[0].center.y)) return done[0];
  }

  /**
   * IG 458 draws the Reel caption field with Compose: it is not in the accessibility tree and its
   * placeholder text differs between accounts, so it is located structurally. It sits below the media
   * preview ("Pratinjau" or the "Edit sampul" cover) and above the first option row; its placeholder
   * is the first painted text band there. Only a grey placeholder is accepted: a field that already
   * holds (black) text, a missing anchor or an accessible node inside the field area means "unknown
   * layout" and nothing is tapped. The tap is confirmed afterwards by the input method (see
   * requireCaptionInput) before a single character is typed.
   */
  private reelCaptionTarget(nodes: UiNode[], screen: RawScreen): { x: number; y: number } | undefined {
    const { width: w, height: h } = screen;
    if (w < 600 || h < 1200 || !this.reelClear(nodes)) return;
    const shown = (n: UiNode) => n.bounds.y2 > n.bounds.y1 && n.bounds.x2 > n.bounds.x1;
    const previews = this.find(nodes, { contentDesc: 'Pratinjau' }).filter(shown);
    const covers = nodes.filter(n => n.text === 'Edit sampul' && shown(n));
    const rows = nodes.filter(n => shown(n) && ['Tandai orang', 'Tambahkan lokasi', 'Tambahkan Label AI'].includes(n.text));
    let top: number;
    let window: { y1: number; y2: number };
    const inside = (c: UiNode, p: UiNode) => c.bounds.x1 >= p.bounds.x1 && c.bounds.x2 <= p.bounds.x2
      && c.bounds.y1 >= p.bounds.y1 && c.bounds.y2 <= p.bounds.y2 + 4;
    if (previews.length <= 1 && covers.length <= 1 && previews.length + covers.length >= 1
        && (!previews.length || !covers.length || inside(covers[0], previews[0]))) {
      // The cover chip ("Edit sampul") sits on the preview; together they are one media block.
      top = Math.max(...[...previews, ...covers].map(n => n.bounds.y2));
      window = { y1: top + 8, y2: top + Math.round(h * 0.12) };
    } else if (!previews.length && !covers.length) {
      // Preview not exposed (observed on one Redmi build): the field keeps its usual place below the
      // 9:16 preview, so only the historical band window is searched.
      top = Math.round(h * 0.425);
      window = { y1: Math.round(h * 0.4375), y2: Math.round(h * 0.52) };
    } else return;
    const below = rows.filter(r => r.bounds.y1 > top).map(r => r.bounds.y1);
    const bottom = below.length ? Math.min(...below) : 0;
    if (!bottom || bottom - top < Math.round(h * 0.05)) return;
    window.y2 = Math.min(window.y2, bottom - 4);
    // Some IG 458 builds (HP-7D73, 18 Dec) expose the field: one EditText caption_input_text_view whose text is
    // still its placeholder. Use it only when it is the single such field, below the media and above the rows.
    const fields = nodes.filter(n => shown(n) && n.resourceId.endsWith('/caption_input_text_view'));
    if (fields.length) {
      const f = fields[0];
      return fields.length === 1 && f.clickable && f.enabled && f.bounds.y1 > top && f.bounds.y2 <= bottom
        && /^(Tulis keterangan|Tambahkan keterangan)[^\n]*(\.\.\.|\u2026)$/.test(f.text.trim())
        ? { x: Math.round(w * 0.3), y: f.center.y } : undefined;
    }
    if (nodes.some(n => shown(n) && (n.text || n.contentDesc) && n.bounds.y1 < window.y2 && n.bounds.y2 > window.y1)) return;
    const strip = { x1: Math.round(w * 0.04), x2: Math.round(w * 0.2) };
    // Dark theme: invert, so grey placeholder stays "grey" and white typed text becomes "black" (refused).
    if (darkBackground(screen, { x1: strip.x1, x2: Math.round(w * 0.7), y1: window.y1 })) screen = invertScreen(screen);
    const band = findFirstTextBand(screen, { ...strip, ...window });
    if (!band) return;
    const ink = darkestSum(screen, { x1: strip.x1, x2: Math.round(w * 0.7), y1: band.y - Math.ceil(band.height / 2), y2: band.y + Math.ceil(band.height / 2) });
    if (ink < 200 || ink > 600) return; // black = already filled, near-white = no placeholder
    return { x: Math.round(w * 0.3), y: band.y };
  }

  /** The soft keyboard must be serving Instagram's caption view before anything is typed. */
  private async requireCaptionInput(): Promise<void> {
    if (!this.transport.inputTarget) return;
    for (let attempt = 0; attempt < 4; attempt++) {
      const input = await this.transport.inputTarget();
      if (input.shown && input.view === 'caption_input_text_view') return;
      await this.clock.sleep(600);
    }
    throw new InstagramScreenExpectationError('Reel caption field did not take the keyboard; nothing typed');
  }

  private async enterReelCaption(lines: string[]) {
    // Some IG 458 accounts skip the editor. Never treat the details CTA as editor Next.
    let nodes = await this.waitForScreen(n => {
      if (recordAudioPrompt(n)) {
        throw new InstagramScreenExpectationError('Instagram meminta izin mikrofon di slot ini. Izinkan atau tolak manual di HP; RockBase tidak memilih izin.');
      }
      return this.reelEditor(n) || this.reelDetails(n);
    }, 'Reel editor not recognized');
    if (!this.reelDetails(nodes)) {
      await this.reelTap(this.reelNode(nodes, 'clips_right_action_button', 'Berikutnya'), 'Reel editor Next');
      nodes = await this.waitForScreen(n => this.reelDetails(n), 'Reel details not recognized');
    }
    const dismissed = new Set<string>();
    while (this.reelDetails(nodes) && this.reelOverlay(nodes) && !this.audioChoice(nodes)) {
      const download = this.reelNode(nodes, 'clips_download_privacy_nux_title')?.text === 'Orang lain sekarang dapat mengunduh dan membagikan reel Anda'
        && this.reelNode(nodes, 'clips_download_privacy_nux_button', 'Lanjutkan')
        && this.reelNode(nodes, 'clips_download_privacy_nux_link', 'Kelola pengaturan');
      const reuse = this.reelNode(nodes, 'igds_headline_emphasized_headline')?.text === 'Cara baru menggunakan ulang'
        && this.reelNode(nodes, 'bb_primary_action_container', 'Oke')
        && this.reelNode(nodes, 'bb_secondary_action', 'Kelola pengaturan');
      const kind = download && !reuse ? 'download' : reuse && !download ? 'reuse' : null;
      if (!kind || dismissed.has(kind)) break;
      dismissed.add(kind);
      await this.reelBack(); // one Back per known notice; never select privacy settings
      nodes = await this.dump();
    }
    if (!this.reelClear(nodes) || !this.transport.screenRaw) throw new InstagramScreenExpectationError('Reel details obscured');
    const target = this.reelCaptionTarget(nodes, await this.transport.screenRaw());
    if (!target) throw new InstagramScreenExpectationError('Reel caption layout not recognized');
    await this.requireSlotFocus();
    await this.transport.tap(target.x, target.y);
    await this.waitForScreen(n => !!this.reelDone(n), 'Reel caption editor did not open', 4);
    await this.requireCaptionInput();
    await this.requireSlotFocus();
    await this.typeCaptionLines(lines);
    await this.reelTap(this.reelDone(await this.dump()), 'close Reel caption editor');
    await this.waitForScreen(n => this.reelClear(n), 'Reel caption editor still open');
    // This session selected the staged video and typed the caption on this composer.
    this.reelComposed = true;
  }

  private reelAction(nodes: UiNode[], mode: ReelPublish) {
    if (!this.stagedReel || mode !== reelPublishMode()) return;
    const visible = (node?: UiNode) => node?.enabled && node.clickable && !node.text
      && node.bounds.x2 > node.bounds.x1 && node.bounds.y2 - node.bounds.y1 >= 40;
    if (this.reelClear(nodes)) {
      const node = this.reelNode(nodes, 'share_button', 'Bagikan');
      // Anchor: the preview. Some accounts do not expose it to accessibility even when it is on screen (18 Dec,
      // HP-1); then only a composer this session built itself (staged video selected, caption typed) qualifies.
      const previews = this.find(nodes, { contentDesc: 'Pratinjau' }).length;
      const anchored = previews === 1 || (previews === 0 && this.reelComposed && !!this.reelNode(nodes, 'scroll_view'));
      if (node && visible(node) && anchored
          && !nodes.some(n => n !== node && n.clickable && /bagikan|share/i.test(n.contentDesc + n.text))) {
        return { kind: 'direct' as const, node };
      }
      return;
    }
    if (mode === 'allow_meta_ai' && !this.audioChoice(nodes)) {
      // "Tentang Reels" offers no opt-out: its Bagikan publishes and leaves original audio usable by
      // Meta AI. That is exactly what allow_meta_ai approves; every other mode stops before it.
      const about = this.aboutSheet(nodes);
      return about && visible(about.share) && !nodes.some(n => n !== about.share && n.clickable && n.bounds.y2 > n.bounds.y1
        && /bagikan|share/i.test(n.contentDesc + n.text) && !n.resourceId.endsWith('/share_button'))
        ? { kind: 'about' as const, node: about.share } : undefined;
    }
    if (mode === 'direct_only' || !this.audioChoice(nodes)) return;
    const yes = this.reelNode(nodes, 'clips_original_audio_nux_sheet_share_button', 'Bagikan');
    const no = this.reelNode(nodes, 'clips_original_audio_nux_sheet_turn_off_and_share_button', 'Nonaktifkan dan bagikan');
    if (!yes || !no || !visible(yes) || !visible(no) || yes.bounds.y2 > no.bounds.y1
        || this.reelNode(nodes, 'clips_original_audio_nux_sheet_content')?.text !== 'Audio asli dari reel ini dan reel mendatang yang Anda bagikan di Instagram bisa digunakan oleh orang di aplikasi dan situs web Meta AI untuk membuat video. Anda bisa menonaktifkan ini sekarang atau kapan saja di pengaturan Anda.'
        || nodes.some(n => /dialog|action_sheet|igds_headline|upsell|checkpoint|login/.test(n.resourceId)
          || (n.resourceId.includes('_nux_') && !n.resourceId.includes('/clips_original_audio_nux_sheet_'))
          || (n !== yes && n !== no && n.clickable && /bagikan|share/i.test(n.contentDesc + n.text)))) return;
    return { kind: 'audio' as const, node: mode === 'disable_meta_ai' ? no : yes };
  }

  private async reviewReel(mode?: ReelPublish) {
    this.reelTarget = undefined;
    let nodes = await this.dump();
    if (!this.reelClear(nodes)) throw new InstagramReelReviewError(false);
    // A long caption leaves "Reel baru" scrolled down: the preview (the anchor for a direct Share) is off screen
    // and Compose drops it from the dump (18 Dec, HP-1). Scroll the page back to the top, at most 2 swipes.
    for (let s = 0; s < 2 && this.transport.swipe && !this.find(nodes, { contentDesc: 'Pratinjau' }).length; s++) {
      const view = this.reelNode(nodes, 'scroll_view');
      if (!view || view.bounds.y2 - view.bounds.y1 < 600) break;
      const x = Math.round((view.bounds.x1 + view.bounds.x2) / 2);
      await this.transport.swipe(x, view.bounds.y1 + 250, x, view.bounds.y2 - 150, 450);
      await this.clock.sleep(900);
      nodes = await this.dump();
      if (!this.reelClear(nodes)) throw new InstagramReelReviewError(false);
    }
    const next = this.reelNode(nodes, 'share_button', 'Selanjutnya');
    if (next && !next.text && !nodes.some(n => /bagikan|share/i.test(n.contentDesc + n.text) && n.clickable)) {
      await this.reelTap(next, 'Reel Next');
      nodes = await this.dump();
    }
    this.audioReviewPending = this.audioChoice(nodes);
    const target = mode && this.reelAction(nodes, mode);
    if (!target && this.aboutCancel(nodes)) {
      this.aboutPending = true;
      throw new InstagramAboutReelError();
    }
    if (!mode || !target) throw new InstagramReelReviewError(this.audioReviewPending);
    this.reelTarget = { mode, kind: target.kind, node: target.node };
    return target.kind;
  }

  async pressReelShare(mode: ReelPublish): Promise<void> {
    const expected = this.reelTarget;
    this.reelTarget = undefined; // consume even if the device disconnects or the page changes
    if (!expected || mode !== expected.mode || mode !== reelPublishMode()) throw new InstagramPublishNotApprovedError();
    await this.requireSlotFocus();
    const current = this.reelAction(await this.transport.dumpHierarchy(), mode);
    if (!current || current.kind !== expected.kind || current.node.resourceId !== expected.node.resourceId
        || current.node.center.x !== expected.node.center.x || current.node.center.y !== expected.node.center.y) {
      throw new InstagramScreenExpectationError('Reel Share screen changed; no tap');
    }
    this.audioReviewPending = false;
    this.reelShareTapped = true;
    await this.reelTap(current.node, 'approved Reel Share');
    if (current.kind === 'about') {
      // Accepting "Tentang Reels" can be followed by the original-audio sheet; under allow_meta_ai the
      // same approval answers it ("Bagikan"). Anything else is left for verification to report.
      await this.clock.sleep(1500);
      const next = await this.transport.dumpHierarchy();
      const follow = this.audioChoice(next) ? this.reelAction(next, mode) : undefined;
      if (follow?.kind === 'audio') await this.reelTap(follow.node, 'approved original-audio choice');
    }
    await this.declineCrossPostUpsell(await this.dump());
  }

  /** "Tentang Reels" (first Reel of a public account): no opt-out, Bagikan publishes, Batal cancels. */
  private aboutSheet(nodes: UiNode[]) {
    if (!this.reelDetails(nodes) || this.audioChoice(nodes)
        || this.reelNode(nodes, 'clips_nux_sheet_title')?.text !== 'Tentang Reels'
        || !this.reelNode(nodes, 'clips_nux_sheet_text2')?.text.includes('Meta AI')
        || nodes.some(n => /dialog|action_sheet|igds_headline|upsell|checkpoint|login/.test(n.resourceId)
          || (n.resourceId.includes('_nux_') && !n.resourceId.includes('/clips_nux_sheet_')))) return;
    const share = this.reelNode(nodes, 'clips_nux_sheet_share_button', 'Bagikan');
    const cancel = this.reelNode(nodes, 'clips_nux_sheet_cancel_button', 'Batal');
    if (share?.clickable && share.enabled && cancel?.clickable && cancel.enabled && share.bounds.y2 <= cancel.bounds.y1
        && cancel.bounds.y2 - cancel.bounds.y1 >= 40 && cancel.bounds.x2 > cancel.bounds.x1) return { share, cancel };
  }

  // Without allow_meta_ai this sheet is never a publish target: only its Batal is used.
  private aboutCancel(nodes: UiNode[]) {
    return this.aboutSheet(nodes)?.cancel;
  }

  async saveAboutReel(username: string): Promise<boolean> {
    if (!this.stagedReel || !this.aboutPending || this.reelTarget) return false;
    this.aboutPending = false;
    const cancel = this.aboutCancel(await this.transport.dumpHierarchy());
    if (!cancel) return false;
    await this.reelTap(cancel, 'cancel About Reels');
    const details = await this.transport.dumpHierarchy();
    if (!this.reelClear(details)) return false;
    const save = this.reelNode(details, 'save_draft_button', 'Simpan draf');
    const next = this.reelNode(details, 'share_button', 'Selanjutnya');
    if (!save || !next || save.bounds.x2 >= next.bounds.x1 || save.bounds.y2 - save.bounds.y1 < 40) return false;
    await this.reelTap(save, 'save unshared Reel as draft');
    await this.clock.sleep(1800);
    let after = await this.transport.dumpHierarchy();
    if (this.isGalleryScreen(after) && !this.reelOverlay(after)) {
      await this.reelTap(this.reelNode(after, 'action_bar_cancel', 'Batal'), 'exit gallery after Save Draft');
      after = await this.transport.dumpHierarchy();
    }
    return this.clearProfile(after, username);
  }

  /**
   * "Simpan draf?" after leaving a Reel composer. Two renderings were recorded on IG 458: an action
   * sheet (rows) and an igds alert (primary / secondary / cancel buttons). Same three choices.
   */
  private draftDialog(nodes: UiNode[]): { discard: UiNode; save: UiNode } | undefined {
    const one = (id: string) => this.reelNode(nodes, id);
    if (one('igds_alert_dialog_headline')?.text === 'Simpan draf?') {
      const discard = one('igds_alert_dialog_primary_button');
      const save = one('igds_alert_dialog_secondary_button');
      const keep = one('igds_alert_dialog_cancel_button');
      if (discard?.text === 'Mulai dari awal' && save?.text === 'Simpan draf' && keep?.text === 'Teruskan mengedit'
          && !nodes.some(n => n.className?.endsWith('EditText') || /checkpoint|login|password/.test(n.resourceId))) return { discard, save };
      return;
    }
    if (one('action_sheet_header_text_view')?.text === 'Simpan draf?') {
      const rows = this.find(nodes, { resourceId: `${INSTAGRAM_PACKAGE}:id/action_sheet_row_text_view` });
      if (rows.map(n => n.text).join('|') === 'Mulai dari awal|Simpan draf|Teruskan mengedit') return { discard: rows[0], save: rows[1] };
    }
  }

  /** Any Reel composer surface this adapter knows how to leave (editor, details, sheets, picker). */
  private reelComposerStep(nodes: UiNode[], keepDraft: boolean): { node?: UiNode; back?: true; label: string } | undefined {
    const dialog = this.draftDialog(nodes);
    if (dialog) return { node: keepDraft ? dialog.save : dialog.discard, label: keepDraft ? 'save the open Reel as draft' : 'discard this unshared Reel' };
    const about = this.aboutCancel(nodes);
    if (about) return { node: about, label: 'cancel About Reels' };
    const done = this.reelDone(nodes);
    if (done) return { node: done, label: 'close Reel caption editor' };
    if (this.audioChoice(nodes)) return { back: true, label: 'close the original-audio sheet' };
    if (this.reelClear(nodes)) {
      const save = this.reelNode(nodes, 'save_draft_button', 'Simpan draf');
      return keepDraft && save ? { node: save, label: 'save the open Reel as draft' } : { back: true, label: 'leave Reel details' };
    }
    const preview = this.reelNode(nodes, 'capture_interactive_drawable_container', 'Pratinjau reel diputar');
    if (preview && !this.reelOverlay(nodes) && (this.reelNode(nodes, 'cancel_button', 'Batal') || this.reelEditor(nodes))) {
      return { back: true, label: 'leave the Reel editor' };
    }
    if (this.isGalleryScreen(nodes) && !this.reelOverlay(nodes)) {
      const cancel = this.reelNode(nodes, 'action_bar_cancel', 'Batal');
      if (cancel) return { node: cancel, label: 'close the picker' };
    }
  }

  /**
   * Leave the Reel this session staged and never shared, discarding it, and return to the account's
   * profile. Only known composer surfaces are touched; anything else stops (false) for a person.
   * Never used once the approved Share was tapped.
   */
  async abandonUnsharedReel(username: string): Promise<boolean> {
    if (!this.stagedReel || this.reelShareTapped) return false;
    this.stagedReel = undefined;
    this.reelTarget = undefined;
    this.audioReviewPending = false;
    this.aboutPending = false;
    return this.leaveComposer(username, false);
  }

  private async leaveComposer(username: string | undefined, keepDraft: boolean): Promise<boolean> {
    let previous = '';
    for (let step = 0; step < 10; step++) {
      if (await this.transport.focusedPackage() !== INSTAGRAM_PACKAGE) return false;
      const nodes = await this.transport.dumpHierarchy();
      if (username ? await this.clearProfile(nodes, username) : this.isProfileScreen(nodes) || this.isHomeScreen(nodes)) return true;
      const next = this.reelComposerStep(nodes, keepDraft);
      if (!next) return false;
      // The same step on an unchanged screen means the action had no effect: stop, never repeat it.
      const signature = `${next.label}|${nodes.map(n => `${n.resourceId}:${n.text}:${n.contentDesc}`).join(',')}`;
      if (signature === previous) return false;
      previous = signature;
      if (next.back) await this.reelBack();
      else { await this.reelTap(next.node, next.label); await this.clock.sleep(1500); }
    }
    return false;
  }

  /**
   * Session start: Instagram can reopen inside a Reel composer left by an earlier, interrupted job
   * (observed on the Redmi Dual App after a failed run: editor + "Simpan draf?"). Nothing in it
   * belongs to this job, so it is kept as a draft (never discarded, never shared) and Instagram is
   * brought back to its main screens. Returns true when something was left.
   */
  async recoverStaleComposer(): Promise<boolean> {
    if (this.stagedReel) return false;
    const nodes = await this.transport.dumpHierarchy();
    if (!this.reelComposerStep(nodes, true)) return false;
    if (!await this.leaveComposer(undefined, true)) {
      throw new InstagramScreenExpectationError('Instagram is inside an unfinished Reel composer; review the phone');
    }
    console.info('[RockBase] unfinished Reel composer saved as draft');
    return true;
  }

  async discardBlockedReel(username: string): Promise<boolean> {
    if (!this.stagedReel || !this.audioReviewPending) return false;
    return this.abandonUnsharedReel(username);
  }

  async reachPublishBoundary(mode?: ReelPublish): Promise<void | 'direct' | 'audio' | 'about'> {
    if (this.stagedReel) return this.reviewReel(mode);
    const nodes = await this.dismissInformationalSheet(await this.dump());
    if (!this.isCaptionScreen(nodes) || this.isCaptionEditing(nodes)) {
      throw new InstagramScreenExpectationError('the final Share screen is not the expected "New post" screen');
    }
  }

  async verifyPreparedState(expected: { caption: string }): Promise<InstagramPreparedState> {
    const nodes = await this.dismissInformationalSheet(await this.dump());
    const share = this.find(nodes, { resourceId: INSTAGRAM_ID.shareButton, contentDesc: IG_TEXT.share })[0] || null;
    const title = this.find(nodes, { resourceId: INSTAGRAM_ID.screenTitle })[0];
    const legacy = this.find(nodes, { resourceId: INSTAGRAM_ID.captionField }).length === 1;
    const preview = this.find(nodes, { resourceId: INSTAGRAM_ID.postPreview })[0] || null;
    const text = this.captionText(nodes);
    const problems: string[] = [];
    if (!isOneOf(title?.text, IG_TEXT.newPost)) problems.push('the "New post" screen title is not present');
    if (legacy && !preview) problems.push('the selected media preview is not present');
    if (!legacy && this.find(nodes, { resourceId: INSTAGRAM_ID.shareContent }).length !== 1) problems.push('the post details body is not present');
    if (!share) problems.push('the Share control is not present');
    if (this.isCaptionEditing(nodes)) problems.push('the caption editor is still open');
    if (legacy && text !== expected.caption) problems.push(`the caption does not match the approved caption (saw ${JSON.stringify(text)})`);
    return {
      ok: problems.length === 0,
      detail: problems.length
        ? problems.join('; ')
        : legacy ? 'final Share screen prepared with exactly one image and the approved caption'
          : 'final Share screen prepared with exactly one image; this Instagram build hides the caption from accessibility, so it is checked on the published post',
      shareSelector: share
        ? `${share.resourceId} (content-desc "${share.contentDesc}", class ${share.className || 'unknown'})`
        : null,
      captionText: text,
      captionReadable: legacy,
      selectedImageCount: 1,
    };
  }

  /**
   * Press Share exactly once. Callers own the at-most-once guarantee (persisted publish boundary);
   * this method additionally refuses unless publish approval is on, and never taps twice.
   */
  async pressShare(): Promise<void> {
    if (this.stagedReel) throw new InstagramReelReviewError(this.audioReviewPending);
    if (process.env.ANDROID_PUBLISH_APPROVED !== 'true') throw new InstagramPublishNotApprovedError();
    const nodes = await this.dismissInformationalSheet(await this.dump());
    if (!this.isCaptionScreen(nodes) || this.isCaptionEditing(nodes)) {
      throw new InstagramScreenExpectationError('Share refused: the device is not on the final "New post" screen');
    }
    const share = this.requireOne(nodes, { resourceId: INSTAGRAM_ID.shareButton, contentDesc: IG_TEXT.share }, 'Share button');
    let target = share.center;
    if (this.transport.screenRaw) {
      // 458 clips the footer button at the accessibility window edge; the painted pill tells where it
      // really is. Only accept a pill that overlaps the accessibility node.
      const screen = await this.transport.screenRaw();
      const pill = findPrimaryButton(screen, { x1: share.bounds.x1, y1: share.bounds.y1 - 40, x2: share.bounds.x2, y2: Math.min(screen.height, share.bounds.y1 + 220) });
      if (pill && pill.box[0] <= share.center.x && pill.box[2] >= share.center.x && pill.box[1] <= share.bounds.y2 + 4) target = { x: pill.x, y: pill.y };
      else if (share.bounds.y2 - share.bounds.y1 < 40) throw new InstagramScreenExpectationError('Share refused: the Share button is clipped and its painted position could not be confirmed');
    }
    await this.transport.tap(target.x, target.y);
    await delay(1500);
    // 458 may answer Share with "Bagikan ke status WhatsApp juga?" and wait there: the post is NOT sent
    // until the sheet is answered. Always decline ("Lain kali"); never the cross-post button.
    for (let attempt = 0; attempt < 3; attempt++) {
      let after: UiNode[];
      try { after = await this.dump(); } catch (error) {
        if (error instanceof UiDumpUnavailableError) { await delay(1500); continue; }
        throw error;
      }
      if (await this.declineCrossPostUpsell(after)) return;
      if (!this.isCaptionScreen(after)) return; // Instagram moved on: upload started
      await delay(1500);
    }
  }

  /**
   * Instagram's cross-post upsell ("Bagikan ke status WhatsApp juga?" / "Share to WhatsApp status too?")
   * is a bottom sheet with a primary "Ya, lanjutkan" and a secondary "Lain kali". Tap only the
   * secondary button, and only when its label is a known "not now" text. Returns true when declined.
   */
  private async declineCrossPostUpsell(nodes: UiNode[]): Promise<boolean> {
    const secondary = nodes.filter((n) => n.resourceId.endsWith('upsell_bottom_sheet_secondary_button'));
    if (secondary.length !== 1) return false;
    // The label is the button's own child: it follows the button in dump order (the screen behind the
    // sheet precedes it and can overlap the same rectangle).
    const box = secondary[0].bounds;
    const label = nodes.slice(nodes.indexOf(secondary[0]) + 1).find((n) => n.text
      && box.x1 <= n.bounds.x1 && n.bounds.x2 <= box.x2 && box.y1 <= n.bounds.y1 && n.bounds.y2 <= box.y2);
    if (!label || !NOT_NOW.test(label.text.trim())) {
      throw new InstagramScreenExpectationError(`a cross-post sheet is open but its decline button is not recognised (${JSON.stringify(label?.text ?? '')}); review the device`);
    }
    await this.tapNode(secondary[0], 'decline the cross-post sheet (Lain kali)');
    await delay(1500);
    return true;
  }

  // The feed, profile and detail always contain this camera host, even with no sheet open.
  private reelVerificationOverlay(nodes: UiNode[]) {
    return this.reelOverlay(nodes.filter(n => n.resourceId !== `${INSTAGRAM_PACKAGE}:id/bottom_sheet_camera_container`));
  }

  /**
   * Publication check: the profile post counter must rise by exactly one within the wait window.
   * When it does, the newest grid post is opened read-only to compare its caption.
   */
  async verifyPublished(publishBoundaryAt: Date, expected?: InstagramPublishExpectation): Promise<InstagramPublishVerification> {
    const before = expected?.postCountBefore ?? null;
    if (before === null) throw new InstagramUiNotInspectedError('verifyPublished without a post count read before Share');
    const reel = expected?.mediaKind ? expected.mediaKind === 'REEL' : Boolean(this.stagedReel);
    const window = expected?.windowMs ?? 150_000;
    const deadline = this.clock.now() + window;
    let last: number | null = null;
    while (this.clock.now() < deadline) {
      await this.clock.sleep(10_000);
      let nodes: UiNode[];
      try { nodes = await this.dump(); } catch (error) {
        if (error instanceof UiDumpUnavailableError) continue; // upload progress keeps the UI busy
        throw error;
      }
      if (reel) await this.requireSlotFocus();
      if (await this.declineCrossPostUpsell(nodes)) continue; // a late cross-post sheet holds the upload
      if (this.stagedReel && (this.reelDetails(nodes) || this.reelVerificationOverlay(nodes))) continue;
      if (this.isCaptionScreen(nodes) && !this.isCaptionEditing(nodes)) continue; // still sharing
      if (!this.isProfileScreen(nodes)) {
        const tab = this.find(nodes, { resourceId: INSTAGRAM_ID.profileTab });
        if (tab.length !== 1) continue;
        try { await this.openProfileTab(nodes); nodes = await this.dump(); } catch { continue; }
        if (!this.isProfileScreen(nodes)) continue;
        if (this.stagedReel && (this.reelDetails(nodes) || this.reelVerificationOverlay(nodes))) continue;
      }
      last = parsePostCount(this.find(nodes, { resourceId: INSTAGRAM_ID.postCountValue })[0]?.text);
      if (last === before + 1) {
        const owner = profileIdentity(nodes)?.username.toLowerCase();
        if (!expected?.username || owner !== expected.username.toLowerCase()) return { published: null, detail: 'Profile identity not confirmed after Share' };
        const captionCheck = await this.newestCaptionMatches(expected?.caption, expected?.username, reel, publishBoundaryAt).catch((e: Error) => `caption check failed: ${e.message}`);
        return { published: captionCheck === 'caption matches' ? true : null, detail: `post count ${before} → ${last}; ${captionCheck}` };
      }
      if (last !== null && last > before + 1) return { published: null, detail: `post count jumped ${before} → ${last}; another post may have been made` };
    }
    return { published: null, detail: `post count did not change within ${Math.round(window / 1000)} s (before ${before}, last read ${last ?? 'unreadable'})` };
  }

  /** Read the own profile's post counter (navigates to the own profile, read-only). */
  async readPostCount(): Promise<number | null> {
    let nodes = await this.dump();
    if (!this.isProfileScreen(nodes)) {
      await this.openProfileTab(nodes);
      nodes = await this.waitForScreen((n) => this.isProfileScreen(n), 'own profile did not open');
    }
    return parsePostCount(this.find(nodes, { resourceId: INSTAGRAM_ID.postCountValue })[0]?.text);
  }

  /**
   * Read-only feed session: vertical swipes with uneven pauses, nothing else. It never taps content,
   * so it cannot like, follow, open a profile or reply — the only tap is the Home tab itself. Swipes
   * travel at least a third of the screen, so none of them can register as a tap or double-tap.
   */
  async browseFeed(options: { durationMs: number; random?: () => number }): Promise<{ swipes: number; ms: number }> {
    const rnd = options.random ?? Math.random;
    if (!this.transport.swipe) throw new InstagramScreenExpectationError('feed browsing needs a swipe-capable transport');
    let nodes = await this.dump();
    if (!this.isFeedScreen(nodes)) {
      nodes = await this.tapAndArrive(nodes, { resourceId: INSTAGRAM_ID.feedTab }, 'open the home feed', (n) => this.isFeedScreen(n),
        (n) => this.isHomeScreen(n) && !this.isFeedScreen(n), 'the home feed did not open');
    }
    const { width: w, height: h } = this.screenSize(nodes);
    const started = this.clock.now();
    let swipes = 0;
    while (this.clock.now() - started < options.durationMs) {
      const x = Math.round(w * (0.4 + 0.25 * rnd()));
      if (swipes > 0 && rnd() < 0.12) {
        await this.transport.swipe(x, Math.round(h * 0.32), x, Math.round(h * (0.68 + 0.08 * rnd())), Math.round(300 + 250 * rnd()));
      } else {
        await this.transport.swipe(x, Math.round(h * (0.68 + 0.1 * rnd())), x, Math.round(h * (0.22 + 0.1 * rnd())), Math.round(280 + 420 * rnd()));
      }
      swipes++;
      const r = rnd();
      await this.clock.sleep(r < 0.65 ? 1200 + 3300 * rnd() : r < 0.93 ? 4500 + 4500 * rnd() : 9000 + 7000 * rnd());
      if (swipes % 5 === 0 && await this.transport.focusedPackage() !== INSTAGRAM_PACKAGE) {
        throw new InstagramScreenExpectationError('Instagram left the foreground while browsing the feed');
      }
    }
    // Leave the tab bar reachable for the next step (a swipe can land inside a full-screen viewer).
    for (let i = 0; i < 2; i++) {
      if (this.find(await this.dump(), { resourceId: INSTAGRAM_ID.profileTab }).length === 1) break;
      await this.transport.pressBack();
      await this.clock.sleep(1200);
    }
    return { swipes, ms: this.clock.now() - started };
  }

  /** Leave any creation screen without posting, choosing "start over" on the discard dialog. */
  async discardDraft(): Promise<boolean> {
    for (let i = 0; i < 8; i++) {
      const nodes = await this.dump();
      if (this.find(nodes, { resourceId: INSTAGRAM_ID.profileTab }).length === 1 && !this.isCaptionScreen(nodes)
        && !this.isGalleryScreen(nodes) && !this.isEditorScreen(nodes)) return true;
      const discard = this.find(nodes, { resourceId: INSTAGRAM_ID.alertPrimary, text: IG_TEXT.discardDraft })[0];
      const done = this.find(nodes, { resourceId: INSTAGRAM_ID.captionDone })[0];
      const backNav = this.isCaptionScreen(nodes) ? nodes.find((n) => n.clickable && isOneOf(n.contentDesc, IG_TEXT.back)) : undefined;
      const editorBack = this.find(nodes, { resourceId: INSTAGRAM_ID.editorBack })[0];
      const cancel = this.find(nodes, { resourceId: INSTAGRAM_ID.pickerCancel })[0];
      if (discard) await this.tapNode(discard, 'discard the draft');
      else if (done) await this.tapNode(this.clickableWithin(nodes, done) ?? done, 'close the caption editor');
      else if (backNav) await this.tapNode(backNav, 'leave the caption screen');
      else if (editorBack) await this.tapNode(editorBack, 'leave the editor');
      else if (cancel) await this.tapNode(cancel, 'close the picker');
      else { await this.transport.pressBack(); await delay(1200); }
    }
    return false;
  }

  // ── internals ──

  private tiles(nodes: UiNode[]): UiNode[] {
    return this.find(nodes, { resourceId: INSTAGRAM_ID.galleryTile });
  }

  private captionText(nodes: UiNode[]): string | null {
    const field = this.find(nodes, { resourceId: INSTAGRAM_ID.captionField })[0];
    if (!field) return null;
    const text = field.text || '';
    if (!text || isOneOf(text, IG_TEXT.captionPlaceholder)) return '';
    return text;
  }

  /** The bottom tab bar is showing (feed, profile, …). */
  private isHomeScreen(nodes: UiNode[]): boolean {
    return this.find(nodes, { resourceId: INSTAGRAM_ID.feedTab, contentDesc: IG_TEXT.home }).length === 1;
  }

  /** The home feed itself, not just the tab bar. */
  private isFeedScreen(nodes: UiNode[]): boolean {
    return this.isHomeScreen(nodes) && (this.find(nodes, { resourceId: INSTAGRAM_ID.mainFeedActionBar }).length > 0
      || this.find(nodes, { resourceId: INSTAGRAM_ID.reelsTray }).length > 0
      || this.find(nodes, { resourceId: INSTAGRAM_ID.feedPostHeader }).length > 0);
  }

  private isCaptionEditing(nodes: UiNode[]): boolean {
    return this.find(nodes, { resourceId: INSTAGRAM_ID.captionDone }).length === 1 || this.inlineCaptionOk(nodes) !== null;
  }

  /**
   * 458 inline-caption variant (seen in the Dual app slot): no "Selesai" button; while the caption
   * has focus the action bar shows "Oke" (next_button_textview) and Share stays in the footer.
   * Returns that "Oke" only on the caption screen, so the picker's "Selanjutnya" never matches.
   */
  private inlineCaptionOk(nodes: UiNode[]): UiNode | null {
    if (!this.isCaptionScreen(nodes)) return null;
    // 447 keeps an "OK" in the action bar on the finished screen too, but exposes its caption field;
    // only the 458 inline variant hides the field, and only there does "Oke" mean "still editing".
    if (this.find(nodes, { resourceId: INSTAGRAM_ID.captionField }).length) return null;
    const ok = nodes.filter((n) => n.resourceId === 'com.instagram.android:id/next_button_textview' && /^(Oke|OK)$/i.test(n.text.trim()));
    return ok.length === 1 ? ok[0] : null;
  }

  private screenSize(nodes: UiNode[]): { width: number; height: number } {
    const width = Math.max(720, ...nodes.map((n) => n.bounds.x2));
    const height = Math.max(1280, ...nodes.map((n) => n.bounds.y2));
    return { width, height };
  }

  /** A clickable descendant sharing the node's bounds (458 wraps buttons in non-clickable frames). */
  private clickableWithin(nodes: UiNode[], node: UiNode): UiNode | undefined {
    return nodes.find((n) => n.clickable && n.bounds.x1 >= node.bounds.x1 && n.bounds.x2 <= node.bounds.x2
      && n.bounds.y1 >= node.bounds.y1 && n.bounds.y2 <= node.bounds.y2);
  }

  /** Tap a primary button found by colour; the caller's next waitForScreen is the confirmation. */
  private async tapPrimaryButton(region: (width: number, height: number) => { x1: number; y1: number; x2: number; y2: number }, label: string): Promise<void> {
    if (!this.transport.screenRaw) throw new InstagramScreenExpectationError(`${label}: the control is not exposed to accessibility and no screen capture is available`);
    const screen = await this.transport.screenRaw();
    const hit = findPrimaryButton(screen, region(screen.width, screen.height));
    if (!hit) throw new InstagramScreenExpectationError(`${label}: the button was not found on screen`);
    await this.transport.tap(hit.x, hit.y);
    await delay(1500);
  }

  /**
   * 458 hides the caption EditText from accessibility. Its placeholder is the first short text band
   * in the left margin below the action bar; the tap only counts if Instagram opens the caption
   * editor (its "Selesai" control appears).
   */
  private async focusHiddenCaptionField(): Promise<void> {
    if (!this.transport.screenRaw) throw new InstagramScreenExpectationError('the caption field is hidden from accessibility and no screen capture is available');
    const screen = await this.transport.screenRaw();
    const band = findFirstTextBand(screen, { x1: Math.round(screen.width * 0.04), x2: Math.round(screen.width * 0.2), y1: Math.round(screen.height * 0.12), y2: Math.round(screen.height * 0.7) });
    if (!band) throw new InstagramScreenExpectationError('the caption field placeholder was not found on screen');
    await this.transport.tap(Math.round(screen.width * 0.3), band.y);
    await delay(1500);
    await this.waitForScreen((n) => this.isCaptionEditing(n), 'the caption editor did not open', 4);
  }

  /** Compare the newest grid post's caption with the approved one (read-only; Back afterwards). */
  private async newestCaptionMatches(caption?: string, username?: string, reel = Boolean(this.stagedReel), since = new Date()): Promise<string> {
    if (!caption || !username) return 'caption not checked';
    const nodes = await this.dump();
    const tiles = this.find(nodes, { resourceId: INSTAGRAM_ID.gridTile }).filter((n) => n.bounds.y2 > n.bounds.y1)
      .sort((a, b) => a.bounds.y1 - b.bounds.y1 || a.bounds.x1 - b.bounds.x1);
    if (!tiles.length) return 'caption not checked (no grid tile visible)';
    if (reel) return this.newestReelMatches(nodes, tiles[0], caption, username, since);
    await this.tapNode(tiles[0], 'open the newest post');
    const detail = await this.dump();
    await this.transport.pressBack();
    const squash = (v: string) => v.replace(/\s+/g, ' ').trim().toLowerCase();
    const prefix = `${username.toLowerCase()} `;
    const shown = detail.map((n) => n.text).find((v) => squash(v).startsWith(prefix));
    if (!shown) return 'caption not found on the newest post';
    const want = squash(caption).slice(0, 60);
    return squash(shown).slice(prefix.length).startsWith(want.slice(0, Math.min(want.length, 40)))
      ? 'caption matches' : 'CAPTION DIFFERS on the newest post (pinned post or edited caption?)';
  }

  /**
   * Reel post check, recorded on IG 458 (Redmi, Dual app) after a live Reel:
   *  - the grid tile and media name the owner by display name when the profile has one;
   *  - the top post header of the opened detail reads "<username> memposting video pada N menit yang lalu";
   *  - the caption sits below the 9:16 video and stays truncated behind "selengkapnya".
   * Only the newest tile, one swipe inside the detail and the exact "selengkapnya" control are touched.
   * The header age must allow a post made after the Share boundary (2 min clock slack). "N menit" was
   * observed on 458; "N jam" (needed by later re-checks) follows the same Indonesian pattern.
   * Anything not bound to this recent post by the same owner stays unconfirmed (AMBIGUOUS upstream).
   */
  private async newestReelMatches(profile: UiNode[], tile: UiNode, caption: string, username: string, since: Date): Promise<string> {
    const user = username.toLowerCase();
    const squash = (v: string) => v.replace(/\s+/g, ' ').trim().toLowerCase();
    const identity = profileIdentity(profile);
    const owners = [user, ...(identity?.displayName ? [identity.displayName.toLowerCase()] : [])];
    await this.requireSlotFocus();
    if (!this.isProfileScreen(profile) || this.reelVerificationOverlay(profile) || this.reelDetails(profile)
        || identity?.username.toLowerCase() !== user
        || !owners.some(o => tile.contentDesc.toLowerCase() === `reel dari ${o} di baris 1, kolom 1`)) {
      return 'newest tile is not a confirmed Reel on the expected profile';
    }
    await this.tapNode(tile, 'open the newest post');
    try {
      const recent = /^\d{1,2} (detik|menit|jam) yang lalu$|^baru saja$/i;
      const unit: Record<string, number> = { detik: 1000, menit: 60_000, jam: 3_600_000 };
      const after = (label: string) => {
        const age = /^(\d{1,2}) (detik|menit|jam) yang lalu$/i.exec(label);
        if (!age) return /^baru saja$/i.test(label);
        return Date.now() - Number(age[1]) * unit[age[2].toLowerCase()] >= since.getTime() - 2 * 60_000;
      };
      const top = await this.dump();
      await this.requireSlotFocus();
      const header = this.find(top, { resourceId: INSTAGRAM_ID.postHeader }).sort((a, b) => a.bounds.y1 - b.bounds.y1)[0];
      const posted = /^(\S+) memposting video pada (.+)$/i.exec(header?.contentDesc.trim() ?? '');
      if (this.reelVerificationOverlay(top) || !posted || posted[1].toLowerCase() !== user || !after(posted[2].trim())) {
        return 'Reel detail is not a video by the expected owner posted after Share';
      }
      if (!this.transport.swipe) return 'caption not checked (no swipe on this transport)';
      // Is the caption node bound to the recent post (its own timestamp directly below)?
      const own = (nodes: UiNode[]) => nodes.filter(n => squash(n.text).startsWith(`${user} `)).find(n => nodes.some(t =>
        recent.test(t.text.trim()) && t.bounds.y1 >= n.bounds.y2 - 4 && t.bounds.y1 - n.bounds.y2 < 120));
      const { width: w, height: h } = this.screenSize(top);
      await this.transport.swipe(Math.round(w / 2), Math.round(h * 0.71), Math.round(w / 2), Math.round(h * 0.42), 450);
      await this.clock.sleep(1500);
      let nodes = await this.dump();
      let shown = own(nodes);
      const expand = shown && this.find(nodes, { contentDesc: 'selengkapnya' }).filter(n => n.clickable && n.enabled
        && n.bounds.y1 >= shown!.bounds.y1 && n.bounds.y2 <= shown!.bounds.y2 + 4 && n.bounds.x1 >= shown!.bounds.x1);
      if (expand?.length === 1) {
        await this.requireSlotFocus();
        await this.tapNode(expand[0], 'expand the caption');
        nodes = await this.dump();
        shown = own(nodes);
      }
      await this.requireSlotFocus();
      if (!shown) return 'caption not found on the newest Reel';
      return squash(shown.text) === `${user} ${squash(caption)}` ? 'caption matches' : 'Reel caption incomplete or different';
    } finally {
      await this.transport.pressBack();
      await this.clock.sleep(1200);
    }
  }

  private isProfileScreen(nodes: UiNode[]): boolean {
    return this.find(nodes, { resourceId: INSTAGRAM_ID.profileActionBar }).length === 1 && profileIdentity(nodes) !== null;
  }

  private isGalleryScreen(nodes: UiNode[]): boolean {
    return this.find(nodes, { resourceId: INSTAGRAM_ID.newPostTitle, text: IG_TEXT.newPost }).length === 1
      && this.find(nodes, { resourceId: INSTAGRAM_ID.galleryNext, text: IG_TEXT.next }).length === 1
      && this.tiles(nodes).length > 0;
  }

  private isEditorScreen(nodes: UiNode[]): boolean {
    const legacy = this.find(nodes, { resourceId: INSTAGRAM_ID.editorNext }).length === 1
      && this.find(nodes, { resourceId: INSTAGRAM_ID.editorThumb, contentDesc: 'Selected photo' }).length === 1;
    const quick = this.find(nodes, { resourceId: INSTAGRAM_ID.quickEdit }).length === 1
      && this.find(nodes, { resourceId: INSTAGRAM_ID.editorBack, contentDesc: IG_TEXT.back }).length === 1;
    return legacy || quick;
  }

  private isCaptionScreen(nodes: UiNode[]): boolean {
    const body = this.find(nodes, { resourceId: INSTAGRAM_ID.captionField }).length === 1
      || this.find(nodes, { resourceId: INSTAGRAM_ID.shareContent }).length === 1;
    return body
      && this.find(nodes, { resourceId: INSTAGRAM_ID.shareButton, contentDesc: IG_TEXT.share }).length === 1
      && this.find(nodes, { resourceId: INSTAGRAM_ID.screenTitle, text: IG_TEXT.newPost }).length === 1;
  }

  /** Any surface this adapter knows how to operate: an authenticated screen, mid-flow or not. */
  private hasKnownSurface(nodes: UiNode[]): boolean {
    return this.isHomeScreen(nodes) || this.isProfileScreen(nodes) || this.isGalleryScreen(nodes)
      || this.isEditorScreen(nodes) || this.isCaptionScreen(nodes);
  }

  /**
   * Instagram shows a one-time informational sheet ("Sharing posts": reuse/remix/download for
   * public accounts) over the caption screen. Only that sheet's acknowledge label is tapped — never
   * "Manage settings" — and only while the sheet copy is actually on screen.
   */
  private async dismissInformationalSheet(nodes: UiNode[]): Promise<UiNode[]> {
    const isSheet = (list: UiNode[]) => list.some((n) => isOneOf(n.text, IG_TEXT.sharingPostsSheet)
      || isOneOf(n.contentDesc, IG_TEXT.sharingPostsSheet));
    if (!isSheet(nodes)) return nodes;
    const ack = this.find(nodes, { resourceId: INSTAGRAM_ID.sheetText, text: IG_TEXT.sheetOk })[0];
    if (!ack) {
      throw new InstagramScreenExpectationError('the "Sharing posts" sheet is blocking the screen and its acknowledge control was not found; review the device screen');
    }
    await this.tapNode(ack, 'acknowledge the informational "Sharing posts" sheet');
    return this.waitForScreen((n) => !isSheet(n), 'the "Sharing posts" sheet did not close');
  }

  private find(nodes: UiNode[], query: NodeQuery): UiNode[] {
    const matches = (value: string, want: QueryValue | undefined) => want === undefined
      || (typeof want === 'string' ? value === want : want.includes(value));
    return nodes.filter((n) => (!query.resourceId || n.resourceId === query.resourceId)
      && matches(n.contentDesc, query.contentDesc) && matches(n.text, query.text));
  }

  private requireOne(nodes: UiNode[], query: NodeQuery, label: string): UiNode {
    const hits = this.find(nodes, query);
    if (hits.length !== 1) {
      throw new InstagramScreenExpectationError(`expected exactly one ${label} on screen, found ${hits.length}`);
    }
    return hits[0];
  }

  private async tapNode(node: UiNode, label: string): Promise<void> {
    const { x1, y1, x2, y2 } = node.bounds;
    if (x2 <= x1 || y2 <= y1) {
      throw new InstagramScreenExpectationError(`refusing to tap ${label}: it has empty bounds on screen`);
    }
    await this.transport.tap(node.center.x, node.center.y);
    await this.clock.sleep(1500);
  }

  private async dump(): Promise<UiNode[]> {
    for (let attempt = 0; attempt < 2; attempt++) {
      const nodes = await this.readWithRatingGuard();
      if (metaReadySheet(nodes)) {
        // Informational; never "Tinjau akun". One Back, then it must be gone.
        if (attempt || await this.transport.focusedPackage() !== INSTAGRAM_PACKAGE) break;
        await this.transport.pressBack();
        await this.clock.sleep(1200);
        continue;
      }
      const promo = nodes.some(n => /:id\/igds_(promo_dialog_headline|headline_secondary_action_text_button)$/.test(n.resourceId));
      const decline = promo ? setupDecline(nodes) : null;
      // The legitimate Create menu also dims the underlying profile (whose XML remains visible).
      const createMenu = nodes.some(n => n.resourceId === `${INSTAGRAM_PACKAGE}:id/title_text_view` && /^(Buat|Create)$/.test(n.text))
        && this.find(nodes, { contentDesc: IG_TEXT.createNewPost }).length === 1;
      const profile = !createMenu && this.isProfileScreen(nodes) && !nodes.some(n => n.resourceId.endsWith('recycler_view_container_id'));
      const raw = !promo && profile && this.transport.screenRaw ? await this.transport.screenRaw() : null;
      const visual = raw ? profileOverlay(raw) : 'clear';
      if (!promo && visual === 'clear') return nodes;
      // A profile header left as the flat grey loading skeleton (Dual app after several account
      // switches): the accessibility tree is real, the pixels are not. Cold-restart, then read again.
      if (!promo && raw && !attempt && visual === 'unknown' && profileSkeleton(raw) && await this.restartStuckSkeleton()) continue;
      if (attempt || createMenu || this.isEditorScreen(nodes) || this.isCaptionScreen(nodes) || this.isGalleryScreen(nodes) || (!decline && visual !== 'setup')
          || await this.transport.focusedPackage() !== INSTAGRAM_PACKAGE) break;
      if (decline) await this.tapNode(decline, 'decline optional account setup');
      else {
        if (!this.transport.screenRaw || profileOverlay(await this.transport.screenRaw()) !== 'setup') break;
        // Center of Lain kali in the verified 1080x2400 crop above, never scaled to another screen.
        await this.transport.tap(540, 2099);
      }
      await this.clock.sleep(1200);
    }
    throw new InstagramScreenExpectationError('Unconfirmed Instagram overlay; review the phone');
  }

  private skeletonRestarts = 0;

  /**
   * The profile header stayed a flat grey loading skeleton (seen on the Dual app after several
   * account switches). A warm relaunch resumes the same screen; a cold restart cleared it (HP-1,
   * 18 Dec). Never taps anything; at most twice per adapter instance (one per job).
   */
  private async restartStuckSkeleton(): Promise<boolean> {
    const tr = this.transport;
    if (!tr.restartInstagram || this.skeletonRestarts >= 2 || await tr.focusedPackage() !== INSTAGRAM_PACKAGE) return false;
    this.skeletonRestarts++;
    console.info('[RockBase] profile header is a stuck loading skeleton; cold-restarting Instagram');
    await tr.restartInstagram();
    for (let i = 0; i < 8; i++) {
      if (await tr.focusedPackage() === INSTAGRAM_PACKAGE) { await this.clock.sleep(1500); return true; }
      await this.clock.sleep(800);
    }
    return false;
  }

  /**
   * Tap a navigation control and wait for the screen it leads to. Some phones (Redmi 12 / Android 15)
   * drop touches at random (measured: the same injected tap on Instagram's tab bar worked about half
   * the time); a dropped touch leaves the screen exactly where it was. Only then — still on `source`,
   * and the same control still in the same place — is it tapped again, at most 3 taps in total.
   * Use this only for controls that are harmless to press twice (tabs, Create, the profile title);
   * never for account rows, tiles, Next or Share.
   */
  private async tapAndArrive(
    nodes: UiNode[], query: NodeQuery,
    label: string, arrived: (nodes: UiNode[]) => boolean | Promise<boolean>, source: (nodes: UiNode[]) => boolean, failure: string,
  ): Promise<UiNode[]> {
    const node = this.requireOne(nodes, query, label);
    const b = node.bounds;
    let target = node;
    for (let tap = 1; ; tap++) {
      await this.tapNode(target, tap === 1 ? label : `${label} (retry ${tap - 1})`);
      try { return await this.waitForScreen(arrived, failure, tap === 3 ? 10 : 3); } catch (error) {
        if (!(error instanceof InstagramScreenExpectationError) || tap === 3) throw error;
      }
      const now = await this.dump();
      if (await arrived(now)) return now;
      const same = this.find(now, query);
      if (!source(now) || same.length !== 1 || same[0].bounds.x1 !== b.x1 || same[0].bounds.y1 !== b.y1 || same[0].bounds.x2 !== b.x2 || same[0].bounds.y2 !== b.y2) {
        throw new InstagramScreenExpectationError(failure);
      }
      await this.requireSlotFocus();
      target = same[0];
    }
  }

  private async waitForScreen(
    predicate: (nodes: UiNode[]) => boolean | Promise<boolean>,
    failure: string,
    attempts = 10,
  ): Promise<UiNode[]> {
    let busy = 0;
    for (let attempt = 0; attempt < attempts; attempt++) {
      let nodes: UiNode[] | null = null;
      try { nodes = await this.dump(); } catch (error) {
        if (!(error instanceof UiDumpUnavailableError)) throw error;
        busy++;
      }
      if (nodes && await predicate(nodes)) return nodes;
      await delay(1500);
    }
    throw new InstagramScreenExpectationError(busy ? `${failure} (screen unreadable ${busy}× — UI never idle)` : failure);
  }
}