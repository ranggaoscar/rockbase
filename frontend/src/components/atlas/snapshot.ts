import { domain, link, dimensionNames, type FileInfo, type Snapshot, type Metrics } from './model'
import type { AtlasMetric } from '@/components/seo/gscApi'

function valid(condition: unknown): asserts condition {
  if (!condition) throw new Error('Format atau cakupan snapshot tidak valid.')
}
function metric(r: Metrics) {
  valid(Number.isFinite(r.clicks) && Number.isFinite(r.impressions) && r.clicks >= 0 && r.impressions >= 0)
}
function webMetric(r: Metrics, file?: FileInfo) {
  metric(r)
  if (file && r.position === undefined) return
  valid(Number.isFinite(r.position) && r.position! >= 0)
}
function validateFile(f: FileInfo) {
  valid(['ZIP', 'CSV', 'XLSX', 'Contoh'].includes(f.format))
  valid(typeof f.currentLabel === 'string' && typeof f.previousLabel === 'string')
  valid(
    [f.notes, f.filters].every(
      (items) => Array.isArray(items) && items.length <= 100 && items.every((x) => typeof x === 'string'),
    ),
  )
  valid(f.tables && typeof f.tables === 'object' && !Array.isArray(f.tables))
  for (const [name, rows] of Object.entries(f.tables)) {
    valid(
      Object.prototype.hasOwnProperty.call(dimensionNames, name) && Array.isArray(rows) && rows.length <= 50000,
    )
    const keys = new Set<string>()
    for (const r of rows) {
      valid(typeof r.label === 'string' && r.label.length <= 8192 && !keys.has(r.label))
      if (name === 'pages') valid(link(r.label))
      keys.add(r.label)
      webMetric(r, f)
      if (r.previous != null) webMetric(r.previous, f)
    }
  }
}
function timestamp(value: unknown) {
  valid(typeof value === 'string' && Number.isFinite(Date.parse(value)))
}
function rows(rows: AtlasMetric[], size: number, urls = false) {
  valid(Array.isArray(rows) && rows.length <= 50000)
  const keys = new Set<string>()
  for (const r of rows) {
    metric(r)
    valid(
      Array.isArray(r.keys) &&
        r.keys.length === size &&
        r.keys.every((k) => typeof k === 'string' && k.length > 0 && k.length <= 8192),
    )
    if (urls) valid(link(r.keys[size - 1]))
    const key = JSON.stringify(r.keys)
    valid(!keys.has(key))
    keys.add(key)
  }
}
export function parseSnapshot(text: string): Snapshot {
  const s = JSON.parse(text) as Snapshot
  valid(s.version === 1 && typeof s.property === 'string' && typeof s.limited === 'boolean')
  const prop = s.property
  const root = prop.startsWith('sc-domain:') ? prop.slice(10) : ''
  if (s.file) {
    valid(prop === '' && !s.atlas)
    validateFile(s.file)
  } else valid(root ? /^[a-z0-9.-]+$/i.test(root) : !!link(prop))
  timestamp(s.syncedAt)
  const { current, previous } = s.periods
  const dates = [previous.startDate, previous.endDate, current.startDate, current.endDate]
  dates.forEach((d) => {
    if (s.file && d === '') return
    timestamp(d)
    valid(/^\d{4}-\d{2}-\d{2}$/.test(d))
  })
  const [a, b, c, d] = dates.map((v) => Date.parse(v) / 86400000)
  if (s.file) {
    valid(((!current.startDate && !current.endDate) || c <= d) && !previous.startDate && !previous.endDate)
  } else valid(c === b + 1 && b - a === d - c && [6, 27].includes(d - c))
  if (s.lastDate != null) timestamp(s.lastDate)
  if (s.total != null) metric(s.total)
  valid(Array.isArray(s.queries) && s.queries.length <= 50000)
  const seen = new Set<string>()
  for (const q of s.queries) {
    valid(typeof q.query === 'string' && q.query.trim() && q.query.length <= 2048 && !seen.has(q.query))
    seen.add(q.query)
    webMetric(q, s.file)
    if (q.previous != null) webMetric(q.previous, s.file)
  }
  if (s.atlas) {
    const v = s.atlas
    timestamp(v.syncedAt)
    rows(v.pages, 2, true)
    rows(v.devices, 2)
    rows(v.countries, 2)
    valid(Array.isArray(v.limited) && v.limited.every((x) => typeof x === 'string'))
    if (v.ai) {
      if (v.ai.total) metric(v.ai.total)
      rows(v.ai.pages, 1, true)
      rows(v.ai.previous, 1, true)
    }
    for (const r of [...v.pages, ...(v.ai?.pages ?? []), ...(v.ai?.previous ?? [])]) {
      const u = r.keys[r.keys.length - 1]
      const host = domain(u)
      valid(root ? host === root || host.endsWith('.' + root) : u.startsWith(prop))
    }
  }
  if (s.campaign != null) {
    const c = s.campaign
    valid([c.name, c.own, c.others, c.review].every((x) => typeof x === 'string' && x.length <= 2048))
    valid(Array.isArray(c.selected) && c.selected.every((k) => seen.has(k)))
  }
  if (s.references != null) {
    valid(Array.isArray(s.references) && s.references.length <= 1000)
    for (const r of s.references) {
      valid([r.name, r.url, r.title, r.description, r.observed].every((x) => typeof x === 'string') && link(r.url))
      valid([r.headings, r.changes].every((x) => Array.isArray(x) && x.every((i) => typeof i === 'string')))
      valid(r.links === undefined || Number.isSafeInteger(r.links))
      valid(r.canonical === undefined || typeof r.canonical === 'string')
      delete r.id
      delete r.scan
      r.editorial = true
    }
  }
  return s
}
