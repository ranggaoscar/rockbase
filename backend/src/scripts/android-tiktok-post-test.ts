/**
 * Hermetic tests for the TikTok phone post adapter. Fixtures are trimmed from live TikTok 48.0.4 dumps
 * (Indonesian UI, 1080x2400) with made-up usernames.
 */
import assert from 'assert';
import type { UiNode } from '../services/instagram/AdbInstagramUiAdapter';
import { UiDumpUnavailableError } from '../services/instagram/AdbInstagramUiAdapter';
import { InstagramPublishNotApprovedError } from '../services/instagram/InstagramUiAdapter';
import {
  albumRows, classifyTikTokPostScreen, descriptionField, gallerySpinner, guardStory, optionalSheetClose, promptDismissal, publicPostConfirm, readGrid, resumeBannerRow,
  isDescriptionHint, switcherRowPoint, TikTokPostAdapter, TikTokUiTransport,
} from '../services/tiktok/TikTokPostAdapter';

const P = 'com.ss.android.ugc.trill:id/';
const n = (text: string, desc: string, id: string, cls: string, clickable: boolean, b: [number, number, number, number], selected = false): UiNode => ({
  text, contentDesc: desc, resourceId: id ? P + id : '', className: `android.widget.${cls}`, clickable, enabled: true, selected,
  bounds: { x1: b[0], y1: b[1], x2: b[2], y2: b[3] }, center: { x: Math.round((b[0] + b[2]) / 2), y: Math.round((b[1] + b[3]) / 2) },
});

const tabs = (active = 'Profil') => [
  n('', 'Beranda', 'ose', 'FrameLayout', true, [0, 2135, 216, 2168], active === 'Beranda'),
  n('', 'Buat', 'osa', 'FrameLayout', true, [432, 2135, 648, 2168]),
  n('', 'Profil', 'osg', 'FrameLayout', true, [864, 2135, 1080, 2168], active === 'Profil'),
  n('Profil', '', '', 'TextView', false, [0, 0, 0, 0], active === 'Profil'),
];
const profile = (handle: string, grid: UiNode[]) => [
  n('', 'Menu profil', '', 'Button', true, [942, 118, 1058, 228]),
  n(`${handle}1`, '', 'teq', 'Button', true, [44, 283, 674, 382]),
  n(`@${handle}`, '', 'taw', 'TextView', true, [44, 388, 290, 429]),
  n('', 'Video', '', 'FrameLayout', true, [44, 781, 292, 891], true),
  ...grid, ...tabs(),
];
const emptyGrid = [n('Unggah', '', 'upload_work', 'TextView', true, [419, 1278, 661, 1399])];
const camera = [
  n('', '', 'upload_hot_area', 'FrameLayout', true, [0, 2055, 187, 2168]),
  n('FOTO', '', 'yn3', 'TextView', false, [453, 1633, 628, 1724], true),
  n('KAMERA', '', 'yn3', 'TextView', false, [415, 2112, 665, 2168], true),
  n('', 'Tutup', 'r7q', 'ImageView', true, [61, 375, 127, 441]),
];
const pickerTop = (album: string) => [
  n('', 'Tutup', 'c09', 'ImageView', true, [22, 102, 138, 223]),
  n(album, '', 'tv_title', 'TextView', false, [149, 131, 389, 194]),
  n('Semua', '', '', 'TextView', false, [72, 223, 368, 347], true),
  n('Video', '', '', 'TextView', false, [424, 223, 701, 347]),
  n('Foto', '', '', 'TextView', false, [757, 223, 1008, 347]),
];
const albums = [
  n('Terbaru', '', 'l3y', 'TextView', false, [325, 315, 705, 367]), n('1919', '', 'l2v', 'TextView', false, [325, 378, 705, 422]),
  n('RockBase', '', 'l3y', 'TextView', false, [325, 547, 705, 599]), n('1', '', 'l2v', 'TextView', false, [325, 610, 705, 654]),
  n('WhatsApp Images', '', 'l3y', 'TextView', false, [325, 1011, 705, 1063]), n('1099', '', 'l2v', 'TextView', false, [325, 1074, 705, 1118]),
];
const editor = (song: string) => [
  n(song, '', 'tv_top_text', 'TextView', false, [408, 197, 652, 317]),
  n('', '', 'e99', 'LinearLayout', true, [658, 196, 760, 317]), n('', 'Tutup', 'e9_', 'ImageView', false, [661, 229, 760, 284]),
  n('', 'Bagikan', '', 'Button', true, [926, 333, 1080, 476]),
  n('', '', 'ty1', 'FrameLayout', true, [33, 2121, 534, 2168]), n('Story Anda', '', 'tv_quick_publish', 'TextView', false, [220, 2154, 454, 2168]),
  n('', '', 'q5i', 'LinearLayout', true, [545, 2121, 1047, 2168]), n('Berikutnya', '', 'q5k', 'TextView', false, [683, 2154, 908, 2168]),
];
const postScreen = (description: string) => [
  n('Sampul', '', 'l5u', 'TextView', false, [44, 246, 205, 301]),
  n('Tambahkan judul yang menarik', '', 'hhu', 'EditText', true, [44, 557, 1036, 608]),
  n(description, '', 'hhq', 'EditText', true, [44, 664, 1036, 1080]),
  n('Posting', '', 'tr0', 'Button', true, [835, 118, 1036, 206]), // keyboard-time duplicate (top): never pressed
  n('Draf', '', 'gra', 'Button', true, [33, 2105, 529, 2168]),
  n('Posting', '', 'tr0', 'Button', true, [551, 2105, 1047, 2168]),
];
// Video post screen (live 17 Dec): one description field, cover labelled "Edit sampul", location chips never tapped.
const videoPost = (description: string) => [
  n('', '@2131823663', 'c06', 'Button', true, [17, 102, 139, 223]),
  n('Pratinjau', '', 't3k', 'Button', true, [855, 102, 1080, 223]),
  n(description, '', 'hhq', 'EditText', true, [44, 246, 662, 675]),
  n('', '@2131823500', 'l24', 'ImageView', true, [706, 246, 1036, 686]),
  n('Edit sampul', '', 'e8y', 'TextView', false, [728, 592, 1014, 664]),
  n('Tagar', '', 'bju', 'Button', true, [44, 719, 242, 807]),
  n('Lokasi', '', 'zyf', 'TextView', false, [122, 919, 246, 971]),
  n('Semua orang dapat melihat posting ini', '', 'zyf', 'TextView', false, [122, 1172, 879, 1224]),
  n('Draf', '', 'gra', 'Button', true, [33, 2105, 529, 2168]),
  n('Posting', '', 'tr0', 'Button', true, [551, 2105, 1047, 2168]),
];
const switcher = (rows: string[], active: string) => [
  n('Beralih akun', 'Beralih akun', 'py0', 'TextView', false, [400, 738, 681, 799]),
  n('', 'Tutup', '', 'Button', true, [948, 708, 1058, 829]),
  ...rows.flatMap((u, i) => [
    n('', u, 'ltp', 'Button', true, [0, 862 + i * 198, 1080, 1060 + i * 198], u === active),
    n(u, '', 'nfj', 'TextView', false, [231, 934 + i * 198, 231 + u.length * 22, 989 + i * 198], u === active),
  ]),
  n('', 'Tambah akun', 'ltp', 'Button', true, [0, 862 + rows.length * 198, 1080, 2168]),
  n('Tambah akun', '', 'nfj', 'TextView', false, [231, 934 + rows.length * 198, 508, 2168]),
];

// ── screen classification (the camera layer stays in picker dumps) ──
assert.strictEqual(classifyTikTokPostScreen(profile('alpha.one', emptyGrid)), 'OWN_PROFILE');
assert.strictEqual(classifyTikTokPostScreen(camera), 'CAMERA');
assert.strictEqual(classifyTikTokPostScreen([...camera, ...pickerTop('Terbaru')]), 'PICKER');
assert.strictEqual(classifyTikTokPostScreen([...camera, ...pickerTop('Terbaru'), ...albums]), 'ALBUMS');
assert.strictEqual(classifyTikTokPostScreen(editor('dreamcore')), 'EDITOR');
assert.strictEqual(classifyTikTokPostScreen(postScreen('Buat deskripsi yang panjang')), 'POST');
assert.strictEqual(classifyTikTokPostScreen(switcher(['alpha.one', 'beta_two'], 'alpha.one')), 'SWITCHER');
assert.deepStrictEqual(albumRows(albums).map((a) => [a.name.text, a.count]), [['Terbaru', 1919], ['RockBase', 1], ['WhatsApp Images', 1099]]);

// ── "Story Anda" publishes at once: any tap on its box (including the clipped lower part) is refused ──
const ed = editor('Tambah suara');
assert.throws(() => guardStory(ed, 283, 2144), /Story Anda/);
assert.throws(() => guardStory(ed, 300, 2230), /Story Anda/);
assert.doesNotThrow(() => guardStory(ed, 796, 2144)); // Berikutnya
assert.doesNotThrow(() => guardStory(ed, 709, 256)); // remove-song ✕

// ── description field = the tall EditText (not the title) ──
assert.strictEqual(descriptionField(postScreen('x'))!.bounds.y1, 664);

// ── switcher: tap the username text of exactly one row, never "Tambah akun" ──
const sheet = switcher(['alpha.one', 'beta_two', 'gamma.3'], 'alpha.one');
const point = switcherRowPoint(sheet, 'beta_two')!;
assert.ok(point.y > 1060 && point.y < 1258 && point.x < 600, 'center of beta_two text, inside its row');
assert.strictEqual(switcherRowPoint(sheet, 'not.there'), null);
assert.throws(() => switcherRowPoint([...sheet, n('beta_two', '', 'nfj', 'TextView', false, [231, 1140, 400, 1180])], 'beta_two'), /exactly once/);

// ── profile grid ──
assert.strictEqual(readGrid(profile('a', emptyGrid), 2400), 0);
const tile = (y: number) => n('0', '', 'tv_play_count', 'TextView', false, [20, y, 120, y + 40]);
assert.strictEqual(readGrid(profile('a', [tile(1200)]), 2400), 1);
assert.strictEqual(readGrid(profile('a', [tile(1200), tile(2100)]), 2400), null, 'a grid reaching the bottom cannot be counted');

// ── optional sheets: only whitelisted titles, only their close button ──
const phoneSheet = [
  n('', 'Tutup', '', 'Button', true, [948, 504, 1058, 625]),
  n('Tambah nomor telepon', '', 'r9x', 'TextView', false, [88, 636, 992, 724]),
  n('Nomor telepon', '', '', 'EditText', true, [401, 1034, 931, 1089]),
  n('Lanjutkan', '', 'lg8', 'Button', true, [88, 1327, 992, 1459]),
];
assert.strictEqual(optionalSheetClose(phoneSheet)!.center.x, 1003);
assert.strictEqual(optionalSheetClose([n('Verifikasi akun', '', '', 'TextView', false, [88, 636, 992, 724]), phoneSheet[0]]), null);

// ── prompts after posting: refuse / close only, exact wording ──
const contactsPrompt = [
  n('', 'Dialog', 'visual_area', 'FrameLayout', false, [155, 841, 925, 1531]),
  n('Untuk terhubung dengan orang yang Anda kenal di TikTok, izinkan akses ke kontak Anda di pengaturan perangkat.', '', 'feq', 'TextView', false, [210, 907, 859, 1212]),
  n('Buka pengaturan', '', '', 'Button', true, [155, 1268, 925, 1399]),
  n('Jangan izinkan', '', '', 'Button', true, [155, 1400, 925, 1531]),
];
assert.deepStrictEqual([promptDismissal(contactsPrompt)!.node.text, promptDismissal(contactsPrompt)!.system], ['Jangan izinkan', false]);
const M = (id: string, text: string, clickable: boolean, b: [number, number, number, number]): UiNode =>
  ({ ...n(text, '', '', 'Button', clickable, b), resourceId: `com.lbe.security.miui:id/${id}` });
const shortcut = [M('permission_group_title', 'tambah pintasan ke Layar utama', false, [177, 1841, 903, 1908]),
  M('button2', 'Tolak (4)', true, [80, 2050, 520, 2168]), M('button1', 'Izinkan', true, [559, 2050, 1000, 2168])];
assert.deepStrictEqual([promptDismissal(shortcut)!.node.text, promptDismissal(shortcut)!.system], ['Tolak (4)', true]);
assert.strictEqual(promptDismissal([M('permission_group_title', 'akses lokasi', false, [177, 1841, 903, 1908]), shortcut[1]]), null, 'other permissions are not answered');
assert.strictEqual(promptDismissal(profile('a', emptyGrid)), null);
const publicDialog = [
  n('Posting video secara publik?', '', 'zyf', 'TextView', false, [210, 792, 870, 930]),
  n('Akun Anda ditetapkan menjadi publik dan video publik Anda akan terlihat oleh semua orang.', '', 'feq', 'TextView', false, [210, 963, 859, 1327]),
  n('Posting Sekarang', '', '', 'Button', true, [155, 1383, 925, 1514]),
  n('Batalkan', '', '', 'Button', true, [155, 1515, 925, 1646]),
];
assert.strictEqual(publicPostConfirm(publicDialog)!.text, 'Posting Sekarang');
assert.strictEqual(publicPostConfirm(contactsPrompt), null);
assert.strictEqual(promptDismissal(publicDialog), null, 'the publish confirmation is never refused or closed as a prompt');
// Terms-update notice (live dump HP-7D73 48.2.3, 18 Dec): owner-approved single OK inside the dialog only.
const termsNotice = [
  n('', '', '', 'FrameLayout', true, [0, 0, 1080, 2460]),
  n('', 'Dialog', 'visual_area', 'FrameLayout', false, [155, 912, 925, 1522]),
  n('\u200bUpdates to our Terms ', '', '', 'TextView', true, [205, 978, 875, 1047]),
  n("\u200bOn 14 January 2027 we're updating our \u200eTerms of Service and \u200ePrivacy Policy", '', '', 'TextView', true, [205, 1080, 875, 1340]),
  n('OK', '', '', 'Button', true, [155, 1391, 925, 1522]),
];
assert.deepStrictEqual([promptDismissal(termsNotice)!.node.text, promptDismissal(termsNotice)!.what], ['OK', 'terms update notice (owner-approved OK)']);
assert.strictEqual(promptDismissal([...termsNotice, n('Decline', '', '', 'Button', true, [155, 1300, 925, 1390])]), null, 'a second choice in the dialog: nothing pressed');
assert.strictEqual(promptDismissal([termsNotice[0], termsNotice[2], termsNotice[4]]), null, 'no dialog container: nothing pressed');
assert.strictEqual(promptDismissal([termsNotice[1], n('Updates to our Privacy Policy', '', '', 'TextView', true, [205, 978, 875, 1047]), termsNotice[4]]), null, 'other titles are not acknowledged');
// "Viewer history turned on" sheet (layout from a live screenshot, 18 Dec): ✕ only, never the switch or Save.
const viewerSheet = [
  n('', 'Close', '', 'ImageView', true, [920, 540, 1020, 640]),
  n('Viewer history turned on', '', '', 'TextView', false, [250, 1080, 830, 1270]),
  n('Viewer history', '', '', 'TextView', false, [80, 1860, 400, 1920]),
  n('', '', '', 'Switch', true, [900, 1850, 1000, 1930]),
  n('Save', '', '', 'Button', true, [80, 2040, 1000, 2160]),
];
assert.deepStrictEqual([promptDismissal(viewerSheet)!.what, promptDismissal(viewerSheet)!.node.contentDesc], ['viewer history sheet', 'Close']);
assert.strictEqual(promptDismissal(viewerSheet.slice(1)), null, 'no ✕: nothing pressed (never the switch or Save)');
// English contacts prompt (HP-7D73 48.2.3, 18 Dec, over the feed after a switch): "Don't allow" only, never OK.
const contactsEn = [
  n('', 'Dialog', 'visual_area', 'FrameLayout', false, [155, 900, 925, 1500]),
  n('TikTok is more fun with friends. By syncing your phone contacts, you can find and get discovered by people you know.', '', 'feq', 'TextView', false, [205, 950, 875, 1250]),
  n('Don\u2019t allow', '', '', 'Button', true, [155, 1370, 540, 1500]),
  n('OK', '', '', 'Button', true, [540, 1370, 925, 1500]),
];
assert.deepStrictEqual([promptDismissal(contactsEn)!.node.text, promptDismissal(contactsEn)!.what], ['Don\u2019t allow', 'contacts prompt']);
// "Link email" prompt (frames HP-7D73 48.2.3, 18 Dec): Not now only, never OK.
const linkEmail = [
  n('Link email', '', '', 'TextView', false, [260, 560, 820, 620]),
  n('Get discovered by people you may know and help make ads more relevant by linking your Android email addresses. Learn more', '', '', 'TextView', false, [220, 640, 860, 820]),
  n('Not now', '', '', 'Button', true, [220, 880, 540, 960]),
  n('OK', '', '', 'Button', true, [540, 880, 860, 960]),
];
assert.deepStrictEqual([promptDismissal(linkEmail)!.node.text, promptDismissal(linkEmail)!.what], ['Not now', 'link e-mail prompt']);
assert.strictEqual(promptDismissal([linkEmail[0], linkEmail[2], linkEmail[3]]), null, 'title without the e-mail text: nothing pressed');
// Empty description placeholders (48.0.4 Indonesian, 48.2.3 English live 18 Dec) vs typed text.
assert.ok(isDescriptionHint('Writing a long description can help get 3x more views on average.'));
assert.ok(isDescriptionHint('Tambahkan deskripsi...'));
assert.ok(!isDescriptionHint('Armany Grey.'), 'a real caption is never treated as a placeholder');
// E-mail updates opt-in over the For You feed (live dump 18 Dec): only the unlabeled ✕, never the primary.
const emailOptIn = [
  n('', '', 'touch_outside', 'View', true, [0, 0, 1080, 2168]),
  n('', '', 'u0b', 'FrameLayout', true, [44, 1173, 1036, 2168]),
  n('Dapatkan info terbaru melalui email Anda?', '', 'c5x', 'TextView', false, [161, 1558, 919, 1736]),
  n('Anda juga akan dikirimi konten yang sedang tren, buletin, promosi, pembaruan akun, dan banyak lagi.', '', 'c5s', 'TextView', false, [124, 1769, 955, 1907]),
  n('Dapatkan info terbaru', '', '', 'Button', true, [121, 2006, 959, 2149]),
  n('', '', 'ehu', 'FrameLayout', true, [893, 1173, 1036, 1316]),
];
assert.deepStrictEqual([promptDismissal(emailOptIn)!.what, promptDismissal(emailOptIn)!.node.center], ['e-mail updates prompt', { x: 965, y: 1245 }]);
assert.strictEqual(promptDismissal(emailOptIn.slice(0, 5)), null, 'without its close button nothing is pressed (never the primary)');
assert.strictEqual(promptDismissal([...emailOptIn, n('', '', 'zz1', 'ImageView', true, [900, 1330, 1030, 1450])]), null, 'two candidates: nothing pressed');

// ── resume card ("Lanjut mengedit postingan ini?"): a wide red pill in the top band ──
const frame = (pill: { y: number; x1: number; x2: number } | null) => {
  const width = 1080, height = 2400, rgba = Buffer.alloc(width * height * 4, 255);
  const paint = (x1: number, x2: number, y1: number, y2: number) => {
    for (let y = y1; y < y2; y++) for (let x = x1; x < x2; x++) { const i = (y * width + x) * 4; rgba[i] = 254; rgba[i + 1] = 44; rgba[i + 2] = 85; }
  };
  paint(598, 672, 310, 350); // "9+" badge on a normal profile
  if (pill) paint(pill.x1, pill.x2, pill.y, pill.y + 70);
  return { width, height, rgba };
};
assert.strictEqual(resumeBannerRow(frame(null)), null);
assert.ok(resumeBannerRow(frame({ y: 250, x1: 634, x2: 1024 })) !== null);

// ── adapter: Posting is refused without approval and pressed once, bottom button only ──
class FakeTransport implements TikTokUiTransport {
  readonly userId = 0;
  taps: [number, number][] = [];
  screen: UiNode[] = postScreen('Armany Grey');
  async launch() {} async forceStop() {} async warmRelaunch() {}
  async focused(): Promise<{ user: number; pkg: string } | null> { return { user: 0, pkg: 'com.ss.android.ugc.trill' }; }
  /** Screens shown after each tap (in order); the last one stays. */
  next: UiNode[][] = [];
  async dump() { if (!this.screen.length) throw new UiDumpUnavailableError('could not get idle state'); return this.screen; }
  async tap(x: number, y: number) { this.taps.push([x, y]); if (this.next.length) this.screen = this.next.shift()!; }
  async swipe() {} async back() {} async key() {} async sendText() {}
  async keyboardShown() { return false; }
  async screenSize() { return { width: 1080, height: 2400 }; }
  async screenshot() { return Buffer.from('\x89PNG'); }
  async screenRaw() { return frame(null); }
  async ensureGalleryAccess() { return []; }
  async packageName() { return 'com.ss.android.ugc.trill'; }
}
(async () => {
  // The stalled gallery looks identical to CAMERA in XML. Back leaves the spinner over the profile.
  const stalled = frame(null);
  for (let x = 440; x <= 640; x++) {
    const rgb = x >= 510 && x <= 534 ? [254, 44, 85] : x >= 542 && x <= 569 ? [37, 244, 238] : [54, 58, 65];
    stalled.rgba.set(rgb, (1139 * stalled.width + x) * 4);
  }
  // Same loader with the dots swapped (live evidence 18 Dec, row 1139: x522 cyan, x555 pink).
  const swapped = frame(null);
  for (let x = 440; x <= 640; x++) {
    const rgb = x >= 510 && x <= 534 ? [37, 244, 238] : x >= 542 && x <= 569 ? [254, 44, 85] : [54, 58, 65];
    swapped.rgba.set(rgb, (1139 * swapped.width + x) * 4);
  }
  assert.ok(gallerySpinner(stalled) && gallerySpinner(swapped), 'both dot phases are the loader');
  const lone = frame(null);
  for (let x = 440; x <= 640; x++) lone.rgba.set(x >= 510 && x <= 534 ? [37, 244, 238] : [54, 58, 65], (1139 * lone.width + x) * 4);
  assert.ok(!gallerySpinner(lone), 'one dot only: not the loader');
  class StalledGallery extends FakeTransport {
    screen = profile('alpha.one', emptyGrid);
    backs = 0; restarts = 0; overlay = true; after = 'alpha.one'; stuck = false;
    async screenRaw() { return this.overlay && (this.backs > 0 || this.screen === camera) ? stalled : frame(null); }
    async tap(x: number, y: number) {
      await super.tap(x, y);
      if (this.screen !== camera) this.screen = camera;
      else if (this.restarts && !this.stuck) this.screen = [...camera, ...pickerTop('Terbaru')];
    }
    async back() { this.backs++; this.screen = profile('alpha.one', emptyGrid); }
    // Live 18 Dec: a warm relaunch kept the loader; only a cold start (force-stop + launch) clears it.
    warm = 0;
    async warmRelaunch() { this.warm++; }
    async forceStop() { this.restarts++; this.overlay = false; this.screen = profile(this.after, emptyGrid); }
  }
  const stalledGallery = new StalledGallery();
  await new TikTokPostAdapter(stalledGallery, 1).openCreatePost('alpha.one');
  assert.strictEqual(classifyTikTokPostScreen(stalledGallery.screen), 'PICKER');
  assert.deepStrictEqual([stalledGallery.backs, stalledGallery.restarts, stalledGallery.warm], [1, 1, 0]);
  const changed = new StalledGallery(); changed.after = 'beta_two';
  await assert.rejects(new TikTokPostAdapter(changed, 1).openCreatePost('alpha.one'), /profile changed/);
  assert.strictEqual(changed.taps.filter(([x]) => x === 540).length, 1, 'no second Create on a different account');
  const unknown = new StalledGallery(); unknown.overlay = false;
  await assert.rejects(new TikTokPostAdapter(unknown, 1).openCreatePost('alpha.one'), /gallery did not open/);
  assert.deepStrictEqual([unknown.backs, unknown.restarts], [0, 0]);
  const twice = new StalledGallery(); twice.stuck = true;
  await assert.rejects(new TikTokPostAdapter(twice, 1).openCreatePost('alpha.one'), /gallery did not open/);
  assert.deepStrictEqual([twice.backs, twice.restarts], [1, 1]);
  console.log('PASS TikTok pre-selection gallery recovery: same profile only, bounded, unknown overlay refused');
  const fake = new FakeTransport();
  const adapter = new TikTokPostAdapter(fake, 1);
  const prior = process.env.ANDROID_PUBLISH_APPROVED;
  process.env.ANDROID_PUBLISH_APPROVED = 'false';
  await assert.rejects(adapter.pressShare(), InstagramPublishNotApprovedError);
  assert.strictEqual(fake.taps.length, 0);
  process.env.ANDROID_PUBLISH_APPROVED = 'true';
  await adapter.pressShare();
  assert.deepStrictEqual(fake.taps, [[799, 2137]], 'exactly one tap, on the bottom Posting button');
  // Song still loading ("Loading..." pill without an X, live 18 Dec): wait, then remove it once it shows.
  class LoadingSong extends FakeTransport {
    dumps = 0;
    async dump() {
      this.dumps++;
      if (this.screen === loading && this.dumps >= 3) this.screen = editor('Negoro Angin');
      return super.dump();
    }
  }
  const loading = editor('Loading...').filter((x) => !/(e99|e9_)$/.test(x.resourceId));
  const song = new LoadingSong(); song.screen = loading; song.next = [editor('Tambah suara'), postScreen('')];
  // Gets past the song (and Next) to the description; this fake has no keyboard, so typing stops there.
  await assert.rejects(new TikTokPostAdapter(song, 1).enterCaption('Armany Grey'), /Keyboard did not open/);
  assert.deepStrictEqual(song.taps[0], [709, 257], 'the X is pressed only after the song finished loading');
  const stuck = new FakeTransport(); stuck.screen = loading;
  await assert.rejects(new TikTokPostAdapter(stuck, 1).enterCaption('Armany Grey'), /remove-song button/);
  assert.strictEqual(stuck.taps.length, 0, 'never loads: nothing tapped');
  fake.screen = editor('Tambah suara');
  await assert.rejects(adapter.pressShare(), /Posting was not pressed/);
  assert.strictEqual(fake.taps.length, 1);
  // First public post: Posting, then "Posting Sekarang" exactly once; never "Batalkan".
  const first = new FakeTransport();
  first.next = [publicDialog, profile('a', emptyGrid)];
  await new TikTokPostAdapter(first, 1).pressShare();
  assert.deepStrictEqual(first.taps, [[799, 2137], [540, 1449]]);
  if (prior === undefined) delete process.env.ANDROID_PUBLISH_APPROVED; else process.env.ANDROID_PUBLISH_APPROVED = prior;

  const prepared = await new TikTokPostAdapter(Object.assign(new FakeTransport(), { screen: postScreen('Armany Grey\n#marmer ') }), 1)
    .verifyPreparedState({ caption: 'Armany Grey\n#marmer' });
  assert.ok(prepared.ok, prepared.detail);
  const wrong = await new TikTokPostAdapter(Object.assign(new FakeTransport(), { screen: postScreen('Other text') }), 1)
    .verifyPreparedState({ caption: 'Armany Grey' });
  assert.ok(!wrong.ok);
  // ── video ──
  assert.strictEqual(classifyTikTokPostScreen(videoPost('Golden')), 'POST');
  const videoReady = await new TikTokPostAdapter(Object.assign(new FakeTransport(), { screen: videoPost('Golden\n#batualam ') }), 1)
    .verifyPreparedState({ caption: 'Golden\n#batualam' });
  assert.ok(videoReady.ok && /one video/.test(videoReady.detail), videoReady.detail);
  assert.strictEqual(await new TikTokPostAdapter(Object.assign(new FakeTransport(), { screen: videoPost('Golden') }), 1).reachPublishBoundary(), 'direct');
  await assert.rejects(new TikTokPostAdapter(new FakeTransport(), 1).selectStagedImage('/sdcard/Pictures/RockBase/a.mov'), /one video \(MP4\)/);
  const reel = new FakeTransport(); reel.screen = videoPost('Golden');
  process.env.ANDROID_PUBLISH_APPROVED = 'false';
  await assert.rejects(new TikTokPostAdapter(reel, 1).pressReelShare('direct_only'), InstagramPublishNotApprovedError);
  assert.strictEqual(reel.taps.length, 0);
  process.env.ANDROID_PUBLISH_APPROVED = 'true';
  reel.next = [profile('alpha.one', emptyGrid)];
  await new TikTokPostAdapter(reel, 1).pressReelShare('direct_only');
  assert.deepStrictEqual(reel.taps, [[799, 2137]], 'video: one press on the bottom Posting button');
  // Activity change: the focused window is empty for a moment; the press waits for TikTok instead of failing.
  class Flicker extends FakeTransport { gaps = 1; async focused() { return this.gaps-- > 0 ? null : super.focused(); } }
  const flicker = new Flicker(); flicker.next = [profile('alpha.one', emptyGrid)];
  await new TikTokPostAdapter(flicker, 1).pressShare();
  assert.deepStrictEqual(flicker.taps, [[799, 2137]]);
  const gone = new Flicker(); gone.gaps = 9;
  await assert.rejects(new TikTokPostAdapter(gone, 1).pressShare(), /not in the foreground/);
  assert.strictEqual(gone.taps.length, 0, 'another app in front: nothing pressed');
  if (prior === undefined) delete process.env.ANDROID_PUBLISH_APPROVED; else process.env.ANDROID_PUBLISH_APPROVED = prior;
  // Unshared video: post screen -> editor -> gallery (video Back lands there) -> camera -> profile.
  class Composer extends FakeTransport {
    steps: UiNode[][]; i = 0;
    constructor(end: string) { super(); this.steps = [videoPost('Golden'), editor('Tambah suara'), [...camera, ...pickerTop('RockBase')], camera, profile(end, emptyGrid)]; this.screen = this.steps[0]; }
    async back() { this.screen = this.steps[++this.i]; }
    async tap(x: number, y: number) { this.taps.push([x, y]); this.screen = this.steps[++this.i]; }
  }
  const leave = new Composer('alpha.one');
  assert.strictEqual(await new TikTokPostAdapter(leave, 1).abandonUnsharedReel('@alpha.one'), true);
  assert.deepStrictEqual(leave.taps, [[80, 163], [94, 408]], 'gallery Tutup, then camera Tutup; never Draf or Posting');
  assert.strictEqual(await new TikTokPostAdapter(new Composer('beta_two'), 1).abandonUnsharedReel('alpha.one'), false);
  // Start of a job: profile undumpable (endless animation) -> one cold restart, then the profile.
  class Frozen extends FakeTransport {
    stops = 0; keepFrozen = false; screen: UiNode[] = [];
    async forceStop() { this.stops++; }
    async launch() { if (this.stops && !this.keepFrozen) this.screen = profile('alpha.one', emptyGrid); }
  }
  const frozen = new Frozen();
  await new TikTokPostAdapter(frozen, 1).ensureInstagramForeground();
  assert.strictEqual(frozen.stops, 1);
  const still = new Frozen(); still.keepFrozen = true;
  await assert.rejects(new TikTokPostAdapter(still, 1).ensureInstagramForeground(), /could not be read/);
  assert.strictEqual(still.stops, 1, 'restarted once only');
  // Job start on the feed with the e-mail opt-in on top: ✕ once, then the profile.
  const feedPrompt = new FakeTransport(); feedPrompt.screen = emailOptIn; feedPrompt.next = [profile('alpha.one', emptyGrid)];
  assert.strictEqual(await new TikTokPostAdapter(feedPrompt, 1).readActiveUsername(), 'alpha.one');
  assert.deepStrictEqual(feedPrompt.taps, [[965, 1245]], 'e-mail prompt closed with its ✕ only');
  console.log('PASS TikTok video: post screen, direct surface, approved single press, focus gap, discard to the same profile, one cold restart');
  console.log('PASS android-tiktok-post: screens, album, Story guard, switcher point, grid, optional sheet, resume card, prompts, public confirm, single Posting');
})().catch((error) => { console.error(error); process.exit(1); });
