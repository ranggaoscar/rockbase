import { useState } from 'react'
import { type FileInfo, type Dimension, dimensionNames, fmt, ctr, csv, download } from './model'
import { Source, Delta } from './AtlasDetail'

export default function FileTables({ file }: { file: FileInfo }) {
  const dimensions = Object.keys(file.tables) as Dimension[]
  const [dimension, choose] = useState<Dimension>(dimensions.includes('pages') ? 'pages' : dimensions[0])
  const [key, search] = useState('')
  const [page, go] = useState(0)
  const [sort, by] = useState('source')
  const values = file.tables[dimension] ?? []
  const rows = values.filter((r) => r.label.toLowerCase().includes(key.toLowerCase().trim()))
  if (sort === 'clicks' || sort === 'impressions') rows.sort((a, b) => b[sort] - a[sort])
  if (sort === 'ctr')
    rows.sort((a, b) => b.clicks / Math.max(1, b.impressions) - a.clicks / Math.max(1, a.impressions))
  if (sort === 'position') rows.sort((a, b) => (a.position ?? Infinity) - (b.position ?? Infinity))
  const label = dimensionNames[dimension],
    size = 15
  const compare = values.some((r) => r.previous)
  return (
    <>
      <div className="rb-row controls">
        <select
          aria-label="Tabel GSC"
          value={dimension}
          onChange={(e) => {
            choose(e.target.value as Dimension)
            search('')
            go(0)
            by('source')
          }}
        >
          {dimensions.map((d) => (
            <option key={d} value={d}>
              {dimensionNames[d]} ({fmt(file.tables[d]?.length)})
            </option>
          ))}
        </select>
        <input
          type="search"
          aria-label="Cari dalam tabel"
          value={key}
          onChange={(e) => {
            search(e.target.value)
            go(0)
          }}
          placeholder="Cari dalam tabel…"
        />
        <select
          aria-label="Urutkan tabel"
          value={sort}
          onChange={(e) => {
            by(e.target.value)
            go(0)
          }}
        >
          <option value="source">Urutan file</option>
          <option value="impressions">Tayangan tertinggi</option>
          <option value="clicks">Klik terbanyak</option>
          <option value="ctr">CTR tertinggi</option>
          <option value="position">Posisi terbaik</option>
        </select>
        <button
          disabled={!rows.length}
          onClick={() =>
            download(
              'RockBase-' + dimension + '.csv',
              csv([
                [
                  label,
                  'Klik',
                  'Tayangan',
                  'CTR',
                  'Posisi',
                  ...(compare ? ['Klik sebelumnya', 'Tayangan sebelumnya', 'Posisi sebelumnya'] : []),
                ],
                ...rows.map((r) => [
                  r.label,
                  r.clicks,
                  r.impressions,
                  ctr(r),
                  r.position,
                  ...(compare ? [r.previous?.clicks, r.previous?.impressions, r.previous?.position] : []),
                ]),
              ]),
              'text/csv;charset=utf-8',
            )
          }
        >
          Ekspor CSV ↓
        </button>
      </div>
      <p>Tabel ini berdiri sendiri. Ekspor GSC tidak memasangkan setiap baris dengan keyword tertentu.</p>
      <div className="rb-card rb-table">
        <div className="rb-row between">
          <h3>{label}</h3>
          <small>{fmt(rows.length)} baris</small>
        </div>
        <div className="rb-scroll">
          <table>
            <thead>
              <tr>
                <th>{label}</th>
                <th>Klik</th>
                <th>Tayangan</th>
                {compare && <th>Δ tayang</th>}
                <th>CTR</th>
                <th>Posisi</th>
              </tr>
            </thead>
            <tbody>
              {rows.slice(page * size, (page + 1) * size).map((r) => (
                <tr key={r.label}>
                  <td>{dimension === 'pages' ? <Source url={r.label} /> : r.label}</td>
                  <td>{fmt(r.clicks)}</td>
                  <td>{fmt(r.impressions)}</td>
                  {compare && (
                    <td>
                      <Delta value={r.previous ? r.impressions - r.previous.impressions : null} />
                    </td>
                  )}
                  <td>{ctr(r)}</td>
                  <td>{fmt(r.position, 1)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
        {!rows.length && <p className="rb-void">Tidak ada baris yang cocok.</p>}
      </div>
      {rows.length > size && (
        <div className="rb-row between">
          <small>
            Halaman {page + 1} / {Math.ceil(rows.length / size)}
          </small>
          <div className="rb-row">
            <button disabled={page === 0} onClick={() => go(page - 1)}>
              Sebelumnya
            </button>
            <button disabled={(page + 1) * size >= rows.length} onClick={() => go(page + 1)}>
              Berikutnya
            </button>
          </div>
        </div>
      )}
    </>
  )
}
