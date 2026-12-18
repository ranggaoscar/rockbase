import { useEffect, useRef, useState } from 'react'
import { ChevronDown, Pause, Play } from 'lucide-react'
import api from '@/lib/api'
import { Button } from '@/components/ui/button'
import { cn } from '@/lib/utils'

type ReelMode = 'direct_only' | 'disable_meta_ai' | 'allow_meta_ai'
type Job = {
  reelPublish?: ReelMode | null
  jobId: string; username: string; phone: string; phoneId: string; phoneStatus: string; slot: string
  loginRequired: boolean; status: string; verificationResult: string | null; mediaKind: 'PHOTO' | 'REEL'
  notBefore: string | null; crossed: boolean; waiting: boolean
  /** Null when the operator may queue this post again; otherwise why not. */
  retryBlock?: string | null
  reconcile?: { state: 'pending' | 'exhausted' | 'confirmed'; manual?: boolean; attempts: number; limit: number; nextAt: string | null } | null
  draft?: 'discarded' | 'saved' | null
}
type Campaign = {
  reelPublishMode?: ReelMode | null
  key: string; publishApproved: boolean; rejectedCount: number; resumable: number; revision: string; plan: Job[]
}
type View = { batches: { key: string; total: number }[]; selected: Campaign | null }
type Action = 'pause' | 'resume'
const endpoint = '/android/devices/campaigns'
const time = new Intl.DateTimeFormat('id-ID', { timeZone: 'Asia/Jakarta', day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' })
const phoneLabels: Record<string, string> = { READY: 'Siap', BUSY: 'Sibuk', OFFLINE: 'Terputus', BOOTING: 'Menghubungkan',
  ATTENTION: 'Periksa HP', ERROR: 'Gangguan', DISABLED: 'Nonaktif' }
const running = (j: Job) => ['RUNNING', 'READY_TO_PUBLISH', 'PUBLISHING'].includes(j.status)
const canPause = (j: Job) => !j.crossed && ['QUEUED', 'RUNNING', 'READY_TO_PUBLISH'].includes(j.status)
const review = (j: Job) => ['FAILED', 'INTERRUPTED', 'AMBIGUOUS', 'NEEDS_ATTENTION', 'READY_FOR_REAL_POST'].includes(j.status)
  || (j.crossed && !['PUBLISHING', 'COMPLETED'].includes(j.status))
  || ['ACCOUNT_MISSING', 'SLOT_LOGIN_REQUIRED'].includes(j.verificationResult ?? '')
const filters = {
  'Semua': () => true,
  'Antrean': (j: Job) => ['QUEUED', 'PAUSED'].includes(j.status),
  'Login ulang': (j: Job) => j.loginRequired,
  'Perlu dicek': review,
  'Dilewati': (j: Job) => j.status === 'SKIPPED',
}
function autoReel(job: Job, batch: Campaign) {
  return batch.publishApproved && job.mediaKind === 'REEL' && !!job.reelPublish && job.reelPublish === batch.reelPublishMode
}
function mediaLabel(job: Job, batch: Campaign) {
  if (job.mediaKind !== 'REEL') return 'Foto'
  if (!job.reelPublish) return 'Reel · manual'
  if (job.crossed || job.status === 'SKIPPED' || review(job)) return 'Reel'
  return autoReel(job, batch) ? 'Reel · otomatis' : 'Reel · izin berubah'
}
function publishNotice(batch: Campaign, resume = false) {
  if (!batch.publishApproved) return 'Publikasi otomatis nonaktif.'
  const pending = batch.plan.filter(j => !j.crossed && (j.status === 'PAUSED' || (!resume && canPause(j))))
  const photos = pending.some(j => j.mediaKind === 'PHOTO')
  const reels = pending.some(j => autoReel(j, batch))
  if (!reels && !photos) return pending.length ? 'Reel perlu ditinjau manual.' : ''
  const kind = photos && reels ? 'Foto dan Reel yang disetujui' : photos ? 'Foto' : 'Reel yang disetujui'
  const note = `${kind} bisa terbit otomatis saat jadwal tiba.`
  if (!reels) return pending.some(j => j.mediaKind === 'REEL') ? `${note} Reel perlu ditinjau manual.` : note
  if (batch.reelPublishMode === 'direct_only') return `${note} Jika muncul pilihan audio, RockBase berhenti.`
  const choice = batch.reelPublishMode === 'disable_meta_ai' ? 'menolak' : 'mengizinkan'
  return `${note} Jika diminta, RockBase ${choice} penggunaan audio asli di Meta AI untuk Reel ini dan berikutnya di akun tersebut.`
}
function label(j: Job) {
  if (j.status === 'COMPLETED') {
    if (j.verificationResult === 'MANUAL_CONFIRMED') return 'Selesai · diposting manual, terkonfirmasi'
    return j.verificationResult === 'RECONCILED' ? 'Selesai · terkonfirmasi saat cek ulang' : 'Selesai'
  }
  if (j.status === 'PUBLISHING') return 'Memeriksa hasil kirim'
  if (j.status === 'AMBIGUOUS' && j.reconcile?.state === 'pending') {
    return `Dicek ulang otomatis${j.reconcile.nextAt ? ` ${time.format(new Date(j.reconcile.nextAt))}` : ''} · jangan kirim ulang`
  }
  if (j.status === 'AMBIGUOUS' || j.crossed) return 'Cek hasil di Instagram · jangan kirim ulang'
  if (j.verificationResult === 'BATCH_PAUSED') return 'Jeda saat diproses · cek draft di HP'
  if (j.verificationResult === 'REEL_AUDIO_REVIEW' || j.verificationResult === 'REEL_MANUAL_REVIEW') {
    if (j.draft === 'discarded') return j.verificationResult === 'REEL_AUDIO_REVIEW' ? 'Butuh izin audio · HP sudah bersih' : 'Belum bisa disiapkan · HP sudah bersih'
    const next = j.reconcile?.manual && j.reconcile.state === 'pending' && j.reconcile.nextAt ? ` · dicek ${time.format(new Date(j.reconcile.nextAt))}` : ''
    if (j.draft === 'saved') return `Draf Reel di HP · selesaikan manual${next}`
    return j.verificationResult === 'REEL_AUDIO_REVIEW' ? `Cek audio Reel di HP${next}` : `Tinjau Reel di HP${next}`
  }
  if (j.status === 'READY_FOR_REAL_POST') return 'Draft siap · belum dibagikan'
  if (j.status === 'SKIPPED') {
    if (j.verificationResult === 'ACCOUNT_MISSING') return 'Dilewati · akun tidak terlihat saat scan'
    if (j.verificationResult === 'SLOT_LOGIN_REQUIRED') return 'Dilewati · periksa sesi aplikasi'
    if (j.verificationResult === 'SECURITY_LOGIN_REQUIRED') return j.loginRequired ? 'Dilewati' : 'Dilewati · saat itu belum login'
    return 'Dilewati'
  }
  if (j.status === 'PAUSED') return 'Dijeda'
  if (j.status === 'QUEUED') {
    if (['OFFLINE', 'ERROR', 'ATTENTION', 'BOOTING'].includes(j.phoneStatus)) return 'Menunggu HP'
    return j.waiting ? 'Menunggu giliran' : 'Dalam antrean'
  }
  if (running(j)) return 'Menyiapkan posting'
  return j.status === 'FAILED' ? 'Gagal · periksa HP' : j.status === 'INTERRUPTED' ? 'Terhenti · periksa HP' : 'Perlu dicek'
}

export default function CampaignMonitor() {
  const [key, setKey] = useState('')
  const [view, setView] = useState<View>()
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState(false)
  const [reload, setReload] = useState(0)
  const [notice, setNotice] = useState('')
  const [open, setOpen] = useState(false)
  const [filter, setFilter] = useState<keyof typeof filters>('Semua')
  const [confirmation, setConfirmation] = useState<{ action: Action; batch: Campaign }>()
  const [retrying, setRetrying] = useState<Job>()
  const request = useRef(0)
  const lock = useRef(false)
  const batch = view?.selected?.key === key ? view.selected : null

  useEffect(() => {
    if (busy) return
    const controller = new AbortController()
    let pending = false
    const load = async () => {
      if (pending || lock.current) return
      const seq = ++request.current
      pending = true
      try {
        const { data } = await api.get<View>(endpoint, { params: key ? { key } : {}, signal: controller.signal, timeout: 9000 })
        if (seq !== request.current || controller.signal.aborted) return
        setView(data)
        if (!key && data.selected) setKey(data.selected.key)
        setError(false)
      } catch {
        if (!controller.signal.aborted && seq === request.current) { setError(true); setConfirmation(undefined) }
      } finally { pending = false }
    }
    void load()
    const timer = window.setInterval(load, 6000)
    return () => { controller.abort(); window.clearInterval(timer) }
  }, [key, busy, reload])

  async function apply() {
    if (!confirmation || !batch || confirmation.batch.key !== key || lock.current || error) return
    const { action } = confirmation
    lock.current = true
    ++request.current
    setBusy(true); setNotice('')
    try {
      const { data } = await api.post<View>(`${endpoint}/${encodeURIComponent(key)}/${action}`,
        { confirm: action, revision: confirmation.batch.revision }, { timeout: 12000 })
      setView(data)
      setNotice(action === 'pause' ? 'Jeda diterapkan. Periksa draft yang terhenti.' : 'Antrean dilanjutkan sesuai jadwal.')
    } catch {
      setError(true); setNotice('Perubahan belum terkonfirmasi. Periksa status terbaru sebelum mencoba lagi.')
    } finally { setConfirmation(undefined); lock.current = false; setBusy(false) }
  }

  async function applyRetry(job: Job) {
    if (!batch || lock.current || error) return
    lock.current = true
    ++request.current
    setBusy(true); setNotice('')
    try {
      const { data } = await api.post<{ message?: string }>(`${endpoint}/${encodeURIComponent(key)}/retry/${encodeURIComponent(job.jobId)}`,
        { confirm: 'retry' }, { timeout: 15000 })
      setNotice(data.message ?? 'Posting masuk antrean lagi.')
    } catch (err) {
      const reason = (err as { response?: { data?: { error?: string } } })?.response?.data?.error
      setNotice(reason ?? 'Kirim ulang belum berhasil. Periksa status terbaru.')
    } finally { setRetrying(undefined); lock.current = false; setBusy(false); setReload(n => n + 1) }
  }

  const jobs = batch?.plan ?? []
  const phones = new Map<string, Job[]>()
  for (const j of jobs) {
    if (!phones.has(j.phoneId)) phones.set(j.phoneId, [])
    phones.get(j.phoneId)!.push(j)
  }
  const done = jobs.filter(j => j.status === 'COMPLETED').length
  const paused = jobs.filter(j => j.status === 'PAUSED').length
  const login = jobs.filter(filters['Login ulang']).length
  const active = jobs.filter(running).length
  const queued = jobs.filter(j => j.status === 'QUEUED').length
  const skipped = jobs.filter(filters.Dilewati).length
  const retryable = jobs.filter(j => j.retryBlock === null).length
  // These totals partition the jobs. The filters below can overlap (e.g. missing + skipped).
  const attention = jobs.length - done - active - paused - queued - skipped
  const confirmResume = confirmation?.action === 'resume'
  return <section aria-label="Campaign Monitor" className="min-w-0 rounded-2xl border border-border bg-card px-4 py-4 sm:px-5">
    <div className="flex flex-wrap items-center gap-3">
      <h2 className="font-display text-xl font-semibold">Campaign Monitor</h2>
      {view?.batches.length ? <select aria-label="Pilih campaign" value={key} disabled={busy}
        className="h-10 w-full min-w-0 max-w-full rounded-lg border border-border bg-background px-2 text-sm focus-visible:ring-2 focus-visible:ring-ring sm:w-72"
        onChange={e => { ++request.current; setConfirmation(undefined); setNotice(''); setKey(e.target.value); setFilter('Semua') }}>
        {view.batches.map(b => <option value={b.key} key={b.key}>{b.key} ({b.total})</option>)}
      </select> : null}
      {batch && <div className="flex flex-wrap items-center gap-2 sm:ml-auto">
        {jobs.some(canPause) && <Button variant="outline" disabled={busy || error} onClick={() => { setNotice(''); setConfirmation({ action: 'pause', batch }) }}><Pause />Jeda</Button>}
        {batch.resumable > 0 && <Button disabled={busy || error} onClick={() => { setNotice(''); setConfirmation({ action: 'resume', batch }) }}><Play />Lanjutkan</Button>}
        <Button variant="ghost" aria-expanded={open} onClick={() => setOpen(!open)}>{open ? 'Tutup detail' : 'Lihat detail'}<ChevronDown className={open ? 'rotate-180' : ''} /></Button>
      </div>}
    </div>
    {error && <div role="alert" className="mt-2 text-sm text-amber-300">Data belum diperbarui. Kontrol dikunci sampai tersambung kembali.
      <Button variant="link" onClick={() => { setKey(''); setFilter('Semua'); setReload(n => n + 1) }}>Muat terbaru</Button></div>}
    {notice && <p role="status" className="mt-2 text-sm">{notice}</p>}
    {!batch && !error && <p className="mt-2 text-sm text-muted-foreground">{view && !view.batches.length ? 'Belum ada campaign HP dari Hermes.' : 'Memuat campaign…'}</p>}
    {batch && <>
      {confirmation && <div className="mt-3 space-y-3 rounded-lg bg-secondary p-3 text-sm" role="group" aria-label="Konfirmasi campaign">
        <p className="break-all font-semibold">{key}</p>
        <p>{confirmResume ? `Kembalikan ${confirmation.batch.resumable} posting ke antrean? ${publishNotice(confirmation.batch, true)} Posting yang dilewati tidak diulang.`
          : 'Jeda antrean ini? Draft yang sedang disiapkan perlu diperiksa manual. Posting yang sudah masuk tahap kirim tidak bisa ditarik.'}</p>
        <div className="flex flex-wrap gap-2"><Button variant="outline" disabled={busy} onClick={() => setConfirmation(undefined)}>Batal</Button>
          <Button disabled={busy} variant={confirmResume && confirmation.batch.publishApproved ? 'ember' : 'default'} onClick={apply}>{busy ? 'Menyimpan…' : confirmResume ? 'Ya, lanjutkan antrean' : 'Ya, jeda'}</Button></div>
      </div>}
      {retrying && <div className="mt-3 space-y-3 rounded-lg bg-secondary p-3 text-sm" role="group" aria-label="Konfirmasi kirim ulang">
        <p className="break-all"><strong>@{retrying.username}</strong> · {retrying.phone}</p>
        <p>Kirim ulang posting ini? RockBase mengantrekan satu percobaan baru dengan konten yang sama. Jatah tetap satu kali Bagikan per akun per hari.</p>
        <div className="flex flex-wrap gap-2"><Button variant="outline" disabled={busy} onClick={() => setRetrying(undefined)}>Batal</Button>
          <Button disabled={busy} onClick={() => applyRetry(retrying)}>{busy ? 'Menyimpan…' : 'Ya, kirim ulang'}</Button></div>
      </div>}
      <div role="group" aria-label="Progres posting" className="mt-3 flex flex-wrap items-center gap-x-4 gap-y-1 text-sm tabular-nums">
        <strong>{done}/{jobs.length} selesai</strong><span>{phones.size} HP</span>
        {active > 0 && <span className="text-sky-300">{active} diproses</span>}
        <span>{queued} antre</span>
        {paused > 0 && <span>{paused} dijeda</span>}
        <span>{skipped} dilewati</span>
        {retryable > 0 && <span className="text-amber-300">{retryable} bisa dikirim ulang</span>}
        {attention > 0 && <span className="text-amber-300">{attention} perlu tindakan</span>}
      </div>
      <div className="mt-2 flex flex-wrap gap-x-4 gap-y-1 text-sm">
        {login > 0 && <button className="font-medium text-amber-300 underline underline-offset-4" onClick={() => { setOpen(true); setFilter('Login ulang') }}>{login} perlu login ulang</button>}
        <p className="text-muted-foreground">{publishNotice(batch)}{batch.rejectedCount > 0 && ` ${batch.rejectedCount} entri ditolak sebelum masuk antrean.`}</p>
      </div>
      {open && <div className="mt-4 border-t border-border pt-3">
        <div className="flex flex-wrap gap-1" aria-label="Filter posting" role="group">{(Object.keys(filters) as (keyof typeof filters)[]).map(name =>
          <Button key={name} size="sm" className="h-9 px-2 text-sm sm:px-3" aria-pressed={filter === name} variant={filter === name ? 'secondary' : 'ghost'} onClick={() => setFilter(name)}>{name} ({jobs.filter(filters[name]).length})</Button>)}</div>
        {filter === 'Login ulang' && <p className="mt-3 text-sm">Login manual di aplikasi yang tertera. Buka profilnya, lalu pilih Verifikasi di bagian HP di bawah.</p>}
        {!jobs.some(filters[filter]) && <p className="mt-4 text-sm text-muted-foreground">Tidak ada posting untuk filter ini.</p>}
        {Array.from(phones, ([id, group]) => {
          const visible = group.filter(filters[filter])
          if (!visible.length) return null
          const phone = group[0]
          return <section key={id} className="mt-4">
            <div className="flex flex-wrap items-baseline gap-x-3 rounded-lg bg-background px-3 py-2 text-sm">
              <strong className="break-all text-base">{phone.phone}</strong><span className={cn(phone.phoneStatus === 'READY' ? 'text-primary' : phone.phoneStatus === 'BUSY' ? 'text-sky-300' : 'text-amber-300')}>{phoneLabels[phone.phoneStatus] ?? phone.phoneStatus}</span>
              <span className="ml-auto text-muted-foreground">{group.filter(j => j.status === 'COMPLETED').length}/{group.length} selesai</span>
            </div>
            <ul className="divide-y divide-border">{visible.map(j => <li key={j.jobId} className="grid items-center gap-x-3 gap-y-1 px-1 py-3 text-sm sm:grid-cols-[minmax(0,1fr)_minmax(0,1fr)_10rem] sm:px-3">
              <div className="min-w-0"><span className="break-all text-base font-medium">@{j.username}</span><span className="block text-muted-foreground">{j.slot} · {mediaLabel(j, batch)}</span></div>
              <div className={cn(review(j) || j.loginRequired ? 'text-amber-300' : j.status === 'COMPLETED' ? 'text-primary' : running(j) && 'text-sky-300')}>{label(j)}{j.loginRequired && <strong className="block font-medium">Perlu login ulang</strong>}
                {j.retryBlock === null && <Button size="sm" variant="outline" className="mt-1 h-7 px-2 text-xs" disabled={busy || error}
                  onClick={() => { setNotice(''); setConfirmation(undefined); setRetrying(j) }}>Kirim ulang</Button>}
                {j.retryBlock && ['FAILED', 'INTERRUPTED', 'NEEDS_ATTENTION', 'SKIPPED'].includes(j.status) && !j.loginRequired
                  && <span className="block text-xs text-muted-foreground">{j.retryBlock}</span>}</div>
              <span className="text-muted-foreground sm:text-right">{j.notBefore ? `Jadwal ${time.format(new Date(j.notBefore))} WIB` : 'Tanpa jadwal'}</span>
            </li>)}</ul>
          </section>
        })}
      </div>}
    </>}
  </section>
}