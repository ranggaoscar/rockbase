/**
 * Instagram 458 (Indonesian UI, Redmi Note 9 Pro) adapter coverage — hermetic, no device, no DB.
 *
 * Every screen is a real `uiautomator dump` captured from the phone (fixtures/instagram-458). The
 * 458 quick editor and caption screen draw their "Selanjutnya" pill, caption field and the bottom of
 * the "Bagikan" button outside the accessibility tree, so those steps use a synthetic raw frame with
 * the same geometry that was measured on the device (blue pill 732..1051 × 2124..2244 in the
 * editor, caption placeholder ~y 1030, Bagikan 44..1036 × 2150..2268).
 *
 * Run: npm run test:android-instagram-458
 */
import assert from 'assert/strict';
import { promises as fsp } from 'fs';
import * as path from 'path';
import {
  AdapterClock, AdbInstagramUiAdapter, findFirstTextBand, findPrimaryButton, inputTextCommand, InstagramUiTransport,
  parseLsMinutes, parseUiXml, RawScreen, textInputProblem, UiNode,
} from '../services/instagram/AdbInstagramUiAdapter';
import { parsePostCount, parseTileCreatedAt, tileSelected, toMinutes } from '../services/instagram/instagramLocale';
import { InstagramPublishNotApprovedError, InstagramScreenExpectationError } from '../services/instagram/InstagramUiAdapter';

const F458 = path.join(__dirname, 'fixtures', 'instagram-458');
const F447 = path.join(__dirname, 'fixtures', 'instagram-447');
const load = (file: string) => fsp.readFile(file.includes(path.sep) ? file : path.join(F458, file), 'utf8').then(parseUiXml);
const STAGED = '/sdcard/Pictures/RockBase/job-458.png';
const STAGED_LISTING = '-rw-rw---- 1 root sdcard_rw 6235 2026-12-15 09:12 /sdcard/Pictures/RockBase/job-458.png';
const CAPTION = "Marmer Statuario untuk lantai lobby.\nIt's #1 & (asli) 100%";
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64');

/** White 1080×2400 frame with painted rectangles (rgb). */
function frame(rects: { x1: number; y1: number; x2: number; y2: number; rgb: [number, number, number] }[]): RawScreen {
  const width = 1080, height = 2400;
  const rgba = Buffer.alloc(width * height * 4, 255);
  for (const r of rects) for (let y = r.y1; y < r.y2; y++) for (let x = r.x1; x < r.x2; x++) {
    const i = (y * width + x) * 4; rgba[i] = r.rgb[0]; rgba[i + 1] = r.rgb[1]; rgba[i + 2] = r.rgb[2];
  }
  return { width, height, rgba };
}
const BLUE: [number, number, number] = [74, 93, 249];
const EDITOR_PILL = { x1: 732, y1: 2124, x2: 1052, y2: 2245, rgb: BLUE };
const PREVIEW = { x1: 221, y1: 290, x2: 859, y2: 926, rgb: [40, 60, 55] as [number, number, number] };
const PLACEHOLDER = { x1: 44, y1: 1012, x2: 480, y2: 1050, rgb: [140, 140, 140] as [number, number, number] };
const SHARE_PILL = { x1: 44, y1: 2150, x2: 1036, y2: 2268, rgb: BLUE };

class Fake458Transport implements InstagramUiTransport {
  taps: { x: number; y: number }[] = [];
  texts: string[] = [];
  enters = 0;
  backs = 0;
  swipes: number[][] = [];
  index = 0;
  constructor(private readonly screens: string[], private readonly raw: RawScreen | null = frame([EDITOR_PILL, PREVIEW, PLACEHOLDER])) {}
  get current() { return this.screens[Math.min(this.index, this.screens.length - 1)]; }
  async launchInstagram() {}
  async focusedPackage() { return 'com.instagram.android'; }
  async dumpHierarchy(): Promise<UiNode[]> { return load(this.current); }
  async tap(x: number, y: number) { this.taps.push({ x, y }); this.index++; }
  async sendText(value: string) { inputTextCommand(value); this.texts.push(value); }
  async pressEnter() { this.enters++; this.texts.push('\n'); }
  async pressBack() { this.backs++; }
  async swipe(x1: number, y1: number, x2: number, y2: number, d: number) { this.swipes.push([x1, y1, x2, y2, d]); }
  async fileTimestampMinutes() { return parseLsMinutes(STAGED_LISTING); }
  async screenshot() { return PNG; }
  async screenRaw(): Promise<RawScreen> { if (!this.raw) throw new Error('no frame'); return this.raw; }
}

function fakeClock(): AdapterClock & { slept: number } {
  const clock = { t: 0, slept: 0, now: () => clock.t, sleep: async (ms: number) => { clock.t += ms; clock.slept += ms; } };
  return clock;
}

const near = (a: { x: number; y: number }, b: { x: number; y: number }, tol = 3) => Math.abs(a.x - b.x) <= tol && Math.abs(a.y - b.y) <= tol;

async function main() {
  // ── locale parsing ──
  const tile = parseTileCreatedAt('Dipilih Gambar mini foto dibuat pada 15 Desember 2026 9:13');
  assert.equal(tile, toMinutes(2026, 12, 15, 9, 13));
  assert.ok(Math.abs(tile! - parseLsMinutes(STAGED_LISTING)!) <= 2, 'picker time and device listing agree within the 2-minute window');
  assert.equal(parseTileCreatedAt('Batal dipilih Gambar Mini Video dibuat pada 13 Desember 2026 13:39'), toMinutes(2026, 12, 13, 13, 39));
  assert.equal(parseTileCreatedAt('Unselected Photo thumbnail created on September 28, 2026 3:45 PM'), toMinutes(2026, 9, 28, 15, 45), 'English still parses');
  assert.equal(tileSelected('Batal dipilih Gambar mini foto dibuat pada 12 Desember 2026 12:03'), false, '"Batal dipilih" is NOT selected');
  assert.equal(tileSelected('Dipilih Gambar mini foto dibuat pada 15 Desember 2026 9:13'), true);
  assert.equal(parsePostCount('43'), 43);
  assert.equal(parsePostCount('1.234'), 1234);
  assert.equal(parsePostCount('12,5 rb'), null, 'abbreviated counters are not trusted');
  console.log('PASS locale: Indonesian tile dates (24h), selection prefix, post counter');

  // ── typing ──
  assert.equal(inputTextCommand("It's #1 & (asli) 100%"), "input text 'It'\\''s%s#1%s&%s(asli)%s100%'");
  assert.ok(textInputProblem('Promo 🔥'), 'emoji refused');
  assert.ok(textInputProblem('café'), 'accents refused');
  assert.ok(textInputProblem('literal %s here'), '"%s" refused');
  assert.equal(textInputProblem('#marmer #granit @brescia'), null);
  console.log('PASS typing: one single-quoted sh word, ASCII only, shell characters typed literally');

  // ── pixel helpers on the measured geometry ──
  const raw = frame([EDITOR_PILL, PREVIEW, PLACEHOLDER]);
  const pill = findPrimaryButton(raw, { x1: 486, y1: 1968, x2: 1080, y2: 2328 });
  assert.ok(pill && near(pill, { x: 891, y: 2184 }, 4), `editor pill centre ${JSON.stringify(pill)}`);
  assert.equal(findPrimaryButton(frame([PREVIEW]), { x1: 486, y1: 1968, x2: 1080, y2: 2328 }), null, 'no pill, no tap');
  const band = findFirstTextBand(raw, { x1: 43, x2: 216, y1: 288, y2: 1680 });
  assert.ok(band && Math.abs(band.y - 1031) <= 2, `placeholder band ${JSON.stringify(band)}`);
  const wide = frame([{ ...PREVIEW, x1: 0, x2: 1080 }, PLACEHOLDER]);
  assert.ok(Math.abs(findFirstTextBand(wide, { x1: 43, x2: 216, y1: 288, y2: 1680 })!.y - 1031) <= 2, 'a full-width preview is skipped (too tall to be text)');
  console.log('PASS pixels: Selanjutnya pill and caption placeholder found where the device draws them');

  // ── classification of real 458 screens ──
  for (const screen of ['own-profile-u0.xml', 'create-05-gallery-staged.xml', 'create-06c-editor.xml', 'create-08c-caption.xml', 'feed-u0.xml']) {
    assert.equal(await new AdbInstagramUiAdapter('423e3dda', new Fake458Transport([screen])).detectSecurityState(), 'OK', `${screen} is a known surface`);
  }
  console.log('PASS classification: profile, picker, quick editor, caption screen and feed of 458 are known surfaces');

  // "Selesaikan penyiapan akun Anda" (after an account switch) is declined with its own "Lain kali".
  const promo = new Fake458Transport(['promo-account-setup.xml', 'own-profile-u0.xml']);
  assert.equal(await new AdbInstagramUiAdapter('423e3dda', promo, 0, fakeClock()).detectSecurityState(), 'OK');
  assert.equal(promo.taps.length, 1, 'one tap: Lain kali');
  assert.ok(near(promo.taps[0], { x: 540, y: 2099 }), `Lain kali, never Lanjutkan ${JSON.stringify(promo.taps[0])}`);
  console.log('PASS promo: account-setup sheet declined with Lain kali, then the screen is read again');

  // Dual-app inline caption variant: focused caption shows "Oke" in the action bar instead of "Selesai".
  // It counts as editing (Share refused) and its "Oke" — never the footer Share — is what closes it.
  process.env.ANDROID_PUBLISH_APPROVED = 'true';
  try {
    const inline = new Fake458Transport(['caption-inline-editing-u999.xml'], frame([SHARE_PILL]));
    await assert.rejects(new AdbInstagramUiAdapter('423e3dda', inline).pressShare(), /not on the final/);
    assert.equal(inline.taps.length, 0, 'no Share while the inline caption is still being edited');
  } finally { delete process.env.ANDROID_PUBLISH_APPROVED; }
  console.log('PASS inline caption variant: "Oke" in the action bar means editing; Share waits until it is closed');

  // ── full preparation walk on 458 ──
  const flow = ['own-profile-u0.xml', 'create-03-sheet.xml', 'create-05-gallery-staged.xml', 'create-06c-editor.xml',
    'create-07-caption.xml', 'create-08c-caption.xml', 'create-09-caption-editor.xml', 'create-08c-caption.xml'];
  const t = new Fake458Transport(flow);
  const adapter = new AdbInstagramUiAdapter('423e3dda', t, 0, fakeClock());
  assert.equal(await adapter.readActiveUsername(), 'arnoldkawat');
  assert.equal(await adapter.readPostCount(), 43);
  await adapter.openCreatePost();
  const selection = await adapter.selectStagedImage(STAGED);
  assert.match(selection.selectedTile, /15 Desember 2026 9:13/);
  await adapter.enterCaption(CAPTION);
  await adapter.reachPublishBoundary();
  const prepared = await adapter.verifyPreparedState({ caption: CAPTION });
  assert.equal(prepared.ok, true, prepared.detail);
  assert.equal(prepared.captionReadable, false, '458 hides the caption: it is checked on the published post');
  assert.match(prepared.shareSelector || '', /share_footer_button \(content-desc "Bagikan"/);
  assert.equal(t.taps.length, 7, `taps: ${JSON.stringify(t.taps)}`);
  assert.ok(near(t.taps[0], { x: 66, y: 179 }), 'Buat Baru');
  assert.ok(near(t.taps[1], { x: 540, y: 1450 }), 'Buat postingan baru (the post row, never Reel/Cerita)');
  assert.ok(near(t.taps[2], { x: 922, y: 179 }), 'picker Selanjutnya');
  assert.ok(near(t.taps[3], { x: 891, y: 2184 }, 4), 'editor Selanjutnya pill');
  assert.ok(near(t.taps[4], { x: 540, y: 1932 }), 'Oke on "Membagikan postingan"');
  assert.ok(t.taps[5].y > 1000 && t.taps[5].y < 1060, 'caption placeholder');
  assert.ok(t.taps[6].y < 260 && t.taps[6].x > 900, 'Selesai closes the caption editor');
  assert.ok(!t.taps.slice(4).some((p) => p.y > 2100), 'Bagikan was never tapped while preparing');
  assert.deepEqual(t.texts, ['Marmer Statuario untuk lantai lobby.', '\n', "It's #1 & (asli) 100%"], 'lines typed with Enter between them');
  console.log('PASS 458 preparation: profile → Buat postingan baru → staged photo → Selanjutnya → caption → Bagikan screen, Share untouched');

  // An editor without the measured pill stops instead of tapping blind.
  const blind = new Fake458Transport(['create-05-gallery-staged.xml', 'create-06c-editor.xml'], frame([PREVIEW]));
  await assert.rejects(new AdbInstagramUiAdapter('423e3dda', blind, 0, fakeClock()).enterCaption('Tes'), InstagramScreenExpectationError);
  assert.equal(blind.taps.length, 1, 'only the picker Next was tapped');
  // Captions the phone cannot type are refused before anything is tapped.
  const emoji = new Fake458Transport(['create-05-gallery-staged.xml']);
  await assert.rejects(new AdbInstagramUiAdapter('423e3dda', emoji, 0, fakeClock()).enterCaption('Promo 🔥'), /cannot be typed/);
  assert.equal(emoji.taps.length, 0);
  console.log('PASS fail-closed: missing pill or untypeable caption → stop, no blind taps');

  // ── Share ──
  delete process.env.ANDROID_PUBLISH_APPROVED;
  await assert.rejects(new AdbInstagramUiAdapter('423e3dda', new Fake458Transport(['create-08c-caption.xml'])).pressShare(), InstagramPublishNotApprovedError);
  process.env.ANDROID_PUBLISH_APPROVED = 'true';
  try {
    const share = new Fake458Transport(['create-08c-caption.xml', 'create-08c-caption.xml'], frame([SHARE_PILL]));
    await new AdbInstagramUiAdapter('423e3dda', share).pressShare();
    assert.equal(share.taps.length, 1, 'Share is tapped exactly once');
    assert.ok(near(share.taps[0], { x: 540, y: 2209 }, 4), `Bagikan tapped inside the painted button ${JSON.stringify(share.taps[0])}`);
    // Share answered by the WhatsApp cross-post sheet: decline with "Lain kali", never "Ya, lanjutkan".
    const upsell = new Fake458Transport(['create-08c-caption.xml', 'share-whatsapp-upsell.xml', 'feed-u0.xml'], frame([SHARE_PILL]));
    await new AdbInstagramUiAdapter('423e3dda', upsell).pressShare();
    assert.equal(upsell.taps.length, 2, `Share + Lain kali only: ${JSON.stringify(upsell.taps)}`);
    assert.ok(near(upsell.taps[1], { x: 540, y: 2108 }), `Lain kali tapped ${JSON.stringify(upsell.taps[1])}`);
    assert.ok(!upsell.taps.some((p) => p.y >= 1904 && p.y <= 2025), '"Ya, lanjutkan" (cross-post) is never tapped');
    const clipped = new Fake458Transport(['create-08c-caption.xml'], frame([]));
    await assert.rejects(new AdbInstagramUiAdapter('423e3dda', clipped).pressShare(), /clipped/);
    assert.equal(clipped.taps.length, 0, 'a clipped Share with no painted button is never tapped');
    const editing = new Fake458Transport(['create-09-caption-editor.xml']);
    await assert.rejects(new AdbInstagramUiAdapter('423e3dda', editing).pressShare(), /not on the final/);
    assert.equal(editing.taps.length, 0);
  } finally { delete process.env.ANDROID_PUBLISH_APPROVED; }
  console.log('PASS Share: refused without approval, refused mid-edit or clipped, otherwise exactly one tap inside Bagikan; WhatsApp cross-post sheet declined');

  // ── publication check ──
  const verify = new Fake458Transport(['own-profile-u0.xml', 'post-detail.xml', 'own-profile-u0.xml']);
  const ok = await new AdbInstagramUiAdapter('423e3dda', verify, 0, fakeClock())
    .verifyPublished(new Date(), { postCountBefore: 42, caption: 'Mewahkan setiap sudut rumah Anda', username: 'arnoldkawat' });
  assert.equal(ok.published, true, ok.detail);
  assert.match(ok.detail || '', /42 → 43; caption matches/);
  assert.equal(verify.backs, 1, 'the newest post is opened read-only and closed with Back');
  const unchanged = await new AdbInstagramUiAdapter('423e3dda', new Fake458Transport(['own-profile-u0.xml']), 0, fakeClock())
    .verifyPublished(new Date(), { postCountBefore: 43 });
  assert.equal(unchanged.published, null, 'no counter change within the window is AMBIGUOUS, never success or failure');
  const jump = await new AdbInstagramUiAdapter('423e3dda', new Fake458Transport(['own-profile-u0.xml']), 0, fakeClock())
    .verifyPublished(new Date(), { postCountBefore: 40 });
  assert.equal(jump.published, null, 'a jump of more than one is not claimed as this post');
  console.log('PASS verification: +1 on the counter (and caption compared) = success; anything else stays ambiguous');

  // ── read-only feed scroll ──
  const feed = new Fake458Transport(['feed-u0.xml']);
  const clock = fakeClock();
  const sequence = [0.1, 0.9, 0.5, 0.3, 0.7, 0.2, 0.95, 0.05, 0.6, 0.4];
  let k = 0;
  const run = await new AdbInstagramUiAdapter('423e3dda', feed, 0, clock).browseFeed({ durationMs: 90_000, random: () => sequence[k++ % sequence.length] });
  assert.equal(feed.taps.length, 0, 'already on the feed: no tap at all');
  assert.ok(run.ms >= 90_000 && run.swipes >= 8, JSON.stringify(run));
  for (const [x1, y1, x2, y2] of feed.swipes) {
    assert.equal(x1, x2, 'vertical only');
    assert.ok(Math.abs(y2 - y1) >= 2168 * 0.3, `swipe travels ≥ 30% of the screen (${y1}→${y2})`);
  }
  const fromProfile = new Fake458Transport(['own-profile-u0.xml', 'feed-u0.xml']);
  await new AdbInstagramUiAdapter('423e3dda', fromProfile, 0, fakeClock()).browseFeed({ durationMs: 5_000 });
  assert.equal(fromProfile.taps.length, 1, 'the only tap is the Home tab');
  assert.ok(near(fromProfile.taps[0], { x: 108, y: 2153 }), 'Beranda tab');
  const english = new Fake458Transport([path.join(F447, 'home.xml')]);
  await new AdbInstagramUiAdapter('423e3dda', english, 0, fakeClock()).browseFeed({ durationMs: 5_000 });
  assert.equal(english.taps.length, 0, 'the English feed is recognised too');
  console.log('PASS feed: swipes and pauses only — no likes, no taps on content, Home tab is the only tap');

  console.log('\nInstagram 458 adapter suite: all passed');
}

main().catch((error) => { console.error(error); process.exit(1); });
