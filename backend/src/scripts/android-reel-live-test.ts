/**
 * Reel flow against screens recorded on the Redmi Note 9 Pro (IG 458 Indonesian, Dual App) on
 * 16 Dec 2026, account names removed. No device, no publication: every tap is recorded and checked.
 *
 * - caption field located structurally (cover layout with real pixels, Compose label layout from
 *   the operator PC), typed only after the input method serves Instagram's caption view;
 * - "Tentang Reels": Bagikan only under allow_meta_ai (then the audio sheet with the same approval);
 * - an unshared Reel is discarded through either "Simpan draf?" rendering and the phone returns to
 *   the profile; an unknown screen stops; nothing is touched after the approved Share;
 * - a composer left by an earlier run is saved as a draft (never discarded) at session start.
 */
import assert from 'node:assert/strict';
import { promises as fsp } from 'node:fs';
import path from 'node:path';
import { inflateSync } from 'node:zlib';
import {
  AdapterClock, AdbInstagramUiAdapter, InstagramUiTransport, parseInputTarget, parseUiXml, RawScreen, UiNode,
} from '../services/instagram/AdbInstagramUiAdapter';
import { InstagramAboutReelError, InstagramReelReviewError } from '../services/instagram/InstagramUiAdapter';

const F = path.join(__dirname, 'fixtures', 'instagram-458');
const xml = async (name: string) => parseUiXml(await fsp.readFile(path.join(F, name), 'utf8'));
const json = async (name: string): Promise<UiNode[]> => JSON.parse(await fsp.readFile(path.join(F, name), 'utf8'));
const W = 1080, H = 2400;
const white = () => Buffer.alloc(W * H * 4, 255);
const clock = (): AdapterClock => { let t = 0; return { now: () => t, sleep: async (ms: number) => { t += ms; } }; };

type Screen = UiNode[] | ((t: Phone) => UiNode[]);
class Phone implements InstagramUiTransport {
  taps: { x: number; y: number }[] = [];
  texts: string[] = [];
  backs = 0;
  input = { shown: true, view: 'caption_input_text_view' as string | null };
  focus: string | null = 'com.instagram.android';
  constructor(public screen: () => UiNode[], public raw: RawScreen = { width: W, height: H, rgba: white() }) {}
  async launchInstagram() {}
  async focusedPackage() { return this.focus; }
  async dumpHierarchy() { return this.screen(); }
  async tap(x: number, y: number) { this.taps.push({ x, y }); }
  async sendText(v: string) { this.texts.push(v); }
  async pressEnter() { this.texts.push('\n'); }
  async pressBack() { this.backs++; }
  async fileTimestampMinutes() { return null; }
  async screenshot() { return Buffer.alloc(0); }
  async screenRaw() { return this.raw; }
  async inputTarget() { return this.input; }
}
const adapterFor = (phone: Phone) => new AdbInstagramUiAdapter('423e3dda', phone, 999, clock()) as any;
const center = (n: UiNode) => ({ x: n.center.x, y: n.center.y });
const by = (nodes: UiNode[], id: string) => nodes.find(n => n.resourceId === `com.instagram.android:id/${id}`)!;

async function main() {
  const [cover, editing, scrolled, about, editor, alert, gallery, galleryDraft, stale, compose, profile, audioSheet] = await Promise.all([
    json('reel-live-details-cover.json'), xml('reel-live-editing.xml'), xml('reel-live-details-scrolled.xml'), xml('reel-live-about.xml'),
    xml('reel-live-editor.xml'), xml('reel-live-draft-alert.xml'), xml('reel-live-gallery.xml'), xml('reel-live-gallery-draft.xml'),
    json('reel-live-stale-alert.json'), json('reel-compose-details.json'), xml('own-profile-u0.xml'), xml('reel-final.xml')]);
  // Real pixels of the cover layout between the preview and the first option row (y 1019..1400).
  const coverPixels = white();
  inflateSync(Buffer.from((await fsp.readFile(path.join(F, 'reel-live-caption-strip.b64'), 'utf8')).trim(), 'base64'))
    .copy(coverPixels, 1019 * W * 4);
  const composePixels = white();
  const strip = inflateSync(Buffer.from((await fsp.readFile(path.join(F, 'reel-placeholder.b64'), 'utf8')).trim(), 'base64'));
  for (let y = 0; y < 90; y++) strip.copy(composePixels, ((1100 + y) * W + 32) * 4, y * 888 * 4, (y + 1) * 888 * 4);
  const paint = (base: Buffer, y1: number, y2: number, rgb: number) => {
    const px = Buffer.from(base);
    for (let y = y1; y < y2; y++) for (let x = 44; x < 700; x++) { const i = (y * W + x) * 4; if (px[i] < 235) px[i] = px[i + 1] = px[i + 2] = rgb; }
    return px;
  };

  // ── 1. Caption field: structure + grey placeholder; no fixed hash, no fixed coordinates ──
  const target = (nodes: UiNode[], rgba: Buffer) => adapterFor(new Phone(() => nodes)).reelCaptionTarget(nodes, { width: W, height: H, rgba });
  const real = target(cover, coverPixels);
  assert.ok(real && real.x === 324 && Math.abs(real.y - 1134) <= 2, JSON.stringify(real));
  assert.deepEqual(target(compose, composePixels), { x: 324, y: 1135 }, 'Compose label layout recorded on the operator PC');
  assert.equal(target(cover, white()), undefined, 'no placeholder painted');
  assert.equal(target(cover, paint(coverPixels, 1100, 1160, 20)), undefined, 'field already holds black text');
  assert.equal(target(cover.filter(n => !['Tandai orang', 'Tambahkan lokasi', 'Tambahkan Label AI'].includes(n.text)), coverPixels), undefined, 'no option row below');
  const intruder = { ...cover.find(n => n.text === 'Tandai orang')!, text: 'Tulis keterangan', bounds: { x1: 44, y1: 1110, x2: 700, y2: 1160 }, center: { x: 372, y: 1135 } };
  assert.equal(target([...cover, intruder], coverPixels), undefined, 'an accessible node inside the field area');
  const cover2 = cover.find(n => n.text === 'Edit sampul')!;
  assert.equal(target([...cover, { ...cover2, bounds: { ...cover2.bounds, x1: 0, x2: 200 } }], coverPixels), undefined, 'two media blocks');
  // Accessible field (HP-7D73 IG 458, dark theme, 18 Dec): one caption_input_text_view still holding its placeholder.
  const field = (text: string, extra: Partial<UiNode> = {}) => ({ ...intruder, resourceId: 'com.instagram.android:id/caption_input_text_view',
    className: 'android.widget.AutoCompleteTextView', text, contentDesc: 'Tulis keterangan', clickable: true, enabled: true,
    bounds: { x1: 44, y1: 1112, x2: 1036, y2: 1244 }, center: { x: 540, y: 1178 }, ...extra }) as UiNode;
  const dark = Buffer.alloc(W * H * 4, 0);
  assert.deepEqual(target([...cover, field('Tulis keterangan dan tambahkan tagar...')], dark), { x: 324, y: 1178 }, 'accessible placeholder field');
  assert.equal(target([...cover, field('Black Coin.')], dark), undefined, 'accessible field already holds text');
  assert.equal(target([...cover, field('Tulis keterangan dan tambahkan tagar...'), field('Tulis keterangan dan tambahkan tagar...', { center: { x: 540, y: 1200 } })], dark), undefined, 'two caption fields');
  // Dark theme (Compose layout): the inverted frame keeps the placeholder rule; white typed text stays refused.
  const invert = (b: Buffer) => { const o = Buffer.from(b); for (let i = 0; i < o.length; i += 4) { o[i] = 255 - o[i]; o[i + 1] = 255 - o[i + 1]; o[i + 2] = 255 - o[i + 2]; } return o; };
  assert.deepEqual(target(compose, invert(composePixels)), { x: 324, y: 1135 }, 'dark-theme placeholder found');
  assert.equal(target(cover, invert(paint(coverPixels, 1100, 1160, 20))), undefined, 'dark theme: white typed text refused');
  console.log('PASS caption field: recorded cover layout and Compose layout found; blank, filled, intruding or ambiguous layouts refused; accessible field and dark theme handled');

  // ── 2. Typing only after the input method serves Instagram's caption view ──
  for (const ime of ['caption', 'other', 'hidden'] as const) {
    let opened = false;
    const phone = new Phone(() => (opened ? editing : cover), { width: W, height: H, rgba: coverPixels });
    phone.tap = async (x, y) => { phone.taps.push({ x, y }); opened = !(opened && near(x, y, by(editing, 'action_bar_button_text'))); };
    phone.input = ime === 'caption' ? { shown: true, view: 'caption_input_text_view' } : ime === 'other' ? { shown: true, view: 'search_edit_text' } : { shown: false, view: 'caption_input_text_view' };
    const a = adapterFor(phone);
    a.stagedReel = 'video';
    const typing = a.enterReelCaption(['Marmer Statuario', '#marmer']);
    if (ime === 'caption') {
      await typing;
      assert.deepEqual(phone.texts, ['Marmer Statuario', '\n', '#marmer']);
      const ok = center(by(editing, 'action_bar_button_text'));
      assert.deepEqual(phone.taps.map(t => [t.x, t.y]), [[324, real!.y], [ok.x, ok.y]], 'field, then Oke from the action bar');
    } else {
      await assert.rejects(typing, /did not take the keyboard/);
      assert.deepEqual(phone.texts, [], `${ime}: nothing typed`);
    }
  }
  console.log('PASS caption typing: only after the keyboard serves caption_input_text_view; Oke resolved from the action bar');
  assert.deepEqual(parseInputTarget('  mInputShown=true\n  mServedView=com.instagram.ui.widget.textview.IgAutoCompleteTextView{19ac8e9 VFED.VCL. .F...... 44,45-1036,177 #7f0b0966 app:id/caption_input_text_view aid=1073741825}'),
    { shown: true, view: 'caption_input_text_view' });

  // ── 3. "Tentang Reels": Bagikan only under allow_meta_ai ──
  const saved = { approved: process.env.ANDROID_PUBLISH_APPROVED, mode: process.env.ANDROID_REEL_PUBLISH_MODE };
  const share = by(about, 'clips_nux_sheet_share_button');
  const audioAfter = [...scrolled, ...audioSheet.filter(n => n.resourceId.includes('clips_original_audio_nux_sheet'))];
  try {
    process.env.ANDROID_PUBLISH_APPROVED = 'true';
    for (const mode of ['allow_meta_ai', 'disable_meta_ai', 'direct_only'] as const) {
      process.env.ANDROID_REEL_PUBLISH_MODE = mode;
      let step = 0;
      const phone = new Phone(() => (step === 0 ? scrolled : step === 1 ? about : audioAfter));
      phone.tap = async (x, y) => { phone.taps.push({ x, y }); step++; };
      const a = adapterFor(phone);
      a.stagedReel = 'video';
      if (mode !== 'allow_meta_ai') {
        await assert.rejects(a.reachPublishBoundary(mode), (e: unknown) => e instanceof InstagramAboutReelError);
        assert.equal(phone.taps.length, 1, `${mode}: only Selanjutnya`);
        continue;
      }
      assert.equal(await a.reachPublishBoundary(mode), 'about');
      assert.equal(phone.taps.length, 1, 'Selanjutnya only; Share waits for the worker boundary');
      await a.pressReelShare(mode);
      const yes = audioAfter.find(n => n.resourceId.endsWith('clips_original_audio_nux_sheet_share_button'))!;
      assert.deepEqual(phone.taps.slice(1), [center(share), center(yes)], 'About Bagikan, then the audio sheet Bagikan');
      assert.equal(await a.abandonUnsharedReel('arnoldkawat'), false, 'never discards after the approved Share');
    }
  } finally {
    process.env.ANDROID_PUBLISH_APPROVED = saved.approved;
    if (saved.mode === undefined) delete process.env.ANDROID_REEL_PUBLISH_MODE; else process.env.ANDROID_REEL_PUBLISH_MODE = saved.mode;
  }
  console.log('PASS Tentang Reels: Bagikan only with allow_meta_ai (+ audio sheet), other modes stop at Selanjutnya');

  // ── 3b. "Reel baru" whose preview is not exposed to accessibility (live 18 Dec, HP-1) ──
  const noPreview = await xml('reel-details-no-preview.xml');
  try {
    process.env.ANDROID_PUBLISH_APPROVED = 'true';
    process.env.ANDROID_REEL_PUBLISH_MODE = 'allow_meta_ai';
    const phone = new Phone(() => noPreview);
    const built = adapterFor(phone);
    built.stagedReel = 'video';
    built.reelComposed = true;
    assert.equal(await built.reachPublishBoundary('allow_meta_ai'), 'direct', 'composer built by this session: direct Share target');
    assert.equal(phone.taps.length, 0, 'nothing tapped while finding the target');
    const foreign = adapterFor(new Phone(() => noPreview));
    foreign.stagedReel = 'video';
    await assert.rejects(foreign.reachPublishBoundary('allow_meta_ai'), (e: unknown) => e instanceof InstagramReelReviewError, 'not built here: stop');
    const preview = (y: number) => ({ ...noPreview.find(n => n.resourceId.endsWith('/content_view'))!, contentDesc: 'Pratinjau', clickable: false,
      bounds: { x1: 337, y1: y, x2: 744, y2: y + 300 }, center: { x: 540, y: y + 150 } });
    const twice = adapterFor(new Phone(() => [...noPreview, preview(300), preview(700)]));
    twice.stagedReel = 'video';
    twice.reelComposed = true;
    await assert.rejects(twice.reachPublishBoundary('allow_meta_ai'), (e: unknown) => e instanceof InstagramReelReviewError, 'two previews: stop');
  } finally {
    process.env.ANDROID_PUBLISH_APPROVED = saved.approved;
    if (saved.mode === undefined) delete process.env.ANDROID_REEL_PUBLISH_MODE; else process.env.ANDROID_REEL_PUBLISH_MODE = saved.mode;
  }
  console.log('PASS Reel baru without an exposed preview: direct only for a composer this session built');

  // ── 4. Discard an unshared Reel through the recorded alert rendering, back to the profile ──
  {
    let screen: UiNode[] = scrolled;
    const phone = new Phone(() => screen);
    phone.pressBack = async () => { phone.backs++; screen = screen === scrolled ? editor : alert; };
    phone.tap = async (x, y) => { phone.taps.push({ x, y }); screen = screen === alert ? gallery : profile; };
    const a = adapterFor(phone);
    a.stagedReel = 'video';
    assert.equal(await a.abandonUnsharedReel('arnoldkawat'), true);
    assert.equal(phone.backs, 2, 'details → editor → "Simpan draf?"');
    assert.deepEqual(phone.taps, [center(by(alert, 'igds_alert_dialog_primary_button')), center(by(gallery, 'action_bar_cancel'))]);
    assert.equal(by(alert, 'igds_alert_dialog_primary_button').text, 'Mulai dari awal');
    assert.equal(await a.abandonUnsharedReel('arnoldkawat'), false, 'once per staged Reel');
  }
  const otherProfile = await xml('own-profile-u999.xml');
  const login = parseUiXml('<node resource-id="com.instagram.android:id/login_button" text="Masuk" clickable="true" enabled="true" bounds="[0,0][100,100]"/>');
  for (const [stop, backs, taps] of [['unknown', 1, 0], ['focus', 1, 0], ['no-progress', 2, 0], ['other-profile', 2, 1]] as const) {
    let screen: UiNode[] = scrolled;
    const phone = new Phone(() => screen);
    phone.pressBack = async () => {
      phone.backs++;
      if (stop === 'unknown') screen = login;
      else if (stop === 'focus') { screen = editor; phone.focus = 'com.miui.home'; }
      else screen = stop === 'no-progress' ? editor : screen === scrolled ? editor : alert;
    };
    phone.tap = async (x, y) => { phone.taps.push({ x, y }); screen = otherProfile; };
    const a = adapterFor(phone);
    a.stagedReel = 'video';
    assert.equal(await a.abandonUnsharedReel('arnoldkawat'), false, stop);
    assert.equal(phone.backs, backs, stop); assert.equal(phone.taps.length, taps, stop);
  }
  console.log('PASS discard: details → editor → "Mulai dari awal" → picker Batal → own profile; unknown screen, lost focus, no progress or another profile stops');

  // ── 5. A composer left by an earlier run is kept as a draft at session start ──
  {
    let screen: UiNode[] = stale;
    const phone = new Phone(() => screen);
    phone.tap = async (x, y) => { phone.taps.push({ x, y }); screen = screen === stale ? galleryDraft : profile; };
    const a = adapterFor(phone);
    await a.ensureInstagramForeground();
    assert.deepEqual(phone.taps, [center(by(stale, 'igds_alert_dialog_secondary_button')), center(by(galleryDraft, 'action_bar_cancel'))]);
    assert.equal(by(stale, 'igds_alert_dialog_secondary_button').text, 'Simpan draf', 'saved, never "Mulai dari awal"');
    const clean = new Phone(() => profile);
    await adapterFor(clean).ensureInstagramForeground();
    assert.deepEqual(clean.taps, []); assert.equal(clean.backs, 0);
    let editorScreen: UiNode[] = editor;
    const viaBack = new Phone(() => editorScreen);
    viaBack.pressBack = async () => { viaBack.backs++; editorScreen = stale; };
    viaBack.tap = async (x, y) => { viaBack.taps.push({ x, y }); editorScreen = editorScreen === stale ? galleryDraft : profile; };
    await adapterFor(viaBack).ensureInstagramForeground();
    assert.equal(viaBack.backs, 1); assert.equal(viaBack.taps.length, 2);
    const stuck = new Phone(() => stale);
    stuck.tap = async (x, y) => { stuck.taps.push({ x, y }); };
    await assert.rejects(adapterFor(stuck).ensureInstagramForeground(), /unfinished Reel composer/);
  }
  console.log('PASS stale composer: saved as draft (never discarded) and back to the profile before the job starts');
}

function near(x: number, y: number, n: UiNode) { return Math.abs(x - n.center.x) <= 3 && Math.abs(y - n.center.y) <= 3; }

main().then(() => process.exit(0)).catch(e => { console.error(e); process.exit(1); });