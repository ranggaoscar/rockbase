import {
  colors,
  fmt,
  ctr,
  hypothesis,
  link,
  groups,
  domain,
  type Evidence,
  type Point,
  type Snapshot,
} from './model'
import type { AtlasMetric } from '@/components/seo/gscApi'

export function Source({ url, children }: { url: string; children?: React.ReactNode }) {
  const href = link(url)
  return href ? (
    <a target="_blank" rel="noreferrer" href={href}>
      {children || url} ↗
    </a>
  ) : (
    <span>URL tidak valid</span>
  )
}
export function Delta({ value }: { value?: number | null }) {
  return (
    <span className={value ? (value > 0 ? 'positive' : 'rb-gold') : ''}>
      {value != null && value > 0 ? '+' : ''}
      {fmt(value)}
    </span>
  )
}
function Metric({ label, value, old }: { label: string; value: string; old: React.ReactNode }) {
  return (
    <div>
      <small>{label}</small>
      <strong className="rb-number">{value}</strong>
      {old != null && <small>{old}</small>}
    </div>
  )
}
interface Props {
  data: Snapshot
  point: Point
  pages: AtlasMetric[]
  devices: AtlasMetric[]
  countries: AtlasMetric[]
  aiPages: Set<string>
  rivals: number
  picked: boolean
  toggle: () => void
  compare: () => void
  openAI: (url: string) => void
}
export function Inspector({
  data,
  point: r,
  pages,
  devices,
  countries,
  aiPages,
  rivals,
  picked,
  toggle,
  compare,
  openAI,
}: Props) {
  const p = r.prev
  const comparison = !data.file || !!data.file.previousLabel
  const now = { clicks: r.c, impressions: r.i }
  return (
    <aside className="rb-card inspector" aria-live="polite">
      <div>
        <div className="rb-row between">
          <strong className="rb-type" style={{ color: colors[r.g] }}>
            {groups[r.ai ? 'ai' : 'seo'][r.g]}
          </strong>
          <small>{r.ai ? 'Google AI · URL' : r.kind + ' · CTR ' + ctr(now)}</small>
        </div>
        <h2>{r.label}</h2>
      </div>
      <div>
        <div className="rb-stats">
          <Metric label="Tayangan" value={fmt(r.i)} old={comparison ? <Delta value={r.delta} /> : null} />
          <Metric
            label="Klik"
            value={fmt(r.c)}
            old={comparison ? <Delta value={p ? r.c - p.clicks : null} /> : null}
          />
          {r.ai ? (
            <Metric label="CTR" value={ctr(now)} old={'Dulu ' + ctr(p)} />
          ) : (
            <Metric
              label="Posisi rerata"
              value={fmt(r.p, 1)}
              old={comparison ? 'Dulu ' + fmt(p?.position, 1) : null}
            />
          )}
        </div>
        {!data.file && (
          <small>
            {p
              ? 'vs ' + data.periods.previous.startDate + ' – ' + data.periods.previous.endDate
              : 'Baris sebelumnya tidak tersedia'}
          </small>
        )}
        {p && data.file && <small>vs {data.file.previousLabel || 'periode pembanding'}</small>}
      </div>
      {!r.ai && !data.file && (
        <div className="rb-rule">
          <small>Tayangan per perangkat</small>
          <div>{devices.map((m) => m.keys[1].toLowerCase() + ' ' + fmt(m.impressions)).join(' · ') || '—'}</div>
          <small>Negara teratas · tayang / klik</small>
          <div>
            {countries
              .slice(0, 4)
              .map((m) => m.keys[1].toUpperCase() + ' ' + fmt(m.impressions) + ' / ' + fmt(m.clicks))
              .join(' · ') || '—'}
          </div>
        </div>
      )}
      <section className="rb-advice">
        <b>Hipotesis untuk diuji</b>
        <p>{hypothesis(r)}</p>
      </section>
      {!data.file && (
        <div className="rb-rule">
          {r.ai ? (
            <>
              <Source url={r.k} />
              <small>Performa AI seluruh URL. Kueri AI tidak tersedia.</small>
            </>
          ) : (
            <>
              <div className="rb-row between">
                <b>URL untuk kueri ini</b>
                <small>Tayang / klik</small>
              </div>
              {!pages.length && (
                <small>
                  {data.atlas
                    ? 'Pasangan kueri dan URL belum terlihat.'
                    : 'Sinkronkan Atlas untuk memuat perincian.'}
                </small>
              )}
              {pages.slice(0, 3).map((m) => (
                <div key={m.keys[1]} className="rb-page">
                  <Source url={m.keys[1]}>{m.keys[1].replace(/^https?:\/\//, '')}</Source>
                  <span>
                    {fmt(m.impressions)} / {fmt(m.clicks)}
                  </span>
                  {aiPages.has(m.keys[1]) && (
                    <button className="rb-text" onClick={() => openAI(m.keys[1])}>
                      Lihat AI halaman ini →
                    </button>
                  )}
                </div>
              ))}
              {pages.length > 3 && (
                <details>
                  <summary>{pages.length - 3} URL lainnya</summary>
                  {pages.slice(3).map((m) => (
                    <p key={m.keys[1]}>
                      <Source url={m.keys[1]} /> · {fmt(m.impressions)} / {fmt(m.clicks)}{' '}
                      {aiPages.has(m.keys[1]) && <button onClick={() => openAI(m.keys[1])}>Lihat AI</button>}
                    </p>
                  ))}
                </details>
              )}
            </>
          )}
        </div>
      )}
      <div className="rb-actions">
        {!r.ai && (
          <button className="rb-primary" aria-pressed={picked} onClick={toggle}>
            {picked ? '✓ Dipilih · hapus' : '+ Pilih keyword'}
          </button>
        )}
        {rivals > 0 ? (
          <button onClick={compare}>{rivals} pembanding →</button>
        ) : data.file ? null : (
          <small>Belum ada pembanding untuk topik ini.</small>
        )}
      </div>
    </aside>
  )
}

export function Rival({ item: r }: { item: Evidence }) {
  return (
    <article className="rb-rival">
      <div>
        <small>
          {r.editorial ? 'Catatan dari file' : 'Snapshot publik'} ·{' '}
          {r.observed?.slice(0, 10) || 'Tanggal tidak tersedia'}
        </small>
        <h3>{r.name}</h3>
        <Source url={r.url}>{domain(r.url)}</Source>
      </div>
      <div>
        <b>{r.title || 'Judul belum tercatat'}</b>
        <p>{r.description || 'Deskripsi belum tersedia'}</p>
        {r.headings.length > 0 && (
          <details>
            <summary>{r.headings.length} heading</summary>
            <ul>
              {r.headings.map((h, i) => (
                <li key={i}>{h}</li>
              ))}
            </ul>
          </details>
        )}
      </div>
      <div>
        {r.editorial ? (
          <small>Catatan pembanding pada waktu pengamatan.</small>
        ) : (
          <>
            <p>{r.links ?? '—'} tautan internal</p>
            <small>Canonical</small>
            <div>{r.canonical ? <Source url={r.canonical} /> : '—'}</div>
            <p>Perubahan yang tercatat · {r.changes.join(', ') || '—'}</p>
            {r.id && (
              <a
                href={
                  '/seo?tab=competitors&competitor=' +
                  encodeURIComponent(r.id) +
                  '&competitor_scan=' +
                  encodeURIComponent(r.scan || '')
                }
              >
                Buka hasil crawl →
              </a>
            )}
          </>
        )}
      </div>
    </article>
  )
}
