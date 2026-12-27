import { useEffect, useRef, useState } from 'react'
import { createRoot } from 'react-dom/client'
import {
  ArrowRight,
  ArrowLeft,
  FileUp,
  BookOpen,
  X,
  LockKeyhole,
  FileSpreadsheet,
  AlertCircle,
  Layers,
  Download,
  FolderOpen,
  ShieldCheck,
} from 'lucide-react'
import AtlasBoard from '../components/atlas/AtlasBoard'
import AtlasMap from '../components/atlas/AtlasMap'
import { makePoints, aliases, fmt, csv, download, type Snapshot } from '../components/atlas/model'
import { importAtlas, importMessage, accepts } from '../components/atlas/import'
import { performance } from '../components/atlas/import/performance'
import sample from './example.json'
import './portable.css'

const demo = performance([{ name: 'Kueri', rows: sample }], 'Contoh')
demo.campaign = { name: 'Contoh · Toko Kopi', own: 'Sangrai Contoh', others: '', review: '', selected: [] }
const points = makePoints(demo, false, aliases(demo.campaign.own), [], []).filter((r) => r.kind === 'Non-brand')
function Preview({ open }: { open: () => void }) {
  const [active, pick] = useState(points[1])
  return (
    <section aria-label="Pratinjau interaktif" className="rb-atlas preview">
      <div className="ps-row">
        <div className="ps-inline">
          <Layers size={19} color="#69efcf" />
          <b>Search Atlas</b>
        </div>
        <span className="sample-tag">Data contoh</span>
      </div>
      <AtlasMap list={points} active={active} onPick={pick} />
      <div className="ps-row preview-detail" aria-live="polite">
        <div>
          <small>Keyword terpilih</small>
          <h3>{active.label}</h3>
        </div>
        <div className="ps-inline">
          <div>
            <small>Tayangan</small>
            <h3>{fmt(active.i)}</h3>
          </div>
          <div>
            <small>Klik</small>
            <h3>{fmt(active.c)}</h3>
          </div>
          <div>
            <small>Posisi</small>
            <h3>{fmt(active.p, 1)}</h3>
          </div>
        </div>
      </div>
      <button className="preview-cta" onClick={open}>
        Jelajahi data contoh <ArrowRight size={16} />
      </button>
    </section>
  )
}

type Report = { data: Snapshot; name: string; revision: number }
function App() {
  const [report, setReport] = useState<Report>()
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [drag, setDrag] = useState(false)
  const picker = useRef<HTMLInputElement>(null)
  const guide = useRef<HTMLDialogElement>(null)
  const confirm = useRef<HTMLDialogElement>(null)
  const ticket = useRef(0)
  const [pending, setPending] = useState<Report | 'close'>()
  const active = report?.data
  function replace(next?: Report) {
    ticket.current++
    setPending(undefined)
    setReport(next)
    setBusy(false)
    setError('')
    window.scrollTo(0, 0)
  }
  function request(next: Report | 'close') {
    if (report) {
      setPending(next)
      confirm.current?.showModal()
    } else if (next !== 'close') replace(next)
  }
  async function read(files: File[]) {
    if (!files.length) return
    const id = ++ticket.current
    setBusy(true)
    setError('')
    try {
      const data = await importAtlas(files)
      if (id !== ticket.current) return
      const name = files.length === 1 ? files[0].name : files.length + ' file CSV'
      request({ data, name, revision: id })
    } catch (err) {
      if (id === ticket.current) setError(importMessage(err))
    } finally {
      if (id === ticket.current) setBusy(false)
    }
  }
  useEffect(() => {
    const stop = (event: DragEvent) => {
      event.preventDefault()
      setDrag(false)
    }
    const over = (event: DragEvent) => {
      event.preventDefault()
      if (event.dataTransfer?.types.includes('Files')) setDrag(true)
    }
    const leave = (event: DragEvent) => {
      if (!event.relatedTarget) setDrag(false)
    }
    const drop = (event: DragEvent) => {
      stop(event)
      if (!confirm.current?.open && !guide.current?.open) void read(Array.from(event.dataTransfer?.files ?? []))
    }
    window.addEventListener('dragover', over)
    window.addEventListener('dragleave', leave)
    window.addEventListener('drop', drop)
    return () => {
      window.removeEventListener('dragover', over)
      window.removeEventListener('dragleave', leave)
      window.removeEventListener('drop', drop)
    }
  })
  const choose = () => picker.current?.click()
  const example = () => request({ data: demo, name: 'Toko kopi · simulasi', revision: ++ticket.current })
  const source =
    active?.file?.format === 'Contoh'
      ? 'Contoh · data sintetis'
      : active?.file
        ? 'Impor ' + active.file.format
        : 'Snapshot lokal'
  return (
    <>
      <header className="ps-top">
        <div className="ps-shell ps-row">
          <div className="ps-inline logo">
            <svg viewBox="0 0 32 32" width="30" height="30" aria-hidden="true">
              <path d="M1 9 16 1 31 9 16 17Z" fill="#84f3db" />
              <path d="M1 13 16 21 31 13V18L16 26 1 18Z" fill="#4fcebc" />
              <path d="M1 21 16 29 31 21V24L16 32 1 24Z" fill="#2c8d87" />
            </svg>
            RockBase <span>Portable</span>
          </div>
          <div className="ps-inline">
            <span className="status">
              <span />
              Mode offline
            </span>
            <button className="ps-btn" onClick={() => guide.current?.showModal()}>
              <BookOpen size={16} />
              Panduan
            </button>
          </div>
        </div>
      </header>
      <input
        ref={picker}
        type="file"
        aria-label="Pilih laporan GSC"
        hidden
        multiple
        accept={accepts}
        onChange={(e) => {
          const files = Array.from(e.target.files ?? [])
          e.target.value = ''
          void read(files)
        }}
      />
      <main className="ps-shell">
        {report && (
          <div className="ps-row report-bar">
            <button className="ps-plain" onClick={() => request('close')}>
              <ArrowLeft size={16} />
              Tutup laporan
            </button>
            <span className="ps-filename">{report.name}</span>
            <button className="ps-btn" disabled={busy} onClick={choose}>
              <FolderOpen size={16} />
              Ganti file
            </button>
          </div>
        )}
        {busy && (
          <div className="ps-busy" role="status">
            Membaca laporan di perangkat ini…
          </div>
        )}
        {error && (
          <div role="alert" className="ps-error">
            <AlertCircle size={20} />
            <span>
              {error}
              {active && ' Laporan aktif tetap terbuka.'}
            </span>
            <button className="ps-plain" aria-label="Tutup pesan" onClick={() => setError('')}>
              <X size={17} />
            </button>
          </div>
        )}
        {active && report ? (
          <AtlasBoard
            key={report.revision}
            data={active}
            references={active.references ?? []}
            name=""
            source={source}
            rivalStatus="Catatan dari snapshot impor."
            offline
          />
        ) : (
          <div className="ps-landing">
            <div className="ps-start">
              <div className="kicker">Google Search Console</div>
              <h1>
                Temukan peluang
                <br />
                <em>di balik pencarian.</em>
              </h1>
              <p className="lead">
                Lihat keyword yang sering tampil, cek yang belum mendapat klik, dan pilih target campaign di peta
                3D.
              </p>
              <div className="drop">
                <div className="file-sign">
                  <FileUp strokeWidth={1.6} size={26} />
                </div>
                <h2>Seret laporan GSC ke sini</h2>
                <p>ZIP utuh, CSV, Excel (.xlsx), atau snapshot Atlas</p>
                <button className="ps-btn primary" disabled={busy} onClick={choose}>
                  <FolderOpen size={18} />
                  Pilih file
                </button>
                <span className="ps-cap">Maks. 32 MB</span>
              </div>
              <div className="ps-private">
                <LockKeyhole size={15} />
                File dibaca di browser dan tidak diunggah.
              </div>
            </div>
            <Preview open={example} />
          </div>
        )}
      </main>
      <footer className="ps-shell ps-row">
        <span>RockBase Portable · v1.0.0</span>
        <button
          className="ps-plain"
          onClick={() => download('Kueri-contoh.csv', csv(sample), 'text/csv;charset=utf-8')}
        >
          <Download size={15} />
          CSV contoh
        </button>
        <button
          className="ps-plain"
          onClick={() => document.querySelector<HTMLDialogElement>('#licenses')?.showModal()}
        >
          Lisensi
        </button>
      </footer>
      {drag && (
        <div className="ps-cover">
          <FileSpreadsheet size={40} />
          Lepaskan file untuk membuka laporan
        </div>
      )}
      <dialog ref={guide} aria-labelledby="guide-title">
        <div className="ps-row">
          <h2 id="guide-title">Cara membuka data GSC</h2>
          <button className="ps-plain" aria-label="Tutup panduan" onClick={() => guide.current?.close()}>
            <X size={21} />
          </button>
        </div>
        <ol>
          <li>
            Buka properti di Google Search Console. Pilih <b>Performa → Hasil penelusuran</b> atau{' '}
            <b>Performance → Search results</b>.
          </li>
          <li>
            Pilih rentang tanggal. Aktifkan klik, tayangan, CTR, dan posisi rata-rata. Untuk membandingkan periode,
            pilih <b>Bandingkan</b> di GSC sebelum mengekspor.
          </li>
          <li>
            Klik <b>Ekspor</b>. Pilih CSV (ZIP) atau Microsoft Excel (.xlsx). Seret hasil unduhan langsung ke
            RockBase. Kalau sudah diekstrak, pilih Kueri.csv atau Queries.csv. Beberapa CSV harus berasal dari
            laporan yang sama.
          </li>
          <li>
            Masukkan merek dan variasi ejaan di <b>Atur merek</b>. Cek filter <b>Non-brand</b>, lalu tambahkan
            keyword dengan tombol + di tabel.
          </li>
          <li>
            Simpan snapshot JSON untuk membuka lagi laporan beserta pilihan. Ekspor CSV untuk membawa hasil
            penyaringan ke spreadsheet.
          </li>
        </ol>
        <p className="help-note">
          <ShieldCheck size={18} />
          Pemrosesan berlangsung lokal. Tutup laporan untuk melepas data aktif. File yang diunduh berada di
          perangkat Anda.
        </p>
      </dialog>
      <dialog ref={confirm} aria-labelledby="replace-title" onClose={() => setPending(undefined)}>
        <h2 id="replace-title">{pending === 'close' ? 'Tutup laporan?' : 'Ganti laporan?'}</h2>
        <p>
          Pilihan dan pengaturan yang belum disimpan akan hilang. Gunakan Simpan snapshot di bawah laporan untuk
          menyimpannya.
        </p>
        <div className="ps-inline">
          <button className="ps-btn" onClick={() => confirm.current?.close()}>
            Batal
          </button>
          <button
            className="ps-btn primary"
            onClick={() => {
              confirm.current?.close()
              replace(pending === 'close' ? undefined : pending)
            }}
          >
            {pending === 'close' ? 'Tutup' : 'Ganti'}
          </button>
        </div>
      </dialog>
    </>
  )
}
createRoot(document.getElementById('root')!).render(<App />)
