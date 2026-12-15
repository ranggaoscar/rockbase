import { createPortal } from 'react-dom'
import { useSearchParams } from 'react-router-dom'
import { useCallback, useEffect, useRef, useState } from 'react'
import { ArrowLeft, Check, Circle, Home, Link2, Loader2, Plug, RefreshCw, ScanSearch, Signal, Usb, Wifi, X } from 'lucide-react'
import api from '@/lib/api'
import { Button } from '@/components/ui/button'
import CampaignMonitor from '@/components/farm/CampaignMonitor'
import PhoneMirror from '@/components/farm/PhoneMirror'
import { PHONES_DESTINATION } from '@/lib/productNav'
import { cn } from '@/lib/utils'

function sejak(iso: string): string {
  const s = Math.max(0, Math.round((Date.now() - new Date(iso).getTime()) / 1000))
  if (s < 60) return 'baru saja'
  if (s < 3600) return `${Math.round(s / 60)} menit lalu`
  if (s < 86400) return `${Math.round(s / 3600)} jam lalu`
  return `${Math.round(s / 86400)} hari lalu`
}

interface Slot { userId: number; name: string; running: boolean; instagramInstalled: boolean }
interface Discovered {
  serial: string; state: string; authorized: boolean; model: string | null; manufacturer: string | null
  androidVersion: string | null; miuiVersion: string | null; network: 'WIFI' | 'CELLULAR' | 'NONE' | null; wifiSsid: string | null
  batteryLevel: number | null; batteryTempC: number | null; users: Slot[]
  registeredDeviceId: string | null; registeredName: string | null; hint: string | null
}
interface Lease { ownerId: string; jobId: string; expiresAt: string }
export interface PhoneDevice {
  screenOff?: boolean; enabled?: boolean
  id: string; name: string; kind?: string; model?: string | null; status: string; adbSerial: string | null
  lastError?: string | null; lease?: Lease | null; queueCount?: number; _count: { accounts: number }
}
interface InvAccount { username: string; active: boolean; missing: boolean; rockbase: null | { id: string; engine: string; health: string; homeDeviceId: string | null; homeDeviceName?: string | null } }
interface InvSlot { userId: number; label: string; accounts: InvAccount[] }
interface ScanProgress { state: 'running' | 'done' | 'failed'; step: string | null; error: string | null; finishedAt: string | null }
interface LoginTarget { id: string; username: string; userId: number }
interface Inventory { loginRequired?: LoginTarget[]; checkSession?: LoginTarget[]; slots: InvSlot[]; lastScanAt: string | null; total: number; inRockBase: number; scan: ScanProgress | null }

const slotName = (userId: number, fallback?: string) => (userId === 0 ? 'Utama' : userId === 999 ? 'Dual app' : fallback || `User ${userId}`)

/** What the phone is doing right now, from status + lease + scan. */
function activity(device: PhoneDevice, inv?: Inventory | null): { label: string; tone: 'agent' | 'ok' | 'warn' | 'off'; detail?: string | null } {
  if (inv?.scan?.state === 'running') return { label: 'Agent sedang scan akun', tone: 'agent', detail: inv.scan.step }
  const owner = device.lease?.ownerId ?? ''
  if (owner.startsWith('operator:')) return { label: 'Dipegang operator', tone: 'warn' }
  if (device.status === 'BUSY' || (owner && !owner.startsWith('idle:'))) return { label: 'Agent bekerja', tone: 'agent', detail: device.lease ? `job ${device.lease.jobId.slice(0, 8)}` : null }
  if (device.status === 'OFFLINE') return { label: 'Tidak tersambung', tone: 'off', detail: 'Colok kabel USB dan buka kunci HP' }
  if (device.status === 'ATTENTION' || device.status === 'ERROR') return { label: 'Perlu dicek', tone: 'warn', detail: device.lastError?.replace(/^\[IG_(?:LOGOUT|REEL):\d+\] /, '') }
  return { label: device.queueCount ? `Siap · ${device.queueCount} antre` : 'Siap', tone: 'ok' }
}

const toneChip = {
  agent: 'bg-sky-400/10 text-sky-300 ring-1 ring-sky-400/30',
  ok: 'bg-patina/10 text-patina ring-1 ring-patina/25',
  warn: 'bg-amber-400/10 text-amber-300 ring-1 ring-amber-400/30',
  off: 'bg-white/[.05] text-muted-foreground ring-1 ring-white/10',
}

/**
 * A phone body around the live screen: brushed metal rim, thin black bezel, centred punch-hole
 * (where the Redmi's camera sits, so the mirrored status bar lines up), side keys and a faint glass
 * sheen. Every size is relative, so the same body works at 96 px and at 88vh.
 */
function Handset({ children, glow }: { children: React.ReactNode; glow?: boolean }) {
  return <div className="relative">
    <span aria-hidden className="absolute -right-[3px] top-[18%] h-[11%] w-[4px] rounded-r-[3px] bg-[linear-gradient(90deg,#24272d,#737985_60%,#3a3e46)] shadow-[1px_0_2px_rgba(0,0,0,.5)]" />
    <span aria-hidden className="absolute -right-[3px] top-[33%] h-[6.5%] w-[4px] rounded-r-[3px] bg-[linear-gradient(90deg,#24272d,#737985_60%,#3a3e46)] shadow-[1px_0_2px_rgba(0,0,0,.5)]" />
    <div className={cn('relative rounded-[14%/6.4%] bg-[linear-gradient(150deg,#8a909b_0%,#3a3e46_14%,#1b1d22_48%,#2a2d34_78%,#7b818c_100%)] p-[2.5px] transition-shadow duration-300',
      'shadow-[0_1px_0_rgba(255,255,255,.08)_inset,0_40px_70px_-34px_rgba(0,0,0,.95),0_12px_24px_-12px_rgba(0,0,0,.7)]',
      glow && 'shadow-[0_0_0_1px_rgba(56,189,248,.55),0_0_32px_-4px_rgba(56,189,248,.45),0_40px_70px_-34px_rgba(0,0,0,.95)]')}>
      <div className="rounded-[13.4%/6.1%] bg-[#040405] p-[3.2%]">
        <div className="relative overflow-hidden rounded-[10.5%/4.8%] bg-black">
          {children}
          <span aria-hidden className="pointer-events-none absolute left-1/2 top-[1.3%] aspect-square w-[4.4%] -translate-x-1/2 rounded-full bg-[radial-gradient(circle_at_35%_35%,#2a3140_0%,#07080a_55%)] ring-1 ring-white/[.06]" />
          <span aria-hidden className="pointer-events-none absolute inset-0 bg-[linear-gradient(118deg,rgba(255,255,255,.075)_0%,rgba(255,255,255,.02)_26%,rgba(255,255,255,0)_40%)]" />
        </div>
      </div>
    </div>
  </div>
}

function AccountRow({ a, deviceId, onMap, busy }: { a: InvAccount; deviceId: string; onMap: (u: string, move: boolean) => void; busy: boolean }) {
  const rb = a.rockbase
  const here = rb?.engine === 'android' && rb.homeDeviceId === deviceId
  const elsewhere = rb?.engine === 'android' && rb.homeDeviceId && rb.homeDeviceId !== deviceId
  return <li className={cn('flex items-center gap-2.5 py-1.5', a.missing && 'opacity-45')}>
    <span className={cn('flex h-7 w-7 shrink-0 items-center justify-center rounded-full text-xs font-semibold uppercase',
      a.active ? 'bg-patina/20 text-patina ring-1 ring-patina/50' : 'bg-white/[.06] text-muted-foreground')}>{a.username.slice(0, 1)}</span>
    <span className="min-w-0 flex-1 truncate text-[15px]">@{a.username}{a.active && <span className="ml-2 hidden rounded-full bg-patina/10 px-2 py-0.5 align-middle text-xs text-patina sm:inline">aktif saat scan</span>}</span>
    {a.missing ? <span className="text-xs text-muted-foreground">tidak terlihat lagi</span>
      : here ? <Check className="h-4 w-4 shrink-0 text-patina/80" aria-label="Terhubung" />
      : elsewhere ? <span className="inline-flex items-center gap-2 text-xs text-muted-foreground">di {rb?.homeDeviceName || 'HP lain'}
          <button type="button" disabled={busy} onClick={() => onMap(a.username, true)} title="Akun ini juga login di HP ini. Agent akan memakai HP ini."
            className="rounded-full border border-border px-2.5 py-0.5 text-foreground transition-colors hover:border-patina/60 disabled:opacity-50">Pindah ke sini</button></span>
      : <button type="button" disabled={busy} onClick={() => onMap(a.username, false)} title={rb ? 'Sekarang diposting lewat browser. Pindahkan ke HP ini.' : 'Belum ada di RockBase. Tambahkan dan posting lewat HP ini.'}
          className={cn('rounded-full px-2.5 py-0.5 text-xs transition-colors disabled:opacity-50', rb ? 'border border-border text-muted-foreground hover:border-patina/60 hover:text-foreground' : 'bg-amber-400/10 text-amber-300 hover:bg-amber-400/20')}>
          {rb ? 'Hubungkan' : 'Baru · hubungkan'}</button>}
  </li>
}

function ScreenOffSwitch({ device, onChanged }: { device: PhoneDevice; onChanged: () => void }) {
  const [pending, setPending] = useState(false)
  const [error, setError] = useState('')
  const enabled = device.screenOff === true
  const blocked = !!device.lease || device.enabled === false || (device.status !== 'READY' && !(enabled && device.status === 'OFFLINE'))
  async function toggle() {
    if (pending || blocked) return
    setPending(true); setError('')
    try {
      const { data } = await api.post(`/android/devices/${device.id}/screen-off`, { enabled: !enabled })
      if (data.screenOff !== !enabled) throw new Error('Cek ulang pengaturan layar.')
      await onChanged()
    } catch (err: any) { setError(err.response?.data?.error || err.message) }
    finally { setPending(false) }
  }
  const help = pending ? (enabled ? 'Menonaktifkan…' : 'Menguji layar mati dan menyala kembali…')
    : enabled ? 'Layar mati saat posting, lalu menyala lagi. HP tetap terbuka.'
      : blocked ? 'Aktifkan saat HP siap dan tidak digunakan.' : 'Uji layar sebentar. Saat posting, hanya layar fisik yang mati.'
  return <div className="mt-3">
    <button type="button" role="switch" aria-checked={enabled} aria-label={`Screen Off otomatis · ${device.name}`}
      aria-describedby={`screen-off-${device.id}`} disabled={pending || blocked} onClick={toggle}
      className="flex min-h-10 items-center gap-2.5 rounded-md text-left text-sm font-medium focus-visible:outline focus-visible:outline-2 focus-visible:outline-patina disabled:opacity-60">
      <span aria-hidden="true" className={cn('flex h-5 w-9 shrink-0 items-center rounded-full p-0.5', enabled ? 'bg-patina' : 'bg-white/25')}>
        <span className={cn('h-4 w-4 rounded-full motion-safe:transition-transform', enabled ? 'translate-x-4 bg-background' : 'bg-foreground')} />
      </span>
      Screen Off otomatis
    </button>
    <p id={`screen-off-${device.id}`} role="status" className="text-xs leading-relaxed text-muted-foreground">{help}</p>
    {error && <p role="alert" className="mt-1 text-sm text-amber-300">{error}</p>}
  </div>
}

function PhoneBay({ device, info, onFocus, onChanged }: { device: PhoneDevice; info?: Discovered; onFocus: () => void; onChanged: () => void }) {
  const [inv, setInv] = useState<Inventory | null>(null)
  const [err, setErr] = useState('')
  const [verifying, setVerifying] = useState<string | null>(null)
  const requestId = useRef(0)
  const load = useCallback(async () => {
    const current = ++requestId.current
    try {
      const { data } = await api.get<Inventory>(`/android/devices/${device.id}/accounts`)
      if (current === requestId.current) setInv(data)
    } catch { /* keep last */ }
  }, [device.id])
  const running = inv?.scan?.state === 'running'
  useEffect(() => { void load(); const t = window.setInterval(load, running ? 1200 : 6000); return () => window.clearInterval(t) }, [load, running])

  const [mapping, setMapping] = useState(false)
  const [mapMsg, setMapMsg] = useState('')
  async function map(usernames: string[] | 'all', move = false) {
    setMapping(true); setMapMsg(''); setErr('')
    try {
      const { data } = await api.post<{ outcomes: { username: string; result: string; reason?: string }[] }>(`/android/devices/${device.id}/accounts/map`, usernames === 'all' ? { all: true } : { usernames, move })
      const ok = data.outcomes.filter((o) => ['mapped', 'created', 'moved'].includes(o.result)).length
      const skipped = data.outcomes.filter((o) => o.result === 'skipped')
      setMapMsg(`${ok} akun terhubung ke ${device.name}${skipped.length ? `. ${skipped.length} dilewati: ${skipped.map((s) => `@${s.username} (${s.reason})`).join('; ')}` : ''}`)
      await load()
    } catch (e: any) { setErr(e.response?.data?.error || e.message) }
    finally { setMapping(false) }
  }

  const identityProblem = (device.status === 'ATTENTION' || device.status === 'ERROR') && /identity|marker/i.test(device.lastError || '')
  async function reconnectIdentity() {
    setMapping(true); setErr(''); setMapMsg('')
    try { await api.post(`/android/devices/${device.id}/reconnect-identity`); setMapMsg(`${device.name} tersambung lagi.`) }
    catch (e: any) { setErr(e.response?.data?.error || e.message) }
    finally { setMapping(false) }
  }

  const logoutHold = device.status === 'ATTENTION' && /^\[IG_(?:LOGOUT|REEL):\d+\] /.test(device.lastError || '')
  const [checkingPhone, setCheckingPhone] = useState(false)
  async function checkPhone() {
    setCheckingPhone(true); setErr(''); setMapMsg('')
    try {
      const { data } = await api.post<{ device: PhoneDevice }>(`/android/devices/${device.id}/health`, { logoutHold: device.lastError })
      if (data.device.status === 'READY') setMapMsg(device.lastError?.startsWith('[IG_REEL:') ? 'HP siap. Reel tetap perlu ditinjau.' : 'HP siap. Akun yang keluar tetap perlu login ulang dan verifikasi.')
      else setErr('HP belum siap. Periksa koneksi dan profil Instagram yang terbuka.')
    } catch {
      setErr('HP belum siap. Tutup popup dan buka profil Instagram aktif di slot yang ditandai, lalu cek lagi.')
    } finally { onChanged(); setCheckingPhone(false) }
  }

  async function verifyLogin(target: LoginTarget) {
    setVerifying(target.id); setErr(''); setMapMsg('')
    try {
      const { data } = await api.post<{ detected: string }>(`/accounts/${target.id}/android/verify-identity`)
      setMapMsg(`@${data.detected} sudah terverifikasi. Postingan yang dilewati tidak dikirim ulang.`)
    } catch (error: unknown) {
      const detail = (error as { response?: { data?: { detected?: string } } }).response?.data
      setErr(detail?.detected ? `Yang aktif @${detail.detected}. Buka profil @${target.username} di ${slotName(target.userId)}, lalu verifikasi lagi.`
        : `Belum bisa memverifikasi @${target.username}. Pastikan HP tersambung dan profil yang benar sudah terbuka di ${slotName(target.userId)}.`)
    } finally { await load(); setVerifying(null) }
  }

  async function scan() {
    setErr('')
    try { await api.post(`/android/devices/${device.id}/scan-accounts`); await load() }
    catch (e: any) { setErr(e.response?.data?.error || e.message) }
  }

  const act = activity(device, inv)
  const offline = device.status === 'OFFLINE'
  const igSlots = (info?.users ?? []).filter((u) => u.instagramInstalled)
  const scanned = new Map((inv?.slots ?? []).map((s) => [s.userId, s]))
  const slotIds = [...new Set([...igSlots.map((s) => s.userId), ...scanned.keys()])].sort((a, b) => a - b)
  const present = (inv?.slots ?? []).flatMap((s) => s.accounts).filter((a) => !a.missing)
  const newCount = present.filter((a) => !a.rockbase).length
  const loginRequired = inv?.loginRequired ?? []
  const checkSession = inv?.checkSession ?? []
  const review = [...loginRequired, ...checkSession]
  const sessionGroups = [
    { label: 'Perlu login ulang', targets: loginRequired, title: `${loginRequired.length} akun perlu login ulang`,
      hint: 'Posting dilewati. Login manual di HP ini, buka profilnya, lalu verifikasi.' },
    { label: 'Periksa sesi', targets: checkSession, title: `Periksa sesi · ${checkSession.length} akun`,
      hint: 'Akun tidak terlihat saat scan. Posting dilewati. Buka profil di HP ini, lalu verifikasi.' },
  ]
  const mappedCount = present.filter((a) => a.rockbase?.engine === 'android' && a.rockbase.homeDeviceId === device.id).length
  const unmappedCount = present.length - mappedCount
  const readyCount = present.filter(a => a.rockbase?.engine === 'android' && a.rockbase.homeDeviceId === device.id && a.rockbase.health === 'HEALTHY').length

  return <article className="grid grid-cols-[96px_1fr] gap-x-4 gap-y-5 rounded-[28px] border border-border bg-card/60 p-4 sm:grid-cols-[minmax(0,250px)_1fr] sm:gap-x-6 sm:p-6">
    {/* The handset on its dock */}
    <div className="w-full sm:row-span-2 sm:mx-auto sm:max-w-[250px] sm:pt-1">
      <button type="button" onClick={onFocus} disabled={offline} className="group block w-full text-left focus-visible:outline-none" aria-label={`Buka layar ${device.name}`}>
        <Handset glow={act.tone === 'agent'}>
          {offline
            ? <div className="flex aspect-[9/20] flex-col items-center justify-center gap-2 text-white/40"><Usb className="h-6 w-6" /><span className="text-xs">Tidak tersambung</span></div>
            : <PhoneMirror deviceId={device.id} quality="thumb" className="aspect-[9/20] w-full rounded-none" />}
        </Handset>
      </button>
      <p className="mt-3 hidden text-center text-xs text-muted-foreground sm:block">{offline ? '' : 'Klik layar untuk memperbesar'}</p>
    </div>

    {/* What is inside the phone */}
    <div className="flex min-w-0 flex-col">
      <header className="min-w-0">
        <div className="flex flex-wrap items-center gap-x-3 gap-y-1.5">
          <h3 className="font-display text-xl font-semibold leading-tight sm:text-2xl">{device.name}</h3>
          <span className={cn('inline-flex items-center gap-1.5 rounded-full px-2.5 py-1 text-xs font-medium', toneChip[act.tone])}>
            <Circle className={cn('h-2 w-2 fill-current stroke-none', act.tone === 'agent' && 'animate-pulse')} />{act.label}
          </span>
        </div>
        <p className="mt-1.5 flex flex-wrap items-center gap-x-2.5 gap-y-1 text-sm text-muted-foreground">
          <span>{[device.model || info?.model, info?.androidVersion && `Android ${info.androidVersion}`].filter(Boolean).join(' · ')}</span>
          {info?.network === 'CELLULAR' && <span className="inline-flex items-center gap-1 text-patina"><Signal className="h-3.5 w-3.5" />Data seluler</span>}
          {info?.network === 'WIFI' && <span className="inline-flex items-center gap-1" title="Wi-Fi: IP sama dengan PC/kantor. Untuk produksi pakai data seluler."><Wifi className="h-3.5 w-3.5 text-amber-300" />{info.wifiSsid || 'Wi-Fi'}</span>}
          {info?.batteryLevel != null && <span className="tabular-nums">{info.batteryLevel}%{info.batteryTempC != null && ` · ${Math.round(info.batteryTempC)}°C`}</span>}
        </p>
        {act.detail && !identityProblem && act.tone !== 'ok' && <p className={cn('mt-2 text-sm', act.tone === 'agent' ? 'text-sky-300' : 'text-muted-foreground')}>{act.detail}</p>}
      </header>
      {typeof device.screenOff === 'boolean' && !identityProblem && <ScreenOffSwitch device={device} onChanged={onChanged} />}
      {identityProblem && <div className="mt-3 flex flex-wrap items-center gap-3 rounded-xl border border-amber-400/30 bg-amber-400/[.06] p-3 text-sm">
        <span className="min-w-0 flex-1">HP ini dikenali dengan identitas berbeda (pernah dipakai di komputer lain, atau di-reset). Pastikan ini memang {device.name}, lalu sambungkan lagi.</span>
        <Button size="sm" variant="outline" disabled={mapping} onClick={reconnectIdentity}>Sambungkan lagi</Button>
      </div>}

      <div className="mt-4 flex flex-wrap items-end justify-between gap-3 border-t border-border pt-4 sm:mt-5 sm:pt-5">
        <div>
          <p className="font-display text-4xl font-semibold tabular-nums leading-none">{inv?.lastScanAt || inv?.total ? inv.total : '—'}
            <span className="ml-2 align-middle font-sans text-base font-normal text-muted-foreground">akun terdeteksi</span></p>
          <p className="mt-1.5 text-sm text-muted-foreground">
            {inv?.lastScanAt ? <><span className="text-patina">{readyCount} terhubung ke HP ini</span>{unmappedCount ? ` · ${unmappedCount} belum dipetakan${newCount ? ` (${newCount} baru)` : ''}` : ''} · discan {sejak(inv.lastScanAt)}</> : 'Belum pernah discan'}
          </p>
        </div>
        <div className="flex flex-wrap gap-2">
        {!logoutHold && unmappedCount > 0 && !running && <Button onClick={() => map('all')} disabled={mapping || offline || !!verifying} className="gap-2">
          {mapping ? <Loader2 className="h-4 w-4 animate-spin" /> : <Link2 className="h-4 w-4" />}Hubungkan {unmappedCount} akun ke HP ini</Button>}
        {logoutHold ? <Button onClick={checkPhone} disabled={checkingPhone || mapping || running || !!verifying || !!device.lease} className="gap-2">
          {checkingPhone ? <Loader2 className="h-4 w-4 animate-spin" /> : <RefreshCw className="h-4 w-4" />}
          {checkingPhone ? 'Mengecek HP…' : 'Sudah ditutup, cek HP'}
        </Button> : <Button onClick={scan} variant={unmappedCount > 0 ? 'outline' : 'default'} disabled={offline || running || !!device.lease || !!verifying || act.tone === 'agent'} className="gap-2">
          {running ? <Loader2 className="h-4 w-4 animate-spin" /> : inv?.lastScanAt ? <RefreshCw className="h-4 w-4" /> : <ScanSearch className="h-4 w-4" />}
          {running ? 'Sedang scan…' : inv?.lastScanAt ? 'Scan ulang' : 'Scan akun di HP ini'}
        </Button>}
        </div>
      </div>
      {mapMsg && <p role="status" className="mt-3 rounded-lg border border-patina/30 bg-patina/10 p-2.5 text-sm">{mapMsg}</p>}
      {(err || inv?.scan?.state === 'failed') && <p role="alert" className="mt-3 rounded-lg border border-red-500/30 bg-red-500/10 p-2.5 text-sm text-red-300">{err || inv?.scan?.error}</p>}
    </div>

    <div className="col-span-2 min-w-0 sm:col-span-1 sm:col-start-2">
      {sessionGroups.map(({ label, targets, title, hint }) => targets.length > 0 && <section key={label} aria-label={label} className="mb-4 border-l-2 border-amber-400/70 pl-3 sm:pl-4">
        <h4 className="font-semibold text-amber-300">{title}</h4>
        <p className="mt-1 text-sm text-muted-foreground">{hint}</p>
        <ul className="mt-1 divide-y divide-border">
          {targets.map(target => <li key={target.id} className="flex items-center justify-between gap-3 py-2">
            <div className="min-w-0 text-[15px] font-medium [overflow-wrap:anywhere]">@{target.username}
              <span className="block text-sm font-normal text-muted-foreground sm:ml-3 sm:inline">{slotName(target.userId)}</span>
            </div>
            <Button size="sm" variant="outline" className="shrink-0" aria-label={`Verifikasi @${target.username}`}
              disabled={!!verifying || mapping || running || device.status !== 'READY' || !!device.lease}
              onClick={() => verifyLogin(target)}>{verifying === target.id ? 'Mengecek…' : 'Verifikasi'}</Button>
          </li>)}
        </ul>
      </section>)}
      <div className="grid gap-5 lg:grid-cols-2">
        {slotIds.map((userId) => {
          const s = scanned.get(userId)
          const visible = s?.accounts.filter(a => !review.some(t => t.userId === userId && t.id === a.rockbase?.id)) ?? []
          const present = visible.filter(a => !a.missing)
          const todo = present.filter((a) => !(a.rockbase?.engine === 'android' && a.rockbase.homeDeviceId === device.id)).length
          return <section key={userId} className="min-w-0 rounded-2xl bg-white/[.025] px-4 pb-2 pt-3">
            <h4 className="flex items-baseline justify-between gap-3 pb-1.5">
              <span className="font-semibold">{slotName(userId, info?.users.find((u) => u.userId === userId)?.name)}
                <span className="ml-2 font-normal text-muted-foreground">{s ? `${present.length} akun` : ''}</span></span>
              {s ? <span className={cn('text-sm', todo ? 'text-amber-300' : 'text-patina')}>{!present.length ? null : todo ? `${todo} belum terhubung` : 'Terhubung'}</span>
                : <span className="text-sm text-muted-foreground">Instagram terpasang</span>}
            </h4>
            {s ? <ul className="divide-y divide-white/[.04]">{visible.map((a) => <AccountRow key={a.username} a={a} deviceId={device.id} busy={mapping || !!verifying} onMap={(u, move) => map([u], move)} />)}</ul>
              : <p className="py-3 text-sm text-muted-foreground">Scan untuk melihat akun di slot ini.</p>}
          </section>
        })}
        {!slotIds.length && !offline && <p className="text-sm text-muted-foreground">Instagram belum terpasang di HP ini.</p>}
      </div>
    </div>
  </article>
}

function EmptySocket({ phone, onRegister, busy }: { phone?: Discovered; onRegister?: (name: string) => void; busy?: boolean }) {
  const [name, setName] = useState('')
  if (!phone) return <div className="flex items-center gap-4 rounded-[28px] border border-dashed border-border px-6 py-5">
    <span className="flex h-11 w-11 shrink-0 items-center justify-center rounded-full bg-white/[.04]"><Plug className="h-5 w-5 text-muted-foreground" /></span>
    <div>
      <p className="font-display text-lg font-semibold">Colok HP berikutnya</p>
      <p className="text-sm text-muted-foreground">Aktifkan USB debugging, colok kabel, lalu tap “Izinkan” di HP. HP muncul di sini otomatis.</p>
    </div>
  </div>
  const ig = phone.users.filter((u) => u.instagramInstalled)
  return <div className="flex flex-col gap-4 rounded-[28px] border border-sky-400/40 bg-sky-400/[.04] p-6 sm:flex-row sm:items-center">
    <Usb className="h-7 w-7 shrink-0 text-sky-300" />
    <div className="min-w-0 flex-1">
      <p className="font-display text-lg font-semibold">HP baru terdeteksi: {phone.model || phone.serial}</p>
      <p className="mt-1 text-sm text-muted-foreground">
        {phone.authorized ? [phone.androidVersion && `Android ${phone.androidVersion}`, ig.length ? `Instagram di ${ig.map((u) => slotName(u.userId, u.name)).join(' + ')}` : 'Instagram belum terpasang'].filter(Boolean).join(' · ') : phone.hint}
      </p>
    </div>
    {phone.authorized && onRegister && <div className="flex gap-2">
      <input aria-label="Nama HP" className="w-40 rounded-lg border border-border bg-background px-3 py-2 text-sm" placeholder={`HP-${phone.serial.slice(-4).toUpperCase()}`} value={name} onChange={(e) => setName(e.target.value)} />
      <Button disabled={busy} onClick={() => onRegister(name)}>{busy ? 'Menyambungkan…' : 'Sambungkan'}</Button>
    </div>}
  </div>
}

export default function PhoneWall({ devices, onChanged }: { devices: PhoneDevice[]; onChanged: () => void }) {
  const [phones, setPhones] = useState<Discovered[]>([])
  const [error, setError] = useState('')
  const [busy, setBusy] = useState<string | null>(null)
  const [params, setParams] = useSearchParams()
  // Keep focus across a reload, but never restore a stale device or cover a control deep link.
  const focus = params.has('device') ? null : devices.find(d => d.kind === 'PHYSICAL' && d.id === params.get('mirror'))
  function setFocus(phone: PhoneDevice | null) {
    const next = new URLSearchParams(params)
    if (phone) next.set('mirror', phone.id)
    else next.delete('mirror')
    setControlMsg('')
    setParams(next, { replace: true, preventScrollReset: true })
  }
  const [fps, setFps] = useState<number | null>(null)
  const [controlMsg, setControlMsg] = useState('')

  const discover = useCallback(async () => {
    try { setPhones((await api.get<{ phones: Discovered[] }>('/android/devices/physical/discover')).data.phones); setError('') }
    catch (err: any) { setError(err.response?.data?.error || err.message) }
  }, [])
  useEffect(() => { void discover(); const t = window.setInterval(discover, 8000); return () => window.clearInterval(t) }, [discover])

  const physical = devices.filter((d) => d.kind === 'PHYSICAL')
  const bySerial = new Map(phones.map((p) => [p.serial, p]))
  const unregistered = phones.filter((p) => !p.registeredDeviceId)
  const connected = physical.filter((d) => d.status !== 'OFFLINE').length

  async function register(serial: string, name: string) {
    setBusy(serial)
    try { await api.post('/android/devices/physical', { serial, name: name || undefined }); await discover(); onChanged() }
    catch (err: any) { setError(err.response?.data?.error || err.message) }
    finally { setBusy(null) }
  }
  async function control(device: PhoneDevice, body: Record<string, unknown>) {
    setControlMsg('')
    try { await api.post(`/android/devices/${device.id}/control`, body) }
    catch (err: any) { setControlMsg(err.response?.data?.error || err.message) }
  }

  return <section className="space-y-5">
    <div className="flex flex-wrap items-end justify-between gap-4">
      <div>
        <h1 className="font-display text-3xl font-semibold tracking-tight sm:text-4xl">{PHONES_DESTINATION.label}</h1>
        <p className="mt-1.5 max-w-2xl text-base text-muted-foreground">Pantau layar HP, scan akun Instagram, lalu pilih akun yang ingin dihubungkan ke RockBase.</p>
      </div>
      <div className="flex items-center gap-3 text-sm text-muted-foreground">
        <span><span className="font-semibold tabular-nums text-foreground">{connected}</span> tersambung</span>
        <Button size="sm" variant="outline" className="gap-1.5" onClick={() => { void discover(); onChanged() }}><RefreshCw className="h-3.5 w-3.5" />Cek USB</Button>
      </div>
    </div>
    {error && <p role="alert" className="rounded-lg border border-red-500/30 bg-red-500/10 p-3 text-sm text-red-300">{error}</p>}

    <CampaignMonitor />
    {physical.map((device) => <PhoneBay key={device.id} onChanged={onChanged} device={device} info={device.adbSerial ? bySerial.get(device.adbSerial) : undefined} onFocus={() => setFocus(device)} />)}
    {unregistered.map((p) => <EmptySocket key={p.serial} phone={p} busy={busy === p.serial} onRegister={(name) => register(p.serial, name)} />)}
    {!unregistered.length && <EmptySocket />}

    {focus && createPortal(<div className="fixed inset-0 z-[100] flex items-center justify-center bg-black/85 p-4 backdrop-blur-sm" role="dialog" aria-label={`Layar ${focus.name}`}
      onKeyDown={(e) => e.key === 'Escape' && setFocus(null)}>
      <div className="flex max-h-full max-w-full flex-col items-center gap-4 overflow-y-auto px-2 sm:flex-row sm:gap-6">
        <div className="w-[min(76vw,29dvh)] shrink-0 sm:w-[min(44vw,39dvh)]">
          <Handset glow={activity(focus).tone === 'agent'}>
            <PhoneMirror deviceId={focus.id} quality="focus" onFps={setFps} className="aspect-[9/20] h-full w-full rounded-none" onPoint={(p) => control(focus, { action: 'tap-ratio', x: p.x, y: p.y })} />
          </Handset>
        </div>
        <div className="flex w-full max-w-xs flex-col gap-3 text-white sm:w-56">
          <div className="flex items-start justify-between">
            <div><p className="font-display text-xl font-semibold">{focus.name}</p><p className="text-sm text-white/60">{activity(focus).label}{fps !== null && <span className="ml-3 text-xs tabular-nums">{fps} fps</span>}</p></div>
            <button type="button" aria-label="Tutup" autoFocus onClick={() => setFocus(null)} className="rounded-full p-1.5 hover:bg-white/10"><X className="h-5 w-5" /></button>
          </div>
          <p className="hidden text-sm text-white/60 sm:block">Ketuk layar untuk mengontrol HP. Kontrol terkunci saat agent bekerja.</p>
          <div className="flex gap-2">
            <Button size="sm" variant="outline" className="flex-1 gap-1.5" onClick={() => control(focus, { action: 'back' })}><ArrowLeft className="h-4 w-4" />Back</Button>
            <Button size="sm" variant="outline" className="flex-1 gap-1.5" onClick={() => control(focus, { action: 'home' })}><Home className="h-4 w-4" />Home</Button>
          </div>
          {controlMsg && <p className="rounded-lg border border-red-500/40 p-2 text-sm text-red-300">{controlMsg}</p>}
        </div>
      </div>
    </div>, document.body)}
  </section>
}
