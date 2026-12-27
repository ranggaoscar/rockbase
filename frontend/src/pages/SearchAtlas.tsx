import { useEffect, useRef, useState } from 'react'
import { Link } from 'react-router-dom'
import { Upload } from 'lucide-react'
import { useWorkContext } from '@/lib/brandRegistry'
import { useAppStore } from '@/store/useAppStore'
import { isLocalMode } from '@/components/layout/nav'
import { seoApi, setSeoWorkspace, type Website } from '@/components/seo/api'
import { gscApi, errorMessage } from '@/components/seo/gscApi'
import { competitorApi } from '@/lib/competitors'
import AtlasBoard from '@/components/atlas/AtlasBoard'
import { evidence, snapshot, domain, type Evidence, type Snapshot } from '@/components/atlas/model'
import { accepts, importAtlas, importMessage } from '@/components/atlas/import'

export default function SearchAtlas() {
  const ctx = useWorkContext()
  return (
    <section className="space-y-4">
      <h1 className="sr-only">Search Atlas</h1>
      {!isLocalMode ? (
        <div className="panel space-y-3 p-6">
          <p>Search Atlas memakai data Search Console privat di Local Mode.</p>
          <Link className="text-patina underline" to="/seo?tab=competitors">
            Lihat kompetitor di Server Mode
          </Link>
        </div>
      ) : (
        <LocalAtlas
          key={JSON.stringify([ctx.workspaceId, ctx.brandKey, ctx.registry.status])}
          workspace={ctx.registry.status === 'ready' ? ctx.workspaceId : ''}
          brand={ctx.brandKey}
          brandName={ctx.brand?.name}
          preferred={ctx.websiteId}
        />
      )}
    </section>
  )
}
function LocalAtlas({
  workspace,
  brand,
  preferred,
  brandName,
}: {
  workspace: string
  brand: string
  preferred: string
  brandName?: string
}) {
  const setContext = useAppStore((s) => s.setContext)
  const [sites, setSites] = useState<Website[]>()
  const [file, setFile] = useState<Snapshot>()
  const [issue, setIssue] = useState('')
  const [registryError, setRegistryError] = useState(false)
  const [days, period] = useState<7 | 28>(28)
  const [attempt, retry] = useState(0)
  const [generation, next] = useState(0)
  const seq = useRef(0)
  useEffect(() => {
    if (!workspace) return
    let live = true
    setSeoWorkspace(workspace)
    seoApi
      .websites()
      .then(({ data }) => {
        if (live)
          setSites(
            data.filter(
              (s) => (!s.workspace_id || s.workspace_id === workspace) && (!brand || s.brand_key === brand),
            ),
          )
      })
      .catch(() => {
        if (live) setRegistryError(true)
      })
    return () => {
      live = false
    }
  }, [workspace, brand, attempt])
  const site = preferred ? sites?.find((s) => s.id === preferred) : sites?.[0]
  async function read(files: File[]) {
    const n = ++seq.current
    setIssue('')
    try {
      const loaded = await importAtlas(files)
      if (n === seq.current) {
        next((v) => v + 1)
        setFile(loaded)
      }
    } catch (error) {
      if (n === seq.current) setIssue(importMessage(error) + (file ? ' Data aktif dipertahankan.' : ''))
    }
  }
  return (
    <div className="flex flex-wrap items-center gap-2 text-sm">
      {!file && (
        <>
          <select
            className="min-w-0 max-w-full rounded-lg border bg-card px-3 py-2"
            aria-label="Website"
            value={site?.id || ''}
            onChange={(e) => setContext({ websiteId: e.target.value })}
          >
            {!site && <option value="">Pilih website</option>}
            {sites?.map((s) => (
              <option key={s.id} value={s.id}>
                {domain(s.base_url)}
              </option>
            ))}
          </select>
          <select
            aria-label="Periode"
            className="rounded-lg border bg-card px-3 py-2"
            value={days}
            onChange={(e) => period(Number(e.target.value) as 7 | 28)}
          >
            <option value="7">7 hari</option>
            <option value="28">28 hari</option>
          </select>
        </>
      )}
      {file && (
        <button
          className="rounded-lg border px-3 py-2"
          onClick={() => {
            seq.current++
            setFile(undefined)
            setIssue('')
          }}
        >
          ← Kembali ke data situs
        </button>
      )}
      <label className="relative flex cursor-pointer items-center gap-2 rounded-lg border px-3 py-2 focus-within:ring-2">
        <Upload size={15} /> Impor GSC / snapshot
        <input
          type="file"
          className="sr-only"
          accept={accepts}
          multiple
          onChange={(e) => {
            const files = Array.from(e.target.files ?? [])
            if (files.length) void read(files)
            e.target.value = ''
          }}
        />
      </label>
      {!file && (
        <Link to="/seo?tab=search" className="ml-auto text-patina underline">
          Pengaturan GSC
        </Link>
      )}
      {issue && <p role="alert">{issue}</p>}
      {file ? (
        <AtlasBoard
          key={'file' + generation}
          data={file}
          references={file.references ?? []}
          name=""
          source={file.file ? 'Impor · ' + file.file.format : 'File lokal · belum diverifikasi'}
          rivalStatus="Catatan dari snapshot yang diimpor."
          offline
        />
      ) : site ? (
        <Connected
          key={JSON.stringify([workspace, site.id, site.brand_key, days])}
          workspace={workspace}
          site={site}
          name={brandName || site.brand_key || site.name}
          days={days}
        />
      ) : (
        <div className="panel space-y-3 p-6">
          {registryError || !workspace ? (
            <p>
              Daftar website belum tersedia. Impor ZIP, CSV, XLSX, atau snapshot lokal.{' '}
              {registryError && (
                <button
                  className="underline"
                  onClick={() => {
                    setRegistryError(false)
                    retry((a) => a + 1)
                  }}
                >
                  Coba lagi
                </button>
              )}
            </p>
          ) : !sites ? (
            'Memuat website…'
          ) : sites.length ? (
            'Pilih website dalam brand ini.'
          ) : (
            <Link className="underline" to="/seo">
              Tambahkan website di SEO Intelligence →
            </Link>
          )}
        </div>
      )}
    </div>
  )
}

function Connected({
  workspace,
  site,
  name,
  days,
}: {
  workspace: string
  site: Website
  name: string
  days: 7 | 28
}) {
  const [data, report] = useState<Snapshot>()
  const [status, setStatus] = useState('Membaca cache Search Console…')
  const [busy, loading] = useState(true)
  const [refs, setRefs] = useState<Evidence[]>([])
  const [rivalStatus, rivalMessage] = useState('Memuat snapshot kompetitor…')
  const [attempt, retry] = useState(0)
  const request = useRef(0)
  useEffect(() => {
    const owner = site.brand_key
    if (!owner) {
      rivalMessage('Pilih brand pada website sebelum membandingkan kompetitor.')
      return
    }
    const control = new AbortController()
    const signal = control.signal
    async function read() {
      const { data } = await competitorApi.list(workspace, owner!, signal)
      const matched = data.filter((r) => r.workspace_id === workspace && r.brand_key === owner)
      const found: Evidence[] = []
      let failed = 0
      for (const rival of matched) {
        if (signal.aborted) return
        try {
          const res = (await competitorApi.findings(workspace, rival.id, undefined, signal)).data
          if (
            res.competitor.workspace_id !== workspace ||
            res.competitor.brand_key !== owner ||
            String(res.competitor.id) !== String(rival.id) ||
            res.scan?.status !== 'completed'
          ) {
            failed++
            continue
          }
          found.push(...evidence(res))
        } catch {
          failed++
        }
      }
      if (!signal.aborted) {
        setRefs(found)
        rivalMessage(
          matched.length +
            ' situs terdaftar · ' +
            found.length +
            ' halaman teramati · ' +
            failed +
            ' snapshot belum tersedia.',
        )
      }
    }
    read().catch(() => {
      if (!signal.aborted) rivalMessage('Snapshot kompetitor tidak bisa dibaca.')
    })
    return () => control.abort()
  }, [workspace, site.brand_key, attempt])
  async function read(sync = false) {
    const n = ++request.current
    loading(true)
    setStatus(sync ? 'Sinkronisasi Google…' : 'Membaca cache Search Console…')
    try {
      const session = (await gscApi.status()).data
      if (n !== request.current) return
      if (!session.connected) {
        report(undefined)
        setStatus('Hubungkan Google dan pilih properti untuk situs ini.')
        return
      }
      const res = (await (sync ? gscApi.atlas(workspace, site.id, days) : gscApi.report(workspace, site.id, days)))
        .data
      if (n !== request.current) return
      if (!res) {
        report(undefined)
        setStatus('Belum ada laporan. Sinkronkan Atlas untuk mengambil data.')
        return
      }
      if (
        res.mapping.workspaceId !== workspace ||
        String(res.mapping.websiteId) !== site.id ||
        (res.mapping.brandKey || null) !== (site.brand_key || null)
      ) {
        report(undefined)
        setStatus('Pemetaan GSC berubah. Pilih ulang properti di pengaturan GSC.')
        return
      }
      report(snapshot(res))
      setStatus(
        'Data Web terakhir ' +
          (res.freshness?.lastReturnedDate || '—') +
          ' · cache 6 jam.' +
          (!res.atlas
            ? ' Sinkronkan Atlas untuk memuat detail.'
            : !res.atlas.ai
              ? ' Data AI tidak tersedia.'
              : ''),
      )
    } catch (e) {
      if (n === request.current) setStatus(errorMessage(e, 'Gagal memuat Google. Periksa koneksi.'))
    } finally {
      if (n === request.current) loading(false)
    }
  }
  useEffect(() => {
    void read()
    return () => {
      request.current++
    }
  }, [workspace, site.id, days])
  return (
    <>
      <div className="contents">
        <button
          className="rounded-lg bg-primary px-4 py-2 font-medium text-primary-foreground disabled:opacity-50"
          disabled={busy}
          onClick={() => {
            retry((v) => v + 1)
            void read(true)
          }}
        >
          Sinkronkan Atlas
        </button>
        <span role="status" className="w-full text-xs text-muted-foreground">
          {status}
        </span>
      </div>
      {data ? (
        <AtlasBoard
          key={data.property}
          data={data}
          name={name}
          source="Google Search Console"
          references={refs}
          rivalStatus={rivalStatus}
        />
      ) : (
        !busy && (
          <div className="panel space-y-3 p-6">
            <h2 className="text-lg font-semibold">Mulai dari data situs sendiri</h2>
            <p>
              Hubungkan akun dengan akses baca, petakan properti, lalu sinkronkan Atlas. Snapshot JSON juga bisa
              dibuka di komputer ini tanpa mengunggah file.
            </p>
            <div className="flex flex-wrap gap-4 text-patina underline">
              <Link to="/setup/google">Hubungkan Google</Link>
              <Link to="/seo?tab=search">Petakan properti</Link>
              <Link to="/seo?tab=competitors">Periksa kompetitor</Link>
            </div>
          </div>
        )
      )}
    </>
  )
}
