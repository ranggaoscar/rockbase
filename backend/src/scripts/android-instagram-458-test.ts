/**
 * Instagram 458 (Indonesian UI, Redmi Note 9 Pro) adapter coverage — hermetic, no device, no DB.
 *
 * Except for the synthetic logout, screens use real dumps from the phone (fixtures/instagram-458). The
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
  ownsInstagramDialog, parseLsMinutes, parseUiXml, profileSkeleton, RawScreen, textInputProblem, UiNode,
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
  for (const scenario of ['redmi', 'extra-control', 'foreign-row', 'moved', 'wrong-name']) {
    const nodes: UiNode[] = JSON.parse(await fsp.readFile(path.join(F458, 'logout-redmi-999.json'), 'utf8'));
    const row = nodes.find(n => n.resourceId.endsWith('/primary_button_row'))!;
    if (scenario === 'extra-control') nodes.push({...row,resourceId:'other:id/continue'});
    if (scenario === 'foreign-row') row.resourceId = 'other:id/primary_button_row';
    if (scenario === 'moved') row.bounds.y2 = 1200;
    const tr = new Fake458Transport([]);
    Object.assign(tr, { ownsUntitledDialog: async () => true });
    tr.focusedPackage = async () => tr.taps.length ? 'com.instagram.android' : null as any;
    tr.dumpHierarchy = async () => tr.taps.length ? load(tr.taps.length === 1 ? 'feed-u0.xml' : 'own-profile-u0.xml') : nodes;
    const adapter = new AdbInstagramUiAdapter('test', tr, 999, fakeClock());
    const clear = await adapter.recoverSwitchLogout(scenario === 'wrong-name' ? 'wrong' : 'sample_account','arnoldkawat');
    assert.equal(clear,scenario === 'redmi',scenario);
    assert.deepEqual(tr.taps,clear ? [{x:540,y:1433},{x:972,y:2153}] : []);
  }
  console.log('PASS Redmi Dual App logout replay and negative controls');
  // IG 458 u999: both original-audio choices publish. Neither is a Next button.
  {
    const [gallery, editor, privacy, details, editing, audio, discard, reuse] = await Promise.all(
      ['gallery', 'editor', 'details', 'clear', 'editing', 'final', 'leave2', 'reuse'].map(n => load(`reel-${n}.xml`)));
    const reel = STAGED.replace('.png', '.mp4');
    const tr = new Fake458Transport([], frame([{ ...PLACEHOLDER, y1: 1120, y2: 1150 }]));
    tr.fileTimestampMinutes = async () => parseLsMinutes(STAGED_LISTING.replace('09:12', '14:10'));
    const a = new AdbInstagramUiAdapter('423e3dda', tr, 999, fakeClock());
    const tile = gallery.find(n => n.contentDesc.includes('Video dibuat'))!;
    tr.dumpHierarchy = async () => [...gallery, { ...tile, contentDesc: 'Batal dipilih ' + tile.contentDesc.slice(8) }];
    await assert.rejects(a.selectStagedImage(reel), /ambiguous/i);
    assert.equal(tr.taps.length, 0);
    tr.dumpHierarchy = async () => [gallery, editor, tr.backs === 0 ? [...details, ...privacy] : tr.backs === 1 ? [...details, ...reuse] : details,
      [...details, ...editing], details, [...details, ...audio]][tr.index];
    await a.selectStagedImage(reel);
    await a.enterCaption(CAPTION);
    assert.equal(tr.texts.join(''), CAPTION);
    assert.equal(await a.detectSecurityState(), 'OK');
    await assert.rejects(a.reachPublishBoundary(), { name: 'InstagramReelReviewError', message: /Meta AI/ });
    assert.equal(tr.taps.length, 5); assert.equal(tr.backs, 2);
    const profile = await load('own-profile-u0.xml');
    const cancel = parseUiXml('<node resource-id="com.instagram.android:id/action_bar_cancel" content-desc="Batal" enabled="true" clickable="true" bounds="[0,102][154,256]"/>');
    tr.dumpHierarchy = async () => tr.index === 7 ? profile : tr.index === 6 ? [...gallery, ...cancel]
      : [[], [], [...details, ...audio], details, editor, [...editor, ...discard]][tr.backs];
    assert(await a.discardBlockedReel('arnoldkawat'));
    assert.deepEqual(tr.taps.slice(5), [{ x: 540, y: 1904 }, { x: 77, y: 179 }]);
    assert(!await a.discardBlockedReel('arnoldkawat'));
    console.log('PASS Reel: unique video, privacy Back, caption, manual audio review and bounded discard');
    // Recorded audio sheet; the no-sheet case is a simulated variant of the recorded details.
    const direct = details.map(n => n.resourceId.endsWith('/share_button') ? { ...n, contentDesc: 'Bagikan' } : n);
    const full = [...details, ...audio];
    const make = async (initial: UiNode[]) => {
      const phone = new Fake458Transport([], frame([{ ...PLACEHOLDER, y1: 1120, y2: 1150 }]));
      phone.fileTimestampMinutes = tr.fileTimestampMinutes;
      phone.dumpHierarchy = async () => gallery;
      const adapter = new AdbInstagramUiAdapter('423e3dda', phone, 999, fakeClock());
      await adapter.selectStagedImage(reel);
      phone.dumpHierarchy = async () => initial;
      return { phone, adapter };
    };
    // Recorded on the Redmi after the first live Reel (fixture.reel, 26 → 27). The grid and the
    // detail name the owner by display name; the caption sits below the video and is truncated
    // behind "selengkapnya" until expanded. The Reels-tab landing is the real post-Share screen.
    const [ownProfile, postTop, postScrolled, postExpanded, reelsTab, feed] = await Promise.all(
      ['own-profile-reel-u999', 'reel-post-top', 'reel-post-scrolled', 'reel-post-expanded', 'reels-tab-u999', 'feed-u0'].map(n => load(`${n}.xml`)));
    // The recorded detail reads "16 menit yang lalu": its Share boundary was a little earlier.
    const SHARED = () => new Date(Date.now() - 17 * 60_000);
    const LIVE_CAPTION = 'Statuario Verde. Urat hijau gelap di atas dasar putih, cocok untuk dinding aksen dan meja.\n#marmer #statuarioverde #batualam #interiordesign #naturalstone';
    const more = postScrolled.find(n => n.contentDesc === 'selengkapnya')!;
    type Screen = 'reels' | 'feed' | 'profile' | 'top' | 'scrolled' | 'expanded';
    const livePhone = async (start: Screen, edit: (s: Screen, nodes: UiNode[]) => UiNode[] = (_s, n) => n) => {
      const { phone, adapter } = await make(ownProfile);
      const log = { screen: start, tapsOnReels: 0, backsOnReels: 0, contentTaps: [] as string[] };
      phone.pressBack = async () => {
        phone.backs++;
        if (log.screen === 'reels') { log.backsOnReels++; log.screen = 'feed'; }
        else if (['top', 'scrolled', 'expanded'].includes(log.screen)) log.screen = 'profile';
      };
      phone.swipe = async (...args: number[]) => { phone.swipes.push(args); if (log.screen === 'top') log.screen = 'scrolled'; };
      phone.tap = async (x: number, y: number) => {
        phone.taps.push({ x, y });
        if (log.screen === 'reels') log.tapsOnReels++;
        else if (log.screen === 'feed' && x >= 864 && y >= 2138) log.screen = 'profile';
        else if (log.screen === 'profile' && x < 356 && y >= 1714 && y < 2138) log.screen = 'top';
        else if (log.screen === 'scrolled' && near({ x, y }, more.center)) log.screen = 'expanded';
        else log.contentTaps.push(`${log.screen}@${x},${y}`);
      };
      const screens = { reels: reelsTab, feed, profile: ownProfile, top: postTop, scrolled: postScrolled, expanded: postExpanded };
      phone.dumpHierarchy = async () => edit(log.screen, screens[log.screen]);
      return { phone, adapter, log };
    };
    const retext = (from: RegExp, to: string) => (nodes: UiNode[]) =>
      nodes.map(n => ({ ...n, text: n.text.replace(from, to), contentDesc: n.contentDesc.replace(from, to) }));
    const scenarios: [string, boolean, (s: Screen, n: UiNode[]) => UiNode[]][] = [
      ['match', true, (_s, n) => n],
      ['photo tile', false, (s, n) => s === 'profile' ? retext(/Reel dari/g, 'Foto dari')(n) : n],
      ['other owner', false, (s, n) => s === 'profile' ? n.map(x => x.contentDesc.includes('Kolom 1')
        ? { ...x, contentDesc: x.contentDesc.replace('Fixture Reel Studio', 'Studio Lain') } : x) : n],
      ['old post', false, (s, n) => s === 'top' ? retext(/16 menit yang lalu/g, '22 Juli')(n) : n],
      ['other poster', false, (s, n) => s === 'top' ? retext(/^fixture.reel memposting/g, 'tamu memposting')(n) : n],
      ['caption differs', false, (s, n) => s === 'expanded' ? retext(/dan meja\./g, 'dan lantai.')(n) : n],
      ['caption stays truncated', false, (s, n) => s === 'expanded' ? postScrolled : n],
      ['audio sheet still open', false, (s, n) => s === 'profile' ? [...n, ...audio] : n],
    ];
    for (const [name, ok, edit] of scenarios) {
      const { phone, adapter, log } = await livePhone('profile', edit);
      const verified = await adapter.verifyPublished(SHARED(), { postCountBefore: 26, username: 'fixture.reel', caption: LIVE_CAPTION });
      assert.equal(verified.published, ok ? true : null, `${name}: ${verified.detail}`);
      assert.deepEqual(log.contentTaps, [], `${name}: only the tile and "selengkapnya" are tapped`);
      assert.ok(phone.taps.length <= 3, `${name}: ${JSON.stringify(phone.taps)}`);
      if (['photo tile', 'other owner', 'audio sheet still open'].includes(name)) assert.equal(phone.taps.length, 0, name);
      if (name !== 'match' && log.screen !== 'profile') assert.fail(`${name}: left on ${log.screen}`);
    }
    const tail = await livePhone('profile');
    assert.equal((await tail.adapter.verifyPublished(SHARED(), { postCountBefore: 26, username: 'fixture.reel', caption: LIVE_CAPTION + ' x' })).published, null);
    // A post that is older than the Share boundary (same owner, same caption) is never accepted.
    const older = await livePhone('profile');
    const early = await older.adapter.verifyPublished(new Date(), { postCountBefore: 26, username: 'fixture.reel', caption: LIVE_CAPTION });
    assert.equal(early.published, null); assert.match(early.detail!, /posted after Share/);
    // A later re-check (no Reel staged in this session) reads "N jam yang lalu" against the boundary.
    const later = await livePhone('profile', (s, n) => s === 'top' ? retext(/16 menit yang lalu/g, '2 jam yang lalu')(n) : n);
    (later.adapter as any).stagedReel = undefined;
    const recheck = await later.adapter.verifyPublished(new Date(Date.now() - 125 * 60_000),
      { postCountBefore: 26, username: 'fixture.reel', caption: LIVE_CAPTION, mediaKind: 'REEL', windowMs: 30_000 });
    assert.equal(recheck.published, true, recheck.detail);
    const tooOld = await livePhone('profile', (s, n) => s === 'top' ? retext(/16 menit yang lalu/g, '2 jam yang lalu')(n) : n);
    assert.equal((await tooOld.adapter.verifyPublished(new Date(Date.now() - 60 * 60_000),
      { postCountBefore: 26, username: 'fixture.reel', caption: LIVE_CAPTION, mediaKind: 'REEL' })).published, null);
    console.log('PASS Reel verification (live dumps): display-name tile, recent own header, expanded full caption');
    {
      const { phone, adapter, log } = await livePhone('reels');
      const verified = await adapter.verifyPublished(SHARED(), { postCountBefore: 26, username: 'fixture.reel', caption: LIVE_CAPTION });
      assert.equal(verified.published, true, verified.detail);
      assert.equal(log.tapsOnReels, 0, 'never taps the Reels video or its scrubber');
      assert.equal(log.backsOnReels, 1, 'one Back leaves the Reels tab');
      for (const read of ['readPostCount', 'readActiveUsername'] as const) {
        log.screen = 'reels'; log.backsOnReels = 0; log.tapsOnReels = 0;
        assert.ok(await adapter[read]());
        assert.equal(log.tapsOnReels, 0); assert.equal(log.backsOnReels, 1);
      }
      log.screen = 'reels';
      phone.pressBack = async () => { phone.backs++; };
      await assert.rejects(adapter.readPostCount(), /Reels tab/);
      assert.equal(log.tapsOnReels, 0);
      console.log('PASS verification leaves the Reels tab with one Back, never taps the video');
    }
    process.env.ANDROID_PUBLISH_APPROVED = 'true';
    try {
      for (const mode of ['disable_meta_ai', 'allow_meta_ai', 'direct_only'] as const) {
        process.env.ANDROID_REEL_PUBLISH_MODE = mode;
        const { phone, adapter } = await make(mode === 'direct_only' ? direct : details);
        const upsell = await load('share-whatsapp-upsell.xml');
        const prior = mode === 'direct_only' ? 0 : 1;
        phone.dumpHierarchy = async () => phone.taps.length > prior ? upsell : mode === 'direct_only' ? direct : phone.taps.length ? full : details;
        const boundary = await adapter.reachPublishBoundary(mode);
        assert.equal(boundary, prior ? 'audio' : 'direct');
        assert.equal(phone.taps.length, prior);
        assert.equal(await adapter.detectSecurityState(), 'OK');
        await adapter.pressReelShare(mode);
        const target = mode === 'direct_only' ? direct.find(n => n.contentDesc === 'Bagikan')!
          : audio.find(n => n.contentDesc === (mode === 'allow_meta_ai' ? 'Bagikan' : 'Nonaktifkan dan bagikan'))!;
        assert.deepEqual(phone.taps[prior], target.center);
        assert.ok(near(phone.taps[prior + 1], { x: 540, y: 2108 }));
        await assert.rejects(adapter.pressReelShare(mode));
        assert.equal(phone.taps.length, prior + 2);
      }
      process.env.ANDROID_REEL_PUBLISH_MODE = 'disable_meta_ai';
      const changed = await make(direct);
      await changed.adapter.reachPublishBoundary('disable_meta_ai');
      changed.phone.dumpHierarchy = async () => full;
      await assert.rejects(changed.adapter.pressReelShare('disable_meta_ai'));
      assert.equal(changed.phone.taps.length, 0);
      for (const invalid of [[...direct, ...privacy], [...direct, ...direct], details.map(n => n.contentDesc === 'Selanjutnya' ? { ...n, contentDesc: 'Share now' } : n)]) {
        const bad = await make(invalid);
        await assert.rejects(bad.adapter.reachPublishBoundary('disable_meta_ai'));
        assert.equal(bad.phone.taps.length, 0);
      }
      for (const [mode, sheet] of [['direct_only', full], ['disable_meta_ai', [...full, ...reuse]],
        ['disable_meta_ai', full.map(n => n.text.includes('Meta AI') ? { ...n, text: 'New terms' } : n)]] as const) {
        process.env.ANDROID_REEL_PUBLISH_MODE = mode;
        const bad = await make(details);
        bad.phone.dumpHierarchy = async () => bad.phone.taps.length ? [...sheet] : details;
        await assert.rejects(bad.adapter.reachPublishBoundary(mode));
        assert.equal(bad.phone.taps.length, 1, 'Next only');
      }
      const off = await make(direct);
      await off.adapter.reachPublishBoundary('disable_meta_ai');
      process.env.ANDROID_PUBLISH_APPROVED = 'false';
      await assert.rejects(off.adapter.pressReelShare('disable_meta_ai'));
      assert.equal(off.phone.taps.length, 0);
      console.log('PASS Reel: both audio policies, direct Share, changed surface, approval off, one tap and WhatsApp decline');
    } finally { delete process.env.ANDROID_REEL_PUBLISH_MODE; delete process.env.ANDROID_PUBLISH_APPROVED; }

  }

  const focus = 'mCurrentFocus=Window{abc u0 .}\n mFocusedApp=AppWindowToken{a ActivityRecord{4d14bf u0 com.instagram.android/com.instagram.mainactivity.InstagramMainActivity t1}}';
  assert(ownsInstagramDialog(focus, 0));
  assert(!ownsInstagramDialog(focus, 999));
  assert(!ownsInstagramDialog(focus.replace('u0 .', 'u999 .'), 0));
  assert(!ownsInstagramDialog(focus.replace('com.instagram.android/', 'other.app/'), 0));
  // Replay the signed-out notice separately from the underlying profile. Never press Oke.
  const notice = (user: string) => parseUiXml(['igds_headline_headline', 'igds_headline_body', 'primary_button'].map((id, i) => {
    const text = ['Kesalahan', `Anda telah keluar dari ${user}. Pemilik akun mungkin telah mengubah kata sandi tersebut.`, 'Oke'][i];
    return `<node resource-id="com.instagram.android:id/${id}" text="${text}" bounds="[100,100][500,500]" clickable="${i === 2}"/>`;
  }).join(''));
  for (const user of ['budikanebo', 'someone.else', 'wrong-slot']) {
    const logout = new Fake458Transport(['own-profile-u0.xml', 'switcher-top-u0.xml']);
    let reads = 0;
    if (user === 'wrong-slot') logout.focusedPackage = async () => logout.index >= 2 ? 'other.app' : 'com.instagram.android';
    logout.dumpHierarchy = async () => {
      if (logout.index < 2) return load(logout.current);
      if (++reads > 1) throw new Error('logout alert was polled again');
      return notice(user === 'wrong-slot' ? 'budikanebo' : user);
    };
    await assert.rejects(new AdbInstagramUiAdapter('423e3dda', logout, 0, fakeClock()).switchAccount('budikanebo'),
      (err: any) => user === 'budikanebo' ? err.securityState === 'LOGIN_REQUIRED' : err instanceof InstagramScreenExpectationError);
    assert.equal(logout.taps.length, 2);
    assert.equal(logout.backs, 0, 'no navigation before persisting the skip');
  }
  console.log('PASS account-specific logout surfaced immediately; unrelated session not blamed');

  for (const scenario of ['clear', 'gone', 'stuck', 'wrong-name', 'wrong-slot', 'changed', 'extra', 'login', 'wrong-profile']) {
    const tr = new Fake458Transport(['own-profile-u0.xml']);
    const adapter = new AdbInstagramUiAdapter('423e3dda', tr, 0, fakeClock());
    let reads = 0;
    tr.dumpHierarchy = async () => {
      reads++;
      if (scenario === 'gone' || (tr.backs && scenario === 'clear')) return load('own-profile-u0.xml');
      if (tr.backs && scenario === 'wrong-profile') return load('own-profile-u999.xml');
      if (scenario === 'login' || (scenario === 'changed' && reads > 1)) return [];
      const nodes = notice(scenario === 'wrong-name' ? 'unrelated' : 'budikanebo');
      if (scenario === 'extra') nodes.push({ ...nodes[2], text: 'Masuk' });
      return nodes;
    };
    if (scenario === 'wrong-slot') tr.focusedPackage = async () => 'other.app';
    const ok = await adapter.recoverSwitchLogout('budikanebo', 'arnoldkawat');
    assert.equal(ok, ['clear', 'gone'].includes(scenario), scenario);
    assert.equal(tr.backs, ['clear', 'stuck', 'wrong-profile'].includes(scenario) ? 1 : 0, scenario);
    assert.deepEqual(tr.taps, []); assert.deepEqual(tr.texts, []);
  }
  console.log('PASS logout recovery: one Back on stable named notice only; verify original profile and slot');
  // Redmi: the informational body itself is clickable. After dismissal IG returns to Home.
  for (const scenario of ['feed', 'changed-feed', 'other-profile', 'other-slot', 'login-field', 'duplicate', 'unknown-button', 'stuck-alert']) {
    const tr = new Fake458Transport(['own-profile-u0.xml']);
    const adapter = new AdbInstagramUiAdapter('423e3dda', tr, 0, fakeClock());
    const alert = notice('budikanebo');
    alert[1].clickable = true;
    alert[2].enabled = true;
    alert[1].center = { x: 540, y: 1145 };
    alert[2].center = { x: 540, y: 1433 };
    alert[2].bounds = { x1: 100, y1: 1380, x2: 980, y2: 1486 };
    if (scenario === 'login-field') alert.push({ ...alert[1], className: 'android.widget.EditText', text: '' });
    if (scenario === 'duplicate') alert.push(alert[2]);
    if (scenario === 'unknown-button') alert[2].resourceId = 'other:id/primary_button';
    let feedReads = 0;
    tr.focusedPackage = async () => tr.taps.length ? (scenario === 'other-slot' ? 'other.app' : 'com.instagram.android') : null as any;
    Object.assign(tr, { ownsUntitledDialog: async () => true });
    tr.dumpHierarchy = async () => {
      if (!tr.taps.length || scenario === 'stuck-alert') return alert;
      if (tr.taps.length === 1) {
        if (++feedReads > 1 && scenario === 'changed-feed') return [];
        return load('feed-u0.xml');
      }
      return load(scenario === 'other-profile' ? 'own-profile-u999.xml' : 'own-profile-u0.xml');
    };
    const recovered = await adapter.recoverSwitchLogout('budikanebo', 'arnoldkawat');
    assert.equal(recovered, scenario === 'feed', scenario);
    const expected = ['login-field','duplicate','unknown-button'].includes(scenario) ? 0 : ['feed','other-profile'].includes(scenario) ? 2 : 1;
    assert.equal(tr.taps.length, expected, scenario);
    if (expected) assert.deepEqual(tr.taps[0], alert[2].center);
    if (expected === 2) assert.deepEqual(tr.taps[1], {x:972,y:2153});
    assert.equal(tr.backs,0); assert.deepEqual(tr.texts,[]);
  }
  console.log('PASS named logout on clickable body: stable Oke, safe Home to Profile, wrong identity blocked');

  const checkProfile = new Fake458Transport(['own-profile-u0.xml']);
  const review = new AdbInstagramUiAdapter('423e3dda', checkProfile, 0, fakeClock());
  assert(await review.hasClearProfile());
  checkProfile.dumpHierarchy = async () => notice('budikanebo');
  assert(!await review.hasClearProfile());
  assert.equal(checkProfile.backs + checkProfile.taps.length, 0, 'manual check is read-only');

  // The slot and own profile must still match at Create, not only before browsing.
  const changed = new Fake458Transport(['own-profile-u0.xml', 'create-03-sheet.xml', 'create-05-gallery-staged.xml']);
  await assert.rejects(new AdbInstagramUiAdapter('423e3dda', changed, 0, fakeClock()).openCreatePost('budikanebo'),
    /profile changed/i);
  assert.equal(changed.taps.length, 0);
  const otherSlot = new Fake458Transport(['own-profile-u999.xml', 'switcher-top-u999.xml']);
  otherSlot.focusedPackage = async () => 'other.app';
  await assert.rejects(new AdbInstagramUiAdapter('423e3dda', otherSlot, 999, fakeClock()).switchAccount('grid_garis'), /focus/i);
  assert.equal(otherSlot.taps.length, 0);
  console.log('PASS refuses profile drift before Create and wrong-slot focus before switching');

  // A bare label (e.g. the Close button) and a duplicate/disabled row are not selectable.
  for (const problem of ['duplicate', 'disabled', 'close']) {
    const tr = new Fake458Transport(['own-profile-u0.xml', 'switcher-top-u0.xml', 'own-profile-u999.xml']);
    tr.dumpHierarchy = async () => {
      const nodes = await load(tr.current);
      if (tr.index === 1) {
        const row = nodes.find(n => n.clickable && n.contentDesc.startsWith('budikanebo,'))!;
        if (problem === 'duplicate') nodes.push({ ...row });
        if (problem === 'disabled') row.enabled = false;
      }
      return nodes;
    };
    const realTap = tr.tap.bind(tr);
    tr.tap = async (x, y) => { if (tr.index === 1) throw new Error('unsafe switcher tap'); await realTap(x, y); };
    await assert.rejects(new AdbInstagramUiAdapter('423e3dda', tr, 0, fakeClock()).switchAccount(
      problem === 'close' ? 'Tutup' : '@BudiKanebo'), /unsafe account row/i);
    assert.equal(tr.taps.length, 1);
  }
  // The last Dual app row is clipped to 19px. Re-read it after scrolling, not at the edge.
  const clipped = new Fake458Transport(['own-profile-u999.xml', 'switcher-top-u999.xml', 'switcher-end-u999.xml', 'own-profile-u999.xml']);
  clipped.swipe = async (...args) => { clipped.swipes.push(args); clipped.index++; };
  clipped.dumpHierarchy = async () => {
    const nodes = await load(clipped.current);
    if (clipped.index === 3) nodes.find(n => n.resourceId.endsWith(':id/action_bar_title'))!.text = 'modus_arsitektur';
    return nodes;
  };
  assert(await new AdbInstagramUiAdapter('423e3dda', clipped, 999, fakeClock()).switchAccount('@Modus_Arsitektur'));
  assert.equal(clipped.swipes.length, 1);
  assert.equal(clipped.taps.length, 2);
  assert.deepEqual(clipped.taps[1], { x: 540, y: 1709 });
  console.log('PASS only one enabled account row; clipped row resolved on the next page');

  // ── locale parsing ──
  const tile = parseTileCreatedAt('Dipilih Gambar mini foto dibuat pada 15 Desember 2026 9:13');
  assert.equal(tile, toMinutes(2026, 12, 15, 9, 13));
  assert.ok(Math.abs(tile! - parseLsMinutes(STAGED_LISTING)!) <= 2, 'picker time and device listing agree within the 2-minute window');
  assert.equal(parseTileCreatedAt('Batal dipilih Gambar Mini Video dibuat pada 13 Desember 2026 13:39'), toMinutes(2026, 12, 13, 13, 39));
  assert.equal(parseTileCreatedAt('Unselected Photo thumbnail created on September 28, 2026 3:45 PM'), toMinutes(2026, 9, 28, 15, 45), 'English still parses');
  // HP-1 (19 Dec): English template over an id-ID clock, 24-hour, no AM/PM.
  assert.equal(parseTileCreatedAt('Selected Video thumbnail created on 19 Desember 2026 8:05'), toMinutes(2026, 12, 19, 8, 5), 'mixed template parses');
  assert.equal(parseTileCreatedAt('Unselected Video thumbnail created on 18 Desember 2026 11:26'), toMinutes(2026, 12, 18, 11, 26));
  assert.equal(parseTileCreatedAt('created on 19 December 2026 8:05'), toMinutes(2026, 12, 19, 8, 5), 'day-first English month parses too');
  assert.equal(parseTileCreatedAt('created on 19 Des 2026 8:05'), null, 'unknown months never guess');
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
  // The Redmi returned the underlying profile XML while a modal covered the entire lower half.
  const blocked = new Fake458Transport(['own-profile-u999.xml'], frame([
    { x1: 0, y1: 0, x2: 1080, y2: 2400, rgb: [89, 89, 89] },
    { x1: 44, y1: 1120, x2: 1036, y2: 2190, rgb: [255, 255, 255] },
    { x1: 132, y1: 1907, x2: 948, y2: 2028, rgb: BLUE },
  ]));
  await assert.rejects(new AdbInstagramUiAdapter('423e3dda', blocked, 999, fakeClock()).detectSecurityState(), /overlay/i);
  assert.equal(blocked.taps.length, 0, 'never guess the label from a similar shape');

  // Stuck profile-header skeleton (Dual app after several account switches): a flat RGB 102 band
  // over the header while the accessibility tree is the real profile. Never tapped: cold-restart once.
  {
    const SKELETON = frame([{ x1: 0, y1: 240, x2: 1080, y2: 624, rgb: [102, 102, 102] }]);
    assert.equal(profileSkeleton(SKELETON), true, 'flat 102 header band is a skeleton');
    assert.equal(profileSkeleton(frame([{ x1: 0, y1: 0, x2: 1080, y2: 2400, rgb: [89, 89, 89] }])), false, 'the dimmed 89 promo sheet is not a skeleton');
    assert.equal(profileSkeleton(frame([EDITOR_PILL, PREVIEW, PLACEHOLDER])), false, 'a clear profile is not a skeleton');
    const t = new Fake458Transport(['own-profile-u999.xml']);
    let raw = SKELETON, restarts = 0;
    t.screenRaw = async () => raw;
    Object.assign(t, { restartInstagram: async () => { restarts++; raw = frame([EDITOR_PILL, PREVIEW, PLACEHOLDER]); } });
    const a = new AdbInstagramUiAdapter('423e3dda', t, 999, fakeClock());
    assert.equal(await a.detectSecurityState(), 'OK', 'after one cold restart the screen reads normally');
    assert.equal(restarts, 1, 'one cold restart for the stuck skeleton');
    assert.equal(t.taps.length, 0, 'the skeleton is never tapped');
  }
  const menu = new Fake458Transport(['create-03-sheet.xml'], frame([
    { x1: 0, y1: 0, x2: 1080, y2: 1035, rgb: [127, 127, 127] },
  ]));
  const menuNodes = await new AdbInstagramUiAdapter('423e3dda', menu, 999, fakeClock()).dumpHierarchy();
  assert.ok(menuNodes.some(n => n.contentDesc === 'Buat postingan baru'));
  assert.equal(menu.taps.length, 0);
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
  const different = await new AdbInstagramUiAdapter('423e3dda', new Fake458Transport(['own-profile-u0.xml', 'post-detail.xml']), 0, fakeClock())
    .verifyPublished(new Date(), { postCountBefore: 42, caption: 'Another post entirely', username: 'arnoldkawat' });
  assert.equal(different.published, null, 'counter alone cannot prove this job succeeded');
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