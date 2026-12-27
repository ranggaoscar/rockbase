import { useMemo, useRef, useState } from 'react'
import {
  aliases,
  colors,
  csv,
  ctr,
  download,
  fmt,
  groupMetrics,
  groups,
  hypothesis,
  makePoints,
  siteBrand,
  topic,
  type Evidence,
  type Point,
  type Snapshot,
} from './model'
import { Delta, Inspector, Rival } from './AtlasDetail'
import FileTables from './FileTables'
import AtlasMap from './AtlasMap'
import './atlas.css'

const tabs = { seo: 'Keyword SEO', tables: 'Tabel GSC', ai: 'GEO', rivals: 'Kompetitor', plan: 'Pilihan' }
type Tab = keyof typeof tabs
type Order = 'label' | 'i' | 'c' | 'p' | 'delta' | 'ctr'
const headers: Record<Order, string> = {
  label: 'Keyword',
  i: 'Tayang',
  delta: 'Δ tayang',
  c: 'Klik',
  ctr: 'CTR',
  p: 'Posisi',
}
const initial = {
  tab: 'seo' as Tab,
  q: '',
  kind: 'Non-brand',
  group: '',
  signal: '',
  order: 'i' as Order,
  asc: false,
  key: '',
  page: 0,
  topic: '',
}
function compare(a: Point, b: Point, order: Order, asc: boolean) {
  if (order === 'label') return a.label.localeCompare(b.label) * (asc ? 1 : -1)
  const val = (r: Point) => (order === 'ctr' ? (r.i ? r.c / r.i : null) : r[order])
  const x = val(a),
    y = val(b)
  if (x == null || y == null) return x == null ? (y == null ? 0 : 1) : -1
  return (x - y) * (asc ? 1 : -1) || b.i - a.i || a.k.localeCompare(b.k)
}
const limit = 12
function Stats({ items }: { items: Array<[string, string]> }) {
  return (
    <div className="rb-row metrics">
      {items.map(([key, v]) => (
        <div key={key}>
          <small>{key}</small>
          <b>{v}</b>
        </div>
      ))}
    </div>
  )
}
interface Props {
  data: Snapshot
  references: Evidence[]
  name: string
  source: string
  rivalStatus: string
  offline?: boolean
}
export default function AtlasBoard({ data, references, name, source, rivalStatus, offline }: Props) {
  const file = data.file
  const hasTables = !!file && !!Object.keys(file.tables).length
  const [state, set] = useState<typeof initial>(() => ({
    ...initial,
    kind: file ? '' : 'Non-brand',
    tab: !data.queries.length && hasTables ? 'tables' : 'seo',
  }))
  const update = (patch: Partial<typeof initial>) => set((v) => ({ ...v, ...patch }))
  const filter = (patch: Partial<typeof initial>) => update({ key: '', page: 0, ...patch })
  const [back, history] = useState<(typeof initial)[]>([])
  const [own, brand] = useState(
    data.campaign?.own ??
      [name, siteBrand(data.property.replace(/^sc-domain:/, 'https://'))].filter(Boolean).join(', '),
  )
  const [others, other] = useState(data.campaign?.others ?? '')
  const [review, flag] = useState(data.campaign?.review ?? '')
  const aliasesPanel = useRef<HTMLDetailsElement>(null)
  function showBrandField() {
    if (!aliases(own).length && aliasesPanel.current) {
      aliasesPanel.current.open = true
      aliasesPanel.current.querySelector('input')?.focus()
    }
  }
  const [selected, select] = useState(() => new Set(data.campaign?.selected ?? []))
  const [campaign, title] = useState(data.campaign?.name ?? '')
  const { tab, q, kind, group, signal, key, page, order, asc } = state
  const ai = tab === 'ai',
    rivals = tab === 'rivals',
    plan = tab === 'plan'
  const query = q.toLowerCase().trim()
  const labels = groups[ai ? 'ai' : 'seo']
  const detail = data.atlas
  const pages = useMemo(() => groupMetrics(detail?.pages), [detail])
  const countries = useMemo(() => groupMetrics(detail?.countries), [detail])
  const devices = useMemo(() => groupMetrics(detail?.devices), [detail])
  const aiPages = useMemo(() => new Set(detail?.ai?.pages.map((m) => m.keys[0])), [detail])
  const all = useMemo(
    () => makePoints(data, ai, aliases(own), aliases(others), aliases(review)),
    [data, ai, own, others, review],
  )
  const list = useMemo(
    () =>
      all
        .filter((r) => {
          if (plan && !selected.has(r.k)) return false
          if (!ai && !plan && kind && r.kind !== kind) return false
          if (group !== '' && r.g !== Number(group)) return false
          if (query && !(r.k + ' ' + r.label).toLowerCase().includes(query)) return false
          switch (signal) {
            case 'target':
              return r.kind === 'Non-brand' && r.g === 0 && r.i >= 5 && r.p != null && r.p <= 20
            case 'local':
              return countries.get(r.k)?.some((m) => m.keys[1].toLowerCase() === 'idn' && m.impressions >= 5)
            case 'near':
              return r.p != null && r.p >= 4 && r.p <= 20
            case 'miss':
              return r.i >= 10 && !r.c
            case 'grow':
              return r.delta != null && r.delta > 0
            case 'click':
              return r.c > 0
            case 'multi':
              return (pages.get(r.k)?.length ?? 0) > 1
            default:
              return true
          }
        })
        .sort((a, b) => compare(a, b, order, asc)),
    [all, plan, selected, ai, kind, group, query, signal, pages, countries, order, asc],
  )
  const active = list.find((x) => x.k === key) ?? list[0]
  const visibleTotals = useMemo(
    () =>
      file && data.queries.length && !data.total
        ? data.queries.reduce(
            (sum, r) => ({ clicks: sum.clicks + r.clicks, impressions: sum.impressions + r.impressions }),
            { clicks: 0, impressions: 0 },
          )
        : null,
    [data, file],
  )
  const total = ai ? detail?.ai?.total : (data.total ?? visibleTotals)
  const availableTabs = (Object.keys(tabs) as Tab[]).filter((id) =>
    id === 'tables' ? hasTables : !file ? true : (id === 'seo' || id === 'plan') && !!data.queries.length,
  )
  const canCompare = !file || !!file.previousLabel
  const currentRange = data.periods.current.startDate
    ? data.periods.current.startDate + ' – ' + data.periods.current.endDate + ' · waktu Pasifik'
    : file?.currentLabel || 'Rentang tanggal tidak tercantum'
  const suffix = data.periods.current.endDate || data.syncedAt.slice(0, 10)
  const relevant = useMemo(
    () =>
      references.filter((e) =>
        rivals
          ? (!state.topic || topic(e, state.topic)) &&
            [e.name, e.title, e.url, e.description, ...e.headings].join(' ').toLowerCase().includes(query)
          : active && topic(e, active.label),
      ),
    [references, rivals, state.topic, query, active],
  )
  const top = useRef<HTMLDivElement>(null)
  const panel = useRef<HTMLDivElement>(null)
  const lastPage = Math.max(0, Math.ceil((rivals ? relevant : list).length / limit) - 1)
  const current = Math.min(lastPage, page)
  const start = current * limit
  function scroll(ref: typeof top) {
    requestAnimationFrame(() => ref.current?.scrollIntoView({ block: 'start' }))
  }
  function drill(tab: Tab, patch: Partial<typeof initial>) {
    history([...back, state])
    set({ ...initial, tab, ...patch })
    scroll(top)
  }
  function toggle(r: Point) {
    const next = new Set(selected)
    if (next.has(r.k)) next.delete(r.k)
    else next.add(r.k)
    select(next)
  }
  function saveCSV() {
    const exported = rivals
      ? [
          ['Website', 'URL', 'Observed', 'Title', 'Description', 'Headings', 'Changes'],
          ...relevant.map((e) => [
            e.name,
            e.url,
            e.observed,
            e.title,
            e.description,
            e.headings.join(' | '),
            e.changes.join(', '),
          ]),
        ]
      : [
          [
            'Campaign',
            'Property',
            'Source',
            'Start PT',
            'End PT',
            ai ? 'URL' : 'Query',
            'Segment',
            'Group',
            'Impressions',
            'Clicks',
            'CTR ratio',
            'Average position',
            'Previous start',
            'Previous end',
            'Previous impressions',
            'Previous clicks',
            'Previous position',
            'Observed pages',
            'Test hypothesis',
          ],
          ...list.map((r) => [
            campaign,
            data.property,
            ai
              ? 'GSC Generative AI · Web'
              : file
                ? source + ' ' + file.currentLabel + ' ' + file.previousLabel
                : 'GSC Web',
            data.periods.current.startDate,
            data.periods.current.endDate,
            r.k,
            r.kind,
            labels[r.g],
            r.i,
            r.c,
            r.i ? r.c / r.i : null,
            r.p,
            data.periods.previous.startDate,
            data.periods.previous.endDate,
            r.prev?.impressions,
            r.prev?.clicks,
            r.prev?.position,
            pages
              .get(r.k)
              ?.map((m) => m.keys[1])
              .join(' | '),
            hypothesis(r),
          ]),
        ]
    download('RockBase-' + tab + '-' + suffix + '.csv', csv(exported), 'text/csv;charset=utf-8')
  }
  const go = (tab: Tab) => {
    history([])
    set({ ...initial, tab, kind: file ? '' : 'Non-brand' })
  }
  const pick = (r: Point) => update({ key: r.k, page: Math.max(0, Math.floor(list.indexOf(r) / limit)) })
  return (
    <div className="rb-atlas" ref={top} lang="id">
      <div className="rb-row between">
        <div>
          <small className="rb-eyebrow">
            {source}
            {data.property && ' · ' + data.property}
          </small>
          <h2>
            {tab === 'tables'
              ? 'Tabel pendukung'
              : ai
                ? 'Visibilitas di AI Google'
                : rivals
                  ? 'Halaman kompetitor'
                  : plan
                    ? 'Keyword pilihan'
                    : 'Peluang pencarian'}
          </h2>
          <small>
            {rivals ? 'Tanggal pengamatan tertera di setiap halaman' : currentRange}
            {file?.previousLabel && ' vs ' + file.previousLabel}
          </small>
        </div>
        <Stats
          items={
            rivals
              ? [
                  ['Halaman', fmt(relevant.length)],
                  ['Domain', fmt(new Set(relevant.map((e) => new URL(e.url).hostname)).size)],
                ]
              : [
                  [
                    ai
                      ? 'Tayangan AI'
                      : file
                        ? visibleTotals
                          ? 'Tayang kueri'
                          : 'Tayang grafik'
                        : 'Tayangan situs',
                    fmt(total?.impressions),
                  ],
                  [
                    ai ? 'Klik AI' : file ? (visibleTotals ? 'Klik kueri' : 'Klik grafik') : 'Klik situs',
                    fmt(total?.clicks),
                  ],
                  ['CTR', ctr(total)],
                  [ai ? 'URL terlihat' : 'Kueri terlihat', fmt(all.length)],
                ]
          }
        />
      </div>
      <nav aria-label="Search Atlas">
        {availableTabs.map((id) => (
          <button key={id} aria-pressed={tab === id} onClick={() => go(id)}>
            {tabs[id]}
            {id === 'plan' ? ' (' + selected.size + ')' : ''}
          </button>
        ))}
      </nav>
      {file && !!file.notes.length && (
        <details className="rb-gold" open>
          <summary>Catatan impor ({file.notes.length})</summary>
          {file.notes.map((n, i) => (
            <p key={i}>{n}</p>
          ))}
        </details>
      )}
      {file && !!file.filters.length && (
        <details>
          <summary>Filter dari laporan Google</summary>
          {file.filters.map((f, i) => (
            <p key={i}>{f}</p>
          ))}
        </details>
      )}
      {tab === 'tables' && file ? (
        <FileTables file={file} />
      ) : (
        <>
          {!!back.length && (
            <button
              className="rb-text"
              onClick={() => {
                set(back[back.length - 1])
                history(back.slice(0, -1))
              }}
            >
              ← Kembali ke hasil sebelumnya
            </button>
          )}
          {ai && (
            <p>
              Web generatif Google per URL, termasuk dalam total Web. Kueri dan posisi AI tidak tersedia.
              Penyebutan dan kutipan ChatGPT, Gemini, atau Perplexity belum diukur di sini.
            </p>
          )}
          {rivals && (
            <div className="rb-rule">
              <p>
                {state.topic
                  ? 'Kata utama dari “' + state.topic + '” ditemukan di URL atau teks yang tercatat. '
                  : ''}
                Pembanding topik. Posisi, trafik dan penjualan kompetitor tidak diukur.
              </p>
              <p>{rivalStatus}</p>
              {!offline && <a href="/seo?tab=competitors">Kelola kompetitor dan jalankan crawl →</a>}
            </div>
          )}
          {plan && (
            <label>
              Nama campaign{' '}
              <input
                placeholder="Misalnya, pencarian lokal"
                maxLength={150}
                value={campaign}
                onChange={(e) => title(e.target.value)}
              />
            </label>
          )}
          {!rivals && !ai && (
            <details className="rb-alias" ref={aliasesPanel}>
              <summary>
                {file && !own.trim() ? 'Atur merek untuk filter non-brand' : 'Atur merek dan istilah ambigu'}
              </summary>
              <p>
                Isi merek untuk memisahkan non-brand. Pisahkan variasi dengan koma. Tinjau memakai kueri lengkap.
              </p>
              <div className="rb-row">
                {[
                  ['Merek sendiri', own, brand],
                  ['Merek lain', others, other],
                  ['Perlu ditinjau', review, flag],
                ].map(([l, v, fn]) => (
                  <label key={String(l)}>
                    {String(l)}
                    <input
                      placeholder={
                        l === 'Merek sendiri'
                          ? 'Nama merek'
                          : l === 'Merek lain'
                            ? 'Nama kompetitor'
                            : 'Kueri ambigu'
                      }
                      maxLength={2048}
                      value={String(v)}
                      onChange={(e) => {
                        if (typeof fn === 'function') fn(e.target.value)
                        filter({})
                      }}
                    />
                  </label>
                ))}
              </div>
            </details>
          )}
          <div className="rb-row controls">
            <input
              type="search"
              aria-label="Cari"
              placeholder={rivals ? 'Cari domain atau topik…' : ai ? 'Cari URL…' : 'Cari keyword…'}
              value={q}
              onChange={(e) => filter({ q: e.target.value })}
            />
            {!rivals && !ai && !plan && (
              <select
                aria-label="Kelas"
                value={kind}
                onChange={(e) => {
                  const value = e.target.value
                  filter({ kind: value, signal: signal === 'target' && value !== 'Non-brand' ? '' : signal })
                  if (value === 'Non-brand' || value === 'Brand') showBrandField()
                }}
              >
                <option value="">Semua keyword</option>
                {['Non-brand', 'Brand', 'Brand lain', 'Tinjau'].map((t) => (
                  <option key={t}>{t}</option>
                ))}
              </select>
            )}
            {!rivals && (
              <>
                <select aria-label="Kelompok" value={group} onChange={(e) => filter({ group: e.target.value })}>
                  <option value="">{ai ? 'Semua tipe' : 'Semua intent'}</option>
                  {labels.map((l, i) => (
                    <option key={l} value={i}>
                      {l}
                    </option>
                  ))}
                </select>
                <select
                  aria-label="Sinyal"
                  value={signal}
                  onChange={(e) => {
                    filter({
                      signal: e.target.value,
                      ...(e.target.value === 'target' ? { kind: 'Non-brand', group: '' } : {}),
                    })
                    if (e.target.value === 'target') showBrandField()
                  }}
                >
                  <option value="">Semua sinyal</option>
                  {!ai && (
                    <>
                      <option value="target">Prospek komersial</option>
                      <option value="near">Posisi 4–20</option>
                      {detail && <option value="local">≥ 5 tayang Indonesia</option>}
                    </>
                  )}
                  <option value="miss">≥ 10 tayang tanpa klik</option>
                  {canCompare && <option value="grow">Tayangan naik</option>}
                  <option value="click">Ada klik</option>
                  {!ai && detail && <option value="multi">Beberapa URL</option>}
                </select>
              </>
            )}
            <button onClick={() => set({ ...initial, tab, kind: '' })}>Reset</button>
            <button disabled={!(rivals ? relevant.length : list.length)} onClick={saveCSV}>
              Ekspor CSV ↓
            </button>
          </div>
          {signal === 'target' && (
            <small>
              Seleksi awal · non-brand, maksud komersial, minimal 5 tayangan dan posisi rata-rata hingga 20.
              Periksa kecocokan dan konversi sebelum mengeluarkan biaya.
            </small>
          )}
          {signal === 'local' && (
            <small>Filter berdasarkan tayangan Indonesia. Total kueri dan posisi tetap global.</small>
          )}
          {signal === 'multi' && (
            <small>Beberapa URL untuk kueri yang sama perlu ditinjau. Ini belum membuktikan kanibalisasi.</small>
          )}
          {rivals ? (
            <div className="rb-card">
              {relevant.length ? (
                relevant.slice(start, start + limit).map((e) => <Rival key={e.url + e.name} item={e} />)
              ) : (
                <div className="rb-void">Belum ada halaman pembanding yang cocok.</div>
              )}
            </div>
          ) : active ? (
            <>
              <div className="rb-split">
                <AtlasMap list={list} active={active} onPick={pick} comparable={canCompare} />
                <Inspector
                  data={data}
                  point={active}
                  pages={pages.get(active.k) ?? []}
                  countries={countries.get(active.k) ?? []}
                  devices={devices.get(active.k) ?? []}
                  aiPages={aiPages}
                  rivals={relevant.length}
                  picked={selected.has(active.k)}
                  toggle={() => toggle(active)}
                  compare={() => drill('rivals', { topic: active.label })}
                  openAI={(url) => drill('ai', { key: url, q: url })}
                />
              </div>
              <div className="rb-card rb-table" ref={panel}>
                <div className="rb-row between">
                  <h3>
                    {fmt(list.length)} {ai ? 'URL' : 'keyword'}
                  </h3>
                  <small>
                    {file ? 'Sesuai filter ekspor' : 'Semua negara'} · klik judul kolom untuk mengurutkan
                  </small>
                </div>
                <div className="rb-scroll">
                  <table>
                    <thead>
                      <tr>
                        {(Object.keys(headers) as Order[])
                          .filter((s) => (!ai || s !== 'p') && (canCompare || s !== 'delta'))
                          .map((c) => (
                            <th key={c} aria-sort={order === c ? (asc ? 'ascending' : 'descending') : 'none'}>
                              <button
                                onClick={() =>
                                  filter({ order: c, asc: order === c ? !asc : c === 'p' || c === 'label' })
                                }
                              >
                                {ai && c === 'label' ? 'URL' : headers[c]}
                                {order === c ? (asc ? ' ↑' : ' ↓') : ''}
                              </button>
                            </th>
                          ))}
                        <th>Kelompok</th>
                        {!ai && <th>Pilih</th>}
                      </tr>
                    </thead>
                    <tbody>
                      {list.slice(start, start + limit).map((r) => (
                        <tr key={r.k} className={active === r ? 'is-active' : ''}>
                          <td>
                            <button
                              onClick={() => {
                                pick(r)
                                scroll(top)
                              }}
                            >
                              {r.label}
                            </button>
                          </td>
                          <td>{fmt(r.i)}</td>
                          {canCompare && (
                            <td>
                              <Delta value={r.delta} />
                            </td>
                          )}
                          <td>{r.c}</td>
                          <td>{ctr({ clicks: r.c, impressions: r.i })}</td>
                          {!ai && <td>{fmt(r.p, 1)}</td>}
                          <td>
                            <i style={{ background: colors[r.g] }} />
                            {r.kind === 'Non-brand' || r.kind === 'Belum dipilah' || ai ? labels[r.g] : r.kind}
                          </td>
                          {!ai && (
                            <td>
                              <button
                                aria-pressed={selected.has(r.k)}
                                aria-label={'Pilih ' + r.k}
                                onClick={() => toggle(r)}
                              >
                                {selected.has(r.k) ? '✓' : '＋'}
                              </button>
                            </td>
                          )}
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              </div>
            </>
          ) : (
            <div className="rb-card rb-void">
              {ai && !detail?.ai
                ? 'Data AI belum tersedia. Periksa akses Google dan sinkronkan Atlas.'
                : plan && !selected.size
                  ? 'Pilih keyword lewat tombol + di tab Keyword SEO.'
                  : !own.trim() && (kind === 'Non-brand' || kind === 'Brand')
                    ? 'Isi nama merek sendiri di atas untuk menyaring kueri.'
                    : 'Tidak ada baris yang cocok. Coba reset filter atau periksa sumber data.'}
            </div>
          )}
          {lastPage > 0 && (
            <div className="rb-row between">
              <small>
                Halaman {current + 1} / {lastPage + 1}
              </small>
              <div className="rb-row">
                {[-1, 1].map((n) => (
                  <button
                    key={n}
                    disabled={n < 0 ? !current : current === lastPage}
                    onClick={() => {
                      update({ page: current + n })
                      scroll(rivals ? top : panel)
                    }}
                  >
                    {n < 0 ? 'Sebelumnya' : 'Berikutnya'}
                  </button>
                ))}
              </div>
            </div>
          )}
        </>
      )}
      <div className="rb-row between">
        <small>
          Pilihan hanya di sesi ini. Simpan file privat untuk memuat ulang pilihan, data dan pengaturan merek.
        </small>
        <button
          onClick={() =>
            download(
              'RockBase-Atlas-' + suffix + '.json',
              JSON.stringify({
                ...data,
                references,
                campaign: { name: campaign, selected: [...selected], own, others, review },
              }),
              'application/json',
            )
          }
        >
          Simpan snapshot ↓
        </button>
      </div>
      <details>
        <summary>Sumber dan batas data</summary>
        {file ? (
          <>
            <p>
              {visibleTotals
                ? 'Angka di atas adalah jumlah baris kueri yang diimpor. Google dapat menyembunyikan kueri. Total situs bisa berbeda.'
                : data.total
                  ? 'Tayangan dan klik grafik dijumlahkan dari tanggal harian yang ada pada laporan.'
                  : 'Total grafik dan tabel kueri tidak tersedia.'}{' '}
              CTR dihitung dari klik dibagi tayangan. Klasifikasi intent dan non-brand merupakan perkiraan.
            </p>
            <p>
              Data diproses di browser. Ekspor biasa tidak menunjukkan hubungan antara kueri dan URL, posisi
              kompetitor atau kutipan AI. Tanda — berarti data tidak tersedia.
            </p>
          </>
        ) : (
          <>
            <p>
              Sinkronisasi Web {data.syncedAt}. Tanggal terakhir yang dikembalikan {data.lastDate || '—'}.{' '}
              {detail ? 'Detail Atlas ' + detail.syncedAt + '.' : ''} Pembanding {data.periods.previous.startDate}{' '}
              – {data.periods.previous.endDate}.
            </p>
            <p>
              Google dapat menyembunyikan kueri. Tayangan mengukur kemunculan situs, bukan volume pasar. Total
              properti berasal langsung dari GSC. Jangan menjumlahkan baris URL atau menambah angka AI ke total
              Web. Beberapa URL untuk satu kueri belum membuktikan kanibalisasi.
            </p>
            <p>
              Setiap jalur 3D menampilkan hingga delapan baris teratas menurut tayangan, dengan ruang untuk pilihan
              aktif. Tinggi menggunakan akar kuadrat tayangan. Tabel menampilkan nilai asli. Intent dan jenis URL
              berdasarkan pola kata. Tanda — berarti data tidak tersedia.
            </p>
            <p>
              Sinkronisasi detail mengambil hingga 5.000 baris per kombinasi dimensi. Pencocokan pembanding memakai
              kata pada judul, URL, deskripsi dan heading setelah kata umum seperti “apa” dan “adalah” disisihkan.
              Sumber dari file tidak diverifikasi ulang oleh Google.
            </p>
          </>
        )}
      </details>
      {(data.limited || !!detail?.limited.length) && (
        <p className="rb-gold">
          Batas baris tercapai ·{' '}
          {[data.limited ? 'Web' : '', ...(detail?.limited ?? [])].filter(Boolean).join(', ')}.
        </p>
      )}
    </div>
  )
}
