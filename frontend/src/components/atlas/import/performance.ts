import { check, ImportError, type Cell, type InputTable } from './files'
import {
  type Dimension,
  type FileInfo,
  type Metrics,
  type Snapshot,
  type DimensionRow,
  term,
  link,
  dimensionNames,
} from '../model'

type Kind = 'queries' | Dimension
type Measure = 'clicks' | 'impressions' | 'position'
type Columns = Partial<Record<Measure, number>>
const keys: Record<Kind, RegExp> = {
  queries:
    /^(?:top |search |top search )?(?:queries|query|keywords?|kueri|kata kunci|penelusuran)(?: teratas| populer| terpopuler| penelusuran)?$/,
  pages: /^(?:top )?(?:page|pages|url|landing page|halaman)(?: teratas| populer| terpopuler)?$/,
  dates: /^(?:dates?|day|tanggal|hari|date range|rentang tanggal)$/,
  countries: /^(?:top )?(?:country|countries|negara)(?: teratas)?$/,
  devices: /^(?:top )?(?:device|devices|perangkat)(?: teratas)?$/,
  appearance: /^(?:search appearances?|tampilan (?:penelusuran|pencarian)|tampilan di penelusuran)$/,
}
const patterns: Record<Measure, RegExp> = {
  clicks: /\b(?:(?:total|jumlah) )?(?:clicks?|klik)\b/i,
  impressions: /\b(?:(?:total|jumlah) )?(?:impressions?|tayangan|penayangan|impresi)\b/i,
  position: /\b(?:(?:average|avg\.?|rata[ -]rata) )?(?:position|posisi)(?: rata[ -]rata)?\b/i,
}
const nameOf = (k: Kind) => (k === 'queries' ? 'Kueri' : dimensionNames[k])
const txt = (value: Cell | undefined) => String(value ?? '').trim()
const error = 'Pilih ekspor Performa → Hasil penelusuran dengan kolom kueri, klik, dan tayangan.'
const past = /\b(previous|prior|before|sebelum(?:nya)?|terdahulu|lalu|periode b)\b/i

function columns(row: Cell[]) {
  const dimensions = row.flatMap((v, index) => {
    const kind = (Object.keys(keys) as Kind[]).find((k) => keys[k].test(term(txt(v))))
    return kind ? [{ kind, index }] : []
  })
  if (!dimensions.length) return
  const periods = new Map<string, Columns>()
  for (const [i, cell] of row.entries()) {
    const label = txt(cell)
    if (/\b(ctr|rkt|ratio|rasio|change|difference|perubahan|selisih|delta)\b|[Δ∆]/i.test(label)) continue
    const metric = (Object.keys(patterns) as Measure[]).find((k) => patterns[k].test(label))
    if (!metric) continue
    const suffix = label
      .replace(patterns[metric], '')
      .replace(/^[\s:_|–\-()]+|[\s:_|–\-()]+$/g, '')
      .replace(/\s+/g, ' ')
      .trim()
    const period = [...periods.keys()].find((k) => term(k) === term(suffix)) ?? suffix
    const pos = periods.get(period) ?? {}
    check(pos[metric] == null, 'Kolom ' + metric + ' berulang tanpa nama periode yang berbeda. ' + error)
    pos[metric] = i
    periods.set(period, pos)
  }
  if (!periods.size) return
  check(dimensions.length === 1, 'Gunakan satu dimensi per tabel. Ekspor kueri dan halaman di lembar terpisah.')
  const sets = [...periods]
  check(
    sets.length <= 2 && sets.every(([, m]) => m.clicks != null && m.impressions != null),
    'Kolom klik dan tayangan harus berpasangan untuk setiap periode. ' + error,
  )
  if (sets.length === 2 && past.test(sets[0][0]) && !past.test(sets[1][0])) sets.reverse()
  return { ...dimensions[0], current: sets[0], previous: sets[1] as (typeof sets)[number] | undefined }
}

function count(v: Cell | undefined) {
  if (typeof v === 'number') return Number.isSafeInteger(v) && v >= 0 ? v : undefined
  const str = txt(v)
  // These are integer counters. A grouped number must have complete three-digit groups.
  if (!/^(?:\d+|\d{1,3}([.,\u00a0\u202f ])\d{3}(?:\1\d{3})*|\d+[.,]0{1,2})$/.test(str)) return
  const n = Number(str.replace(/[.,]0{1,2}$/, '').replace(/[.,\u00a0\u202f ]/g, ''))
  return Number.isSafeInteger(n) ? n : undefined
}
function metric(row: Cell[], cols: Columns): Metrics | null {
  const clicks = count(row[cols.clicks!]),
    impressions = count(row[cols.impressions!])
  if (clicks == null || impressions == null) return null
  const pos = cols.position == null ? '' : txt(row[cols.position])
  if (!pos || /^(?:-|—|–|n\/a|null)$/i.test(pos)) return { clicks, impressions }
  if (!/^\d+(?:[.,]\d+)?$/.test(pos)) return null
  const position = Number(pos.replace(',', '.'))
  if (!Number.isFinite(position)) return null
  return position > 0 && impressions > 0 ? { clicks, impressions, position } : { clicks, impressions }
}
function dateValue(v: Cell) {
  if (typeof v === 'number' && v >= 20000 && v < 100000)
    return new Date((Math.floor(v) - 25569) * 86400000).toISOString().slice(0, 10)
  const s = txt(v)
  const iso = /^(\d{4})[-/](\d{1,2})[-/](\d{1,2})(?:T00:00:00.*)?$/.exec(s)
  return iso ? iso[1] + '-' + iso[2].padStart(2, '0') + '-' + iso[3].padStart(2, '0') : s
}
function detect(t: InputTable) {
  for (let i = 0; i < Math.min(12, t.rows.length); i++) {
    const found = columns(t.rows[i])
    if (found) return { ...found, start: i + 1 }
  }
}

export function performance(tables: InputTable[], format: FileInfo['format']): Snapshot {
  const info: FileInfo = { format, tables: {}, currentLabel: '', previousLabel: '', filters: [], notes: [] }
  const data: Snapshot = {
    version: 1,
    file: info,
    property: '',
    syncedAt: new Date().toISOString(),
    total: null,
    limited: false,
    queries: [],
    periods: { current: { startDate: '', endDate: '' }, previous: { startDate: '', endDate: '' } },
  }
  const used = new Set<Kind>()
  let criteria: string | undefined
  let unknown = 0
  for (const t of tables) {
    const first = term(txt(t.rows[0]?.[0]))
    if (/^(filters?|filter yang diterapkan|penyaring)$/.test(first)) {
      info.filters.push(
        ...t.rows
          .slice(1, 31)
          .map((r) => r.map(txt).filter(Boolean).join(' · ').slice(0, 500))
          .filter(Boolean),
      )
      continue
    }
    const header = detect(t)
    if (!header) {
      unknown++
      continue
    }
    const { kind, index, start, current, previous } = header
    check(
      !used.has(kind),
      'Ada lebih dari satu tabel ' +
        nameOf(kind) +
        '. Pilih satu ekspor GSC per impor agar periode tidak tercampur.',
    )
    used.add(kind)
    if (kind !== 'dates') {
      const signature = JSON.stringify([term(current[0]), term(previous?.[0] ?? '')])
      check(
        criteria === undefined || signature === criteria,
        'Periode antarlembar berbeda. Impor satu laporan GSC per sesi.',
      )
      criteria = signature
      info.currentLabel = current[0]
      info.previousLabel = previous?.[0] ?? ''
    }
    const seen = new Set<string>(),
      rows: DimensionRow[] = []
    const skipped: number[] = []
    let missingOld = 0
    for (let i = start; i < t.rows.length; i++) {
      const line = t.rows[i]
      if (!line.some((v) => txt(v))) continue
      const label = kind === 'dates' ? dateValue(line[index]) : txt(line[index])
      const values = metric(line, current[1])
      if (
        !label ||
        label.length > (kind === 'queries' ? 2048 : 8192) ||
        !values ||
        (kind === 'pages' && !link(label)) ||
        (line.length > t.rows[start - 1].length && line.slice(t.rows[start - 1].length).some((v) => txt(v)))
      ) {
        skipped.push(i + 1)
        continue
      }
      check(
        !seen.has(label),
        nameOf(kind) +
          ' memuat data ganda di baris ' +
          (i + 1) +
          '. Gunakan satu tabel tanpa penggabungan periode.',
      )
      seen.add(label)
      const before = previous ? metric(line, previous[1]) : null
      if (previous && !before) missingOld++
      rows.push({ ...values, label, previous: before })
    }
    const title = nameOf(kind)
    check(rows.length <= 50000, 'Batas 50.000 baris per tabel terlampaui.')
    if (skipped.length)
      info.notes.push(
        title +
          ' · ' +
          skipped.length +
          ' baris dilewati karena kolom atau angka tidak valid (baris ' +
          skipped.slice(0, 5).join(', ') +
          (skipped.length > 5 ? ', …' : '') +
          ').',
      )
    if (missingOld) info.notes.push(title + ' · ' + missingOld + ' baris tanpa metrik pembanding yang valid.')
    if (rows.length >= 1000 && kind !== 'dates')
      info.notes.push(
        title + ' · ' + rows.length + ' baris. Ekspor dari antarmuka Google bisa terpotong pada 1.000 baris.',
      )
    if (kind === 'queries') {
      data.queries = rows.map(({ label, ...r }) => ({ query: label, ...r }))
      if (rows.length && rows.some((r) => r.position == null))
        info.notes.push(
          'Sebagian atau seluruh posisi kueri tidak tersedia. Filter posisi hanya memakai nilai terukur.',
        )
    } else if (rows.length) info.tables[kind] = rows
    if (kind === 'dates' && previous && !info.previousLabel) {
      info.currentLabel = current[0]
      info.previousLabel = previous[0]
    }
  }
  if (!data.queries.length && !Object.keys(info.tables).length)
    throw new ImportError('Tidak ada tabel performa yang bisa dibaca. ' + error)
  if (!data.queries.length)
    info.notes.unshift(
      'Tidak ada tabel kueri yang bisa dibaca. Tambahkan Queries.csv atau Kueri.csv untuk peta keyword.',
    )
  if (unknown) info.notes.push(unknown + ' tabel di luar format performa dilewati.')
  const days = info.tables.dates
  // Chart is a separate dimension. Only quote totals for a complete, dated series.
  if (days?.length && !info.previousLabel && !info.notes.some((s) => s.startsWith('Tanggal ·'))) {
    const order = days.map((r) => r.label).sort()
    if (
      order.every(
        (s, i) =>
          /^\d{4}-\d{2}-\d{2}$/.test(s) &&
          Number.isFinite(Date.parse(s)) &&
          new Date(s).toISOString().slice(0, 10) === s &&
          (!i || Date.parse(s) - Date.parse(order[i - 1]) === 86400000),
      )
    ) {
      data.periods.current = { startDate: order[0], endDate: order[order.length - 1] }
      data.lastDate = data.periods.current.endDate
      data.total = days.reduce(
        (a, r) => ({ clicks: a.clicks + r.clicks, impressions: a.impressions + r.impressions }),
        { clicks: 0, impressions: 0 },
      )
    }
  }
  return data
}
