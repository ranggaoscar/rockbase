/**
 * Instagram UI strings per app language, observed on real devices only.
 *
 *  - en: Instagram 447 on the English test AVD (fixtures/instagram-447)
 *  - id: Instagram 458 on the Indonesian Redmi Note 9 Pro (fixtures/instagram-458)
 *
 * Resource-ids stay the primary anchor; these strings only confirm which control a node is when
 * Instagram reuses an id (e.g. the creation sheet rows carry no id at all). Never add a string here
 * that was not seen in a real `uiautomator dump`.
 */
export const IG_TEXT = {
  home: ['Home', 'Beranda'],
  profile: ['Profile', 'Profil'],
  createNewPost: ['Create new post', 'Buat postingan baru'],
  newPost: ['New post', 'Postingan baru'],
  next: ['Next', 'Selanjutnya'],
  share: ['Share', 'Bagikan'],
  back: ['Back', 'Kembali'],
  captionDone: ['Done', 'Selesai'],
  sharingPostsSheet: ['Sharing posts', 'Membagikan postingan'],
  sheetOk: ['OK', 'Oke'],
  /** Primary button of the "leave and lose this draft?" dialog in the 458 editor. */
  discardDraft: ['Mulai dari awal', 'Start over'],
  captionPlaceholder: ['Add a caption…', 'Add a caption...', 'Tambahkan keterangan…', 'Tambahkan keterangan...'],
} as const;

export const isOneOf = (value: string | undefined | null, list: readonly string[]) =>
  value !== undefined && value !== null && list.includes(value.trim());

/** Gallery tile selection prefix. Note: "Batal dipilih" (unselected) must not count as "Dipilih". */
export function tileSelected(desc: string): boolean {
  const d = desc.trim();
  return d.startsWith('Selected') || d.startsWith('Dipilih');
}

const MONTHS_EN = ['january', 'february', 'march', 'april', 'may', 'june', 'july',
  'august', 'september', 'october', 'november', 'december'];
const MONTHS_ID = ['januari', 'februari', 'maret', 'april', 'mei', 'juni', 'juli',
  'agustus', 'september', 'oktober', 'november', 'desember'];

/** Minutes since epoch (UTC arithmetic only: both sides come from the same device clock display). */
export function toMinutes(year: number, month: number, day: number, hour: number, minute: number): number {
  return Math.floor(Date.UTC(year, month - 1, day, hour, minute) / 60000);
}

const MONTHS = new Map<string, number>();
MONTHS_EN.forEach((m, i) => MONTHS.set(m, i + 1));
MONTHS_ID.forEach((m, i) => { if (!MONTHS.has(m)) MONTHS.set(m, i + 1); });
const monthOf = (name: string) => MONTHS.get(name.toLowerCase()) ?? 0;

/**
 * Parse the date Instagram prints on a gallery tile:
 *   en  "Unselected Photo thumbnail created on September 28, 2026 3:45 PM"
 *   id  "Dipilih Gambar mini foto dibuat pada 15 Desember 2026 9:13"   (24-hour clock)
 *   en string over an id-ID clock (HP-1, 19 Dec): "Selected Video thumbnail created on 19 Desember 2026 8:05"
 * Returns minutes since epoch, or null when the description is not a dated tile.
 */
export function parseTileCreatedAt(desc: string): number | null {
  const en = /created on\s+([A-Za-z]+)\s+(\d{1,2}),\s*(\d{4})\s+(\d{1,2}):(\d{2})\s*(AM|PM)/i.exec(desc);
  if (en) {
    const month = monthOf(en[1]);
    if (!month) return null;
    let hour = Number(en[4]) % 12;
    if (en[6].toUpperCase() === 'PM') hour += 12;
    return toMinutes(Number(en[3]), month, Number(en[2]), hour, Number(en[5]));
  }
  const dayFirst = /(?:created on|dibuat pada)\s+(\d{1,2})\s+([A-Za-z]+)\s+(\d{4})\s+(\d{1,2})[:.](\d{2})/i.exec(desc);
  if (dayFirst) {
    const month = monthOf(dayFirst[2]);
    const hour = Number(dayFirst[4]);
    if (!month || hour > 23) return null;
    return toMinutes(Number(dayFirst[3]), month, Number(dayFirst[1]), hour, Number(dayFirst[5]));
  }
  const monthFirst = /(?:created on|dibuat pada)\s+([A-Za-z]+)\s+(\d{1,2}),?\s*(\d{4})\s+(\d{1,2})[:.](\d{2})(?:\s*(AM|PM))?/i.exec(desc);
  if (monthFirst) {
    const month = monthOf(monthFirst[1]);
    if (!month) return null;
    let hour = Number(monthFirst[4]);
    if (monthFirst[6]) { hour %= 12; if (monthFirst[6].toUpperCase() === 'PM') hour += 12; }
    if (hour > 23) return null;
    return toMinutes(Number(monthFirst[3]), month, Number(monthFirst[2]), hour, Number(monthFirst[5]));
  }
  return null;
}

/**
 * Parse the profile post counter ("43", "1.234", "1,234", "12,5 rb", "1.2K"). Abbreviated values are
 * approximate by nature, so callers must only compare counts below 10 000 (exact rendering).
 */
export function parsePostCount(value: string | undefined | null): number | null {
  const v = (value || '').trim().toLowerCase();
  if (!v) return null;
  if (/^\d{1,3}([.,]\d{3})*$/.test(v)) return Number(v.replace(/[.,]/g, ''));
  return null;
}
