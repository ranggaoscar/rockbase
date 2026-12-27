import type { AtlasMetric, GscReport, MetricRow } from '@/components/seo/gscApi'
import type { CompetitorReport } from '@/lib/competitors'

export interface Evidence {
  name: string
  url: string
  title: string
  description: string
  headings: string[]
  observed: string
  changes: string[]
  scan?: string
  id?: string
  links?: number
  canonical?: string
  editorial?: boolean
}
export type Metrics = Pick<MetricRow, 'clicks' | 'impressions'> & { position?: number }
export type Dimension = 'pages' | 'countries' | 'devices' | 'appearance' | 'dates'
export const dimensionNames: Record<Dimension, string> = {
  pages: 'Halaman',
  countries: 'Negara',
  devices: 'Perangkat',
  appearance: 'Tampilan penelusuran',
  dates: 'Tanggal',
}
export type DimensionRow = Metrics & { label: string; previous: Metrics | null }
export type FileInfo = {
  format: 'CSV' | 'ZIP' | 'XLSX' | 'Contoh'
  currentLabel: string
  previousLabel: string
  tables: Partial<Record<Dimension, DimensionRow[]>>
  filters: string[]
  notes: string[]
}
export type Snapshot = {
  version: 1
  file?: FileInfo
  property: string
  periods: GscReport['periods']
  syncedAt: string
  lastDate?: string | null
  total: Metrics | null
  queries: Array<Metrics & { query: string; previous: Metrics | null }>
  atlas?: GscReport['atlas']
  limited: boolean
  references?: Evidence[]
  campaign?: { name: string; selected: string[]; own: string; others: string; review: string }
}

export interface Point {
  k: string
  label: string
  i: number
  c: number
  p?: number
  delta: number | null
  prev?: Metrics | null
  g: number
  kind: string
  ai: boolean
}

export const groups = {
  seo: ['Komersial', 'Produk & umum', 'Edukasi'],
  ai: ['Layanan & lainnya', 'Katalog', 'Artikel'],
}
export const colors = ['#59e8cf', '#6caeff', '#be99ff']
export const fmt = (n?: number | null, digits = 0) =>
  n == null ? '—' : n.toLocaleString('id-ID', { minimumFractionDigits: digits, maximumFractionDigits: digits })
export const ctr = (r: Metrics | null | undefined) =>
  r?.impressions ? fmt((r.clicks * 100) / r.impressions, 2) + '%' : '—'
export const term = (s: string) =>
  s
    .normalize('NFKC')
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .trim()
export function domain(value: string) {
  try {
    return new URL(value).hostname.replace(/^www\./, '')
  } catch {
    return ''
  }
}
export function link(value: string) {
  try {
    const u = new URL(value)
    if (['https:', 'http:'].includes(u.protocol) && !u.username && !u.password) return u.href
  } catch {}
  return undefined
}
export function siteBrand(url: string) {
  return domain(url).split('.')[0] || ''
}
export const matches = (s: string, names: string[]) =>
  names.some((n) => n && (' ' + term(s) + ' ').includes(' ' + n + ' '))
export function aliases(s: string) {
  return [...new Set(s.split(',').map(term).filter(Boolean))]
}
export function intent(q: string) {
  if (
    /\b(harga|supplier|toko|gudang|jual|beli|pesan|sewa|rental|promo|distributor|terdekat|near me|katalog|layanan|agen|jasa|buy|pricing|price|cost|order|quote|supplier|vendor|dealer|booking|importir|imp[o]rt?|jakarta|bali|bandung|surabaya|semarang|yogyakarta|medan|makassar|denpasar|tangerang|bekasi|depok|bogor|malang|banten)\b/u.test(
      q,
    )
  )
    return 0
  if (
    /\b(apa|apakah|kenapa|mengapa|berapa|adalah|cara|tutorial|panduan|contoh|jenis|tips|beda|perbedaan|warna|arti|artinya|what|who|how|why|guide|vs|comparison|review|bandingkan|perbandingan|kelebihan|kekurangan)\b/u.test(
      q,
    )
  )
    return 2
  return 1
}
export function urlGroup(k: string) {
  const path = new URL(k).pathname
  return /\/(artikel|blog|post[s]?|articles?|news|guides?|resources?)\//i.test(path)
    ? 2
    : /\/(material[s]?|produk|product[s]?|catalog|shop|collection[s]?)\//i.test(path)
      ? 1
      : 0
}
export function urlLabel(k: string) {
  const u = new URL(k)
  return (u.pathname.replace(/\/$/, '').split('/').pop()?.replace(/[-_]/g, ' ') || 'Beranda') + u.search
}
export function snapshot(r: GscReport): Snapshot {
  return {
    version: 1,
    property: r.mapping.property,
    periods: r.periods,
    syncedAt: r.syncedAt,
    lastDate: r.freshness?.lastReturnedDate,
    total: r.totals.current,
    queries: r.queryPerformance ?? [],
    atlas: r.atlas,
    limited: !!(r.coverage?.queryPerformance?.truncated || r.coverage?.keywordOpportunities?.truncated),
  }
}
export function makePoints(
  data: Snapshot,
  ai: boolean,
  own: string[],
  others: string[],
  review: string[],
): Point[] {
  if (ai) {
    const prev = new Map(data.atlas?.ai?.previous.map((x) => [x.keys[0], x]))
    return (data.atlas?.ai?.pages ?? [])
      .filter((x) => link(x.keys[0]))
      .map((x) => {
        const k = x.keys[0],
          prior = prev.get(k)
        return {
          k,
          label: urlLabel(k),
          i: x.impressions,
          c: x.clicks,
          g: urlGroup(k),
          kind: 'URL',
          ai,
          prev: prior,
          delta: prior ? x.impressions - prior.impressions : null,
        }
      })
  }
  return data.queries.map((x) => {
    const k = x.query,
      q = term(k)
    const kind = matches(q, own)
      ? 'Brand'
      : matches(q, others)
        ? 'Brand lain'
        : !q || review.includes(q) || /\b(?:https?|www)\b|\.\w+\b|\d{6,}/.test(k)
          ? 'Tinjau'
          : own.length
            ? 'Non-brand'
            : data.file
              ? 'Belum dipilah'
              : 'Tinjau'
    return {
      k,
      label: k,
      i: x.impressions,
      c: x.clicks,
      p: x.position,
      g: intent(q),
      kind,
      ai,
      delta: x.previous ? x.impressions - x.previous.impressions : null,
      prev: x.previous,
    }
  })
}
export function groupMetrics(rows: AtlasMetric[] = []) {
  const map = new Map<string, AtlasMetric[]>()
  for (const row of rows) {
    const key = row.keys[0]
    const group = map.get(key) ?? []
    group.push(row)
    map.set(key, group)
  }
  for (const group of map.values()) group.sort((a, b) => b.impressions - a.impressions)
  return map
}
export function evidence(r: CompetitorReport): Evidence[] {
  if (r.scan?.status !== 'completed') return []
  return (r.pages ?? [])
    .filter((p) => p.successful_html === true && link(p.url))
    .map((p) => ({
      name: r.competitor.name,
      url: p.url,
      title: p.title || '',
      description: p.description || '',
      headings: p.headings?.map((h) => h.text) ?? p.h1 ?? [],
      observed: p.observed_at || r.scan?.finished_at || '',
      scan: String(r.scan!.id),
      id: String(r.competitor.id),
      links: p.internal_links?.length,
      canonical: p.canonical || '',
      changes: r.findings
        .filter((f) => f.category === 'verified_change' && f.source_urls.includes(p.url))
        .flatMap((f) => Object.keys(f.changes || {})),
    }))
}
export function topic(e: Evidence, keyword: string) {
  const terms = term(keyword)
    .split(' ')
    .filter((t) => t.length > 1 && !/^(adalah|apa|itu|dan|yang|untuk|dari|di|the|what|is|of|and|for)$/.test(t))
  const body = ' ' + term([e.title, e.description, ...e.headings, new URL(e.url).pathname].join(' ')) + ' '
  return terms.length > 0 && terms.every((t) => body.includes(' ' + t + ' '))
}
export function hypothesis(r: Point) {
  if (r.ai)
    return r.i < 10
      ? 'Data URL ini masih tipis. Periksa satu periode lagi.'
      : r.c
        ? 'Ukur kunjungan dan tindakan di URL ini. Klik AI saja belum membuktikan konversi.'
        : 'Cek apakah halaman memberi alasan untuk membuka sumber, seperti tabel, foto asli, atau alat bantu.'
  if (r.kind !== 'Non-brand' && r.kind !== 'Belum dipilah')
    return 'Periksa klasifikasi merek dan maksud pencarian sebelum memilih keyword ini.'
  if (r.i < 10)
    return 'Kurang dari 10 tayangan. Validasi dengan periode lebih panjang sebelum menaikkan prioritas.'
  if (r.c > 0)
    return r.g === 0
      ? 'Cek langkah dari halaman tujuan ke permintaan penawaran atau pesanan. Bandingkan hasilnya per perangkat.'
      : 'Periksa tindakan setelah klik dan tautan ke produk yang relevan.'
  if (r.p == null)
    return 'Posisi tidak tersedia. Periksa tayangan, klik, dan maksud pencarian sebelum menentukan prioritas.'
  if (r.p < 4)
    return 'Posisi tinggi tanpa klik. Tinjau cuplikan, hasil gambar, peta, dan maksud pencarian sebelum mengganti judul.'
  if (r.p != null && r.p <= 20)
    return r.g === 2
      ? 'Bandingkan definisi, bukti dan contoh dengan halaman kompetitor. Uji pembuka di perangkat dengan tayangan terbesar.'
      : 'Periksa relevansi halaman tujuan, bukti penawaran, dan tautan internal sebelum membuat halaman baru.'
  return 'Periksa dulu kesesuaian topik dan jenis halaman dengan hasil pencarian.'
}
export function csv(rows: unknown[][]) {
  return (
    '\uFEFF' +
    rows
      .map((row) =>
        row
          .map((x) => {
            const value = String(x ?? '')
            return (
              '"' +
              (typeof x === 'string' && /^[\s\u0000-\u001f]*[=+@-]/.test(value) ? "'" : '') +
              value.replace(/"/g, '""') +
              '"'
            )
          })
          .join(','),
      )
      .join('\r\n')
  )
}
export function download(filename: string, data: string, type: string) {
  const a = document.createElement('a')
  a.href = URL.createObjectURL(new Blob([data], { type }))
  a.download = filename
  a.click()
  setTimeout(() => URL.revokeObjectURL(a.href), 3000)
}
