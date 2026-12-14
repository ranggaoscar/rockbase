import { useCallback, useEffect, useState } from 'react'
import { ArrowLeft, Check, Circle, Home, Link2, Loader2, Plug, RefreshCw, ScanSearch, Signal, Usb, Wifi, X } from 'lucide-react'
import api from '@/lib/api'
import { Button } from '@/components/ui/button'
import PhoneMirror from '@/components/farm/PhoneMirror'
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
  id: string; name: string; kind?: string; model?: string | null; status: string; adbSerial: string | null
  lastError?: string | null; lease?: Lease | null; queueCount?: number; _count: { accounts: number }
}
interface InvAccount { username: string; active: boolean; missing: boolean; rockbase: null | { id: string; engine: string; health: string; homeDeviceId: string | null; homeDeviceName?: string | null } }
interface InvSlot { userId: number; label: string; accounts: InvAccount[] }
interface ScanProgress { state: 'running' | 'done' | 'failed'; step: string | null; error: string | null; finishedAt: string | null }
interface Inventory { slots: InvSlot[]; lastScanAt: string | null; total: number; inRockBase: number; scan: ScanProgress | null }

const slotName = (userId: number, fallback?: string) => (userId === 0 ? 'Utama' : userId === 999 ? 'Dual app' : fallback || `User ${userId}`)

/** What the phone is doing right now, from status + lease + scan. */
function activity(device: PhoneDevice, inv?: Inventory | null): { label: string; tone: 'agent' | 'ok' | 'warn' | 'off'; detail?: string | null } {
  if (inv?.scan?.state === 'running') return { label: 'Agent sedang scan akun', tone: 'agent', detail: inv.scan.step }
  const owner = device.lease?.ownerId ?? ''
  if (owner.startsWith('operator:')) return { label: 'Dipegang operator', tone: 'warn' }
  if (device.status === 'BUSY' || (owner && !owner.startsWith('idle:'))) return { label: 'Agent bekerja', tone: 'agent', detail: device.lease ? `job ${device.lease.jobId.slice(0, 8)}` : null }
  if (device.status === 'OFFLINE') return { label: 'Tidak tersambung', tone: 'off', detail: 'Colok kabel USB dan buka kunci HP' }
  if (device.status === 'ATTENTION' || device.status === 'ERROR') return { label: 'Perlu dicek', tone: 'warn', detail: device.lastError }
  return { label: device.queueCount ? `Siap · ${device.queueCount} antre` : 'Siap', tone: 'ok' }
}

const toneDot = { agent: 'text-sky-400', ok: 'text-patina', warn: 'text-amber-400', off: 'text-zinc-500' }

/** A phone body: dark bezel, speaker slot, live screen. Width drives everything else. */
function Handset({ children, glow }: { children: React.ReactNode; glow?: boolean }) {
  return <div className={cn('relative rounded-[30px] bg-[#0b0c0f] p-[7px] ring-1 ring-white/10 shadow-[0_30px_60px_-30px_rgba(0,0,0,.9)] transition-shadow',
    glow && 'ring-sky-400/60 shadow-[0_0_0_4px_rgba(56,189,248,.12),0_30px_60px_-30px_rgba(0,0,0,.9)]')}>
    <span className="absolute left-1/2 top-[3px] z-10 h-[3px] w-10 -translate-x-1/2 rounded-full bg-white/10" aria-hidden />
    <div className="overflow-hidden rounded-[24px] bg-black">{children}</div>
  </div>
}

function AccountRow({ a, deviceId, onMap, busy }: { a: InvAccount; deviceId: string; onMap: (u: string, move: boolean) => void; busy: boolean }) {
  const rb = a.rockbase
  const here = rb?.engine === 'android' && rb.homeDeviceId === deviceId
  const elsewhere = rb?.engine === 'android' && rb.homeDeviceId && rb.homeDeviceId !== deviceId
  return <li className={cn('flex items-center gap-2.5 py-1.5', a.missing && 'opacity-45')}>
    <span className={cn('flex h-7 w-7 shrink-0 items-center justify-center rounded-full text-[11px] font-semibold uppercase',
      a.active ? 'bg-patina/20 text-patina ring-1 ring-patina/50' : 'bg-white/[.06] text-muted-foreground')}>{a.username.slice(0, 1)}</span>
    <span className="min-w-0 flex-1 truncate text-sm">@{a.username}{a.active && <span className="ml-1.5 hidden text-xs text-patina sm:inline">aktif di layar</span>}</span>
    {a.missing ? <span className="text-xs text-muted-foreground">tidak terlihat lagi</span>
      : here ? <span className="inline-flex items-center gap-1 text-xs text-patina" title={`Terhubung: agent memakai HP ini untuk akun ini · ${rb?.health}`}><Check className="h-3.5 w-3.5" />terhubung</span>
      : elsewhere ? <span className="inline-flex items-center gap-2 text-xs text-muted-foreground">di {rb?.homeDeviceName || 'HP lain'}
          <button type="button" disabled={busy} onClick={() => onMap(a.username, true)} title="Akun ini juga login di HP ini. Agent akan memakai HP ini."
            className="rounded-full border border-border px-2.5 py-0.5 text-foreground transition-colors hover:border-patina/60 disabled:opacity-50">Pindah ke sini</button></span>
      : <button type="button" disabled={busy} onClick={() => onMap(a.username, false)} title={rb ? 'Sekarang diposting lewat browser. Pindahkan ke HP ini.' : 'Belum ada di RockBase. Tambahkan dan posting lewat HP ini.'}
          className={cn('rounded-full px-2.5 py-0.5 text-xs transition-colors disabled:opacity-50', rb ? 'border border-border text-muted-foreground hover:border-patina/60 hover:text-foreground' : 'bg-amber-400/10 text-amber-300 hover:bg-amber-400/20')}>
          {rb ? 'Hubungkan' : 'Baru · hubungkan'}</button>}
  </li>
}

function PhoneBay({ device, info, onFocus }: { device: PhoneDevice; info?: Discovered; onFocus: () => void }) {
  const [inv, setInv] = useState<Inventory | null>(null)
  const [err, setErr] = useState('')
  const load = useCallback(async () => {
    try { setInv((await api.get<Inventory>(`/android/devices/${device.id}/accounts`)).data) } catch { /* keep last */ }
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
  const readyCount = present.filter((a) => a.rockbase?.engine === 'android' && a.rockbase.homeDeviceId === device.id).length
  const unmappedCount = present.length - readyCount

  return <article className="grid grid-cols-[96px_1fr] gap-x-4 gap-y-5 rounded-[28px] border border-border bg-card/60 p-4 sm:grid-cols-[minmax(0,240px)_1fr] sm:gap-x-6 sm:p-6">
    {/* The handset on its dock */}
    <div className="w-full sm:row-span-2 sm:mx-auto sm:max-w-[240px]">
      <button type="button" onClick={onFocus} disabled={offline} className="group block w-full text-left focus-visible:outline-none" aria-label={`Buka layar ${device.name}`}>
        <Handset glow={act.tone === 'agent'}>
          {offline
            ? <div className="flex aspect-[9/20] flex-col items-center justify-center gap-2 text-white/40"><Usb className="h-6 w-6" /><span className="text-xs">Tidak tersambung</span></div>
            : <PhoneMirror deviceId={device.id} quality="thumb" className="aspect-[9/20] w-full rounded-none" />}
        </Handset>
      </button>
      <div className="mx-auto mt-3 hidden h-1.5 w-2/3 sm:block rounded-full bg-gradient-to-r from-transparent via-white/15 to-transparent" aria-hidden />
    </div>

    {/* What is inside the phone */}
    <div className="flex min-w-0 flex-col">
      <header className="flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0">
          <h3 className="font-display text-xl font-semibold leading-tight sm:text-2xl">{device.name}</h3>
          <p className="mt-0.5 text-sm text-muted-foreground">{[device.model || info?.model, info?.androidVersion && `Android ${info.androidVersion}`].filter(Boolean).join(' · ')}</p>
        </div>
        <div className="flex flex-wrap items-center gap-x-4 gap-y-1 text-sm text-muted-foreground">
          {info?.network === 'CELLULAR' && <span className="inline-flex items-center gap-1.5 text-patina"><Signal className="h-4 w-4" />Data seluler</span>}
          {info?.network === 'WIFI' && <span className="inline-flex items-center gap-1.5 text-amber-300" title="IP sama dengan PC/kantor. Untuk produksi pakai data seluler."><Wifi className="h-4 w-4" />Wi-Fi {info.wifiSsid ? `· ${info.wifiSsid}` : ''}</span>}
          {info?.batteryLevel != null && <span>{info.batteryLevel}%{info.batteryTempC != null && ` · ${Math.round(info.batteryTempC)}°C`}</span>}
        </div>
      </header>

      <p className={cn('mt-4 flex items-center gap-2 text-sm font-medium', act.tone === 'agent' && 'text-sky-300')}>
        <Circle className={cn('h-2.5 w-2.5 fill-current stroke-none', act.tone === 'agent' ? 'animate-pulse text-sky-400' : toneDot[act.tone])} />
        {act.label}{act.detail && !identityProblem && <span className="truncate font-normal text-muted-foreground">— {act.detail}</span>}
      </p>
      {identityProblem && <div className="mt-3 flex flex-wrap items-center gap-3 rounded-xl border border-amber-400/30 bg-amber-400/[.06] p-3 text-sm">
        <span className="min-w-0 flex-1">HP ini dikenali dengan identitas berbeda (pernah dipakai di komputer lain, atau di-reset). Pastikan ini memang {device.name}, lalu sambungkan lagi.</span>
        <Button size="sm" variant="outline" disabled={mapping} onClick={reconnectIdentity}>Sambungkan lagi</Button>
      </div>}

      <div className="mt-4 flex flex-wrap items-end justify-between gap-3 border-t border-border pt-4 sm:mt-5 sm:pt-5">
        <div>
          <p className="font-display text-4xl font-semibold tabular-nums leading-none">{inv?.lastScanAt || inv?.total ? inv.total : '—'}
            <span className="ml-2 align-middle font-sans text-base font-normal text-muted-foreground">akun Instagram</span></p>
          <p className="mt-1.5 text-sm text-muted-foreground">
            {inv?.lastScanAt ? <><span className="text-patina">{readyCount} terhubung ke HP ini</span>{unmappedCount ? ` · ${unmappedCount} belum dipetakan${newCount ? ` (${newCount} baru)` : ''}` : ''} · discan {sejak(inv.lastScanAt)}</> : 'Belum pernah discan'}
          </p>
        </div>
        <div className="flex flex-wrap gap-2">
        {unmappedCount > 0 && !running && <Button onClick={() => map('all')} disabled={mapping || offline} className="gap-2">
          {mapping ? <Loader2 className="h-4 w-4 animate-spin" /> : <Link2 className="h-4 w-4" />}Hubungkan {unmappedCount} akun ke HP ini</Button>}
        <Button onClick={scan} variant={unmappedCount > 0 ? 'outline' : 'default'} disabled={offline || running || act.tone === 'agent'} className="gap-2">
          {running ? <Loader2 className="h-4 w-4 animate-spin" /> : inv?.lastScanAt ? <RefreshCw className="h-4 w-4" /> : <ScanSearch className="h-4 w-4" />}
          {running ? 'Sedang scan…' : inv?.lastScanAt ? 'Scan ulang' : 'Scan akun di HP ini'}
        </Button>
        </div>
      </div>
      {mapMsg && <p className="mt-3 rounded-lg border border-patina/30 bg-patina/10 p-2.5 text-sm">{mapMsg}</p>}
      {(err || inv?.scan?.state === 'failed') && <p role="alert" className="mt-3 rounded-lg border border-red-500/30 bg-red-500/10 p-2.5 text-sm text-red-300">{err || inv?.scan?.error}</p>}
    </div>

    <div className="col-span-2 min-w-0 sm:col-span-1 sm:col-start-2">
      <div className="grid gap-5 lg:grid-cols-2">
        {slotIds.map((userId) => {
          const s = scanned.get(userId)
          const present = s?.accounts.filter((a) => !a.missing) ?? []
          return <section key={userId} className="min-w-0">
            <h4 className="flex items-baseline justify-between border-b border-border pb-2 text-sm">
              <span className="font-semibold">{slotName(userId, info?.users.find((u) => u.userId === userId)?.name)}</span>
              <span className="text-muted-foreground">{s ? `${present.length} akun` : 'Instagram terpasang'}</span>
            </h4>
            {s ? <ul className="mt-1 max-h-72 overflow-y-auto pr-1">{s.accounts.map((a) => <AccountRow key={a.username} a={a} deviceId={device.id} busy={mapping} onMap={(u, move) => map([u], move)} />)}</ul>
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
  const [focus, setFocus] = useState<PhoneDevice | null>(null)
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
        <h1 className="font-display text-4xl font-semibold tracking-tight">HP</h1>
        <p className="mt-1.5 max-w-xl text-base text-muted-foreground">Colok HP, lihat layarnya langsung, dan cek akun Instagram yang ada di dalamnya.</p>
      </div>
      <div className="flex items-center gap-3 text-sm text-muted-foreground">
        <span><span className="font-semibold tabular-nums text-foreground">{connected}</span> tersambung</span>
        <Button size="sm" variant="outline" className="gap-1.5" onClick={() => { void discover(); onChanged() }}><RefreshCw className="h-3.5 w-3.5" />Cek USB</Button>
      </div>
    </div>
    {error && <p role="alert" className="rounded-lg border border-red-500/30 bg-red-500/10 p-3 text-sm text-red-300">{error}</p>}

    {physical.map((device) => <PhoneBay key={device.id} device={device} info={device.adbSerial ? bySerial.get(device.adbSerial) : undefined} onFocus={() => setFocus(device)} />)}
    {unregistered.map((p) => <EmptySocket key={p.serial} phone={p} busy={busy === p.serial} onRegister={(name) => register(p.serial, name)} />)}
    {!unregistered.length && <EmptySocket />}

    {focus && <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/85 p-4 backdrop-blur-sm" role="dialog" aria-label={`Layar ${focus.name}`}
      onKeyDown={(e) => e.key === 'Escape' && setFocus(null)}>
      <div className="flex max-h-full items-center gap-6">
        <div className="h-[88vh] aspect-[9/20]">
          <Handset glow={activity(focus).tone === 'agent'}>
            <PhoneMirror deviceId={focus.id} quality="focus" className="aspect-[9/20] h-full w-full rounded-none" onPoint={(p) => control(focus, { action: 'tap-ratio', x: p.x, y: p.y })} />
          </Handset>
        </div>
        <div className="flex w-56 flex-col gap-3 text-white">
          <div className="flex items-start justify-between">
            <div><p className="font-display text-xl font-semibold">{focus.name}</p><p className="text-sm text-white/60">{activity(focus).label}</p></div>
            <button type="button" aria-label="Tutup" autoFocus onClick={() => setFocus(null)} className="rounded-full p-1.5 hover:bg-white/10"><X className="h-5 w-5" /></button>
          </div>
          <p className="text-sm text-white/60">Klik layar untuk tap. Ditolak otomatis kalau agent sedang memakai HP ini.</p>
          <div className="flex gap-2">
            <Button size="sm" variant="outline" className="flex-1 gap-1.5" onClick={() => control(focus, { action: 'back' })}><ArrowLeft className="h-4 w-4" />Back</Button>
            <Button size="sm" variant="outline" className="flex-1 gap-1.5" onClick={() => control(focus, { action: 'home' })}><Home className="h-4 w-4" />Home</Button>
          </div>
          {controlMsg && <p className="rounded-lg border border-red-500/40 p-2 text-sm text-red-300">{controlMsg}</p>}
        </div>
      </div>
    </div>}
  </section>
}
