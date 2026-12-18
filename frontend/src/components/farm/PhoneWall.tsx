import { createPortal } from 'react-dom'
import { useSearchParams } from 'react-router-dom'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { ArrowLeft, Circle, Home, Link2, Loader2, Maximize2, Plug, RefreshCw, ScanSearch, Search, Signal, Usb, Wifi, X } from 'lucide-react'
import api from '@/lib/api'
import { Button } from '@/components/ui/button'
import CampaignMonitor from '@/components/farm/CampaignMonitor'
import PhoneMirror from '@/components/farm/PhoneMirror'
import { PHONES_DESTINATION } from '@/lib/productNav'
import { cn } from '@/lib/utils'

/*
 * Phones & Accounts as a control board for a non-technical admin:
 *   1. every phone side by side on top (live thumbnail, one-sentence status, one tick per account),
 *   2. today's totals that double as filters,
 *   3. the accounts below, problems first, each with the exact next step in plain words.
 * Phone maintenance (scan, connect accounts, Screen Off) opens only for the phone you pick.
 */

interface Slot { userId: number; name: string; running: boolean; instagramInstalled: boolean; tiktokInstalled?: boolean }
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
type Platform = 'Instagram' | 'TikTok'
const PLATFORMS: Platform[] = ['Instagram', 'TikTok']
/** Platforms the phone worker can already post to. TikTok accounts are read and connected; posting follows. */
const POSTING_LIVE: Record<Platform, boolean> = { Instagram: true, TikTok: false }
interface Today { state: 'posted' | 'posting' | 'checking' | 'manual' | 'login' | 'scheduled' | 'failed' | 'idle'; at: string | null; detail: string | null }
interface InvAccount { username: string; active: boolean; missing: boolean; today?: Today | null; rockbase: null | { id: string; engine: string; health: string; homeDeviceId: string | null; homeDeviceName?: string | null } }
interface InvSlot { platform?: Platform; userId: number; label: string; accounts: InvAccount[] }
interface ScanProgress { state: 'running' | 'done' | 'failed'; step: string | null; error: string | null; finishedAt: string | null }
interface LoginTarget { id: string; username: string; userId: number; platform?: Platform }
interface Inventory { loginRequired?: LoginTarget[]; checkSession?: LoginTarget[]; slots: InvSlot[]; lastScanAt: string | null; total: number; inRockBase: number; scan: ScanProgress | null }

const slotName = (userId: number, fallback?: string) => (userId === 0 ? 'Utama' : userId === 999 ? 'Dual app' : fallback || `User ${userId}`)

function sejak(iso: string): string {
  const s = Math.max(0, Math.round((Date.now() - new Date(iso).getTime()) / 1000))
  if (s < 60) return 'baru saja'
  if (s < 3600) return `${Math.round(s / 60)} menit lalu`
  if (s < 86400) return `${Math.round(s / 3600)} jam lalu`
  return `${Math.round(s / 86400)} hari lalu`
}

/** 09.13 today, or "17 Des 08.00" for another day (WIB). */
function jam(iso: string): string {
  const d = new Date(iso)
  const t = d.toLocaleTimeString('id-ID', { hour: '2-digit', minute: '2-digit', timeZone: 'Asia/Jakarta' })
  const day = (x: Date) => x.toLocaleDateString('en-CA', { timeZone: 'Asia/Jakarta' })
  return day(d) === day(new Date()) ? t : `${d.toLocaleDateString('id-ID', { day: 'numeric', month: 'short', timeZone: 'Asia/Jakarta' })} ${t}`
}

/* ───────────────────────── Board model ───────────────────────── */

type Need = 'login' | 'session' | 'checking' | 'manual' | 'failed'
type Group = 'posted' | 'waiting' | 'help' | 'setup'
interface Row {
  key: string; device: PhoneDevice; platform: Platform; userId: number; username: string
  accountId: string | null; here: boolean; elsewhere: string | null; known: boolean
  today: Today | null; need: Need | null; group: Group
}

const FAIL_REASON: Record<string, string> = {
  ACCOUNT_MISSING: 'akun tidak terlihat di HP saat dicek',
  SECURITY_LOGIN_REQUIRED: 'akun keluar sendiri dari aplikasi',
  SLOT_LOGIN_REQUIRED: 'aplikasi di HP meminta login',
  REEL_MANUAL_REVIEW: 'Reel belum bisa disiapkan otomatis',
  REEL_AUDIO_REVIEW: 'Reel meminta izin audio',
  BATCH_PAUSED: 'kampanye dijeda saat diproses',
}

function buildRows(devices: PhoneDevice[], invs: Record<string, Inventory | null>): Row[] {
  const rows: Row[] = []
  for (const device of devices) {
    const inv = invs[device.id]
    if (!inv) continue
    const login = new Set((inv.loginRequired ?? []).map((t) => t.id))
    const session = new Set((inv.checkSession ?? []).map((t) => t.id))
    const seen = new Set<string>()
    for (const slot of inv.slots) {
      const platform = slot.platform ?? 'Instagram'
      for (const a of slot.accounts) {
        const rb = a.rockbase
        const here = rb?.engine === 'android' && rb.homeDeviceId === device.id
        if (a.missing && !here) continue
        const id = rb?.id ?? null
        if (id) seen.add(id)
        const t = here ? a.today ?? null : null
        const need: Need | null = id && login.has(id) ? 'login' : id && session.has(id) ? 'session'
          : t?.state === 'login' ? 'login' : t?.state === 'checking' ? 'checking' : t?.state === 'manual' ? 'manual' : t?.state === 'failed' ? 'failed' : null
        rows.push({ key: `${device.id}:${platform}:${slot.userId}:${a.username}`, device, platform, userId: slot.userId, username: a.username,
          accountId: id, here, elsewhere: rb?.engine === 'android' && rb.homeDeviceId && !here ? rb.homeDeviceName || 'HP lain' : null, known: Boolean(rb),
          today: t, need, group: need ? 'help' : !here ? 'setup' : t?.state === 'posted' ? 'posted' : 'waiting' })
      }
    }
    // A signed-out account can vanish from the phone's list: keep it on the board.
    for (const [list, need] of [[inv.loginRequired ?? [], 'login'], [inv.checkSession ?? [], 'session']] as const) {
      for (const t of list) {
        if (seen.has(t.id)) continue
        seen.add(t.id)
        rows.push({ key: `${device.id}:${t.platform ?? 'Instagram'}:${t.userId}:${t.username}`, device, platform: t.platform ?? 'Instagram', userId: t.userId,
          username: t.username, accountId: t.id, here: true, elsewhere: null, known: true, today: null, need, group: 'help' })
      }
    }
  }
  return rows
}

function statusLabel(r: Row): string {
  if (r.need === 'login') return 'Perlu login'
  if (r.need === 'session') return 'Tidak terlihat di HP'
  if (!r.here) return r.elsewhere ? `Dipakai di ${r.elsewhere}` : 'Belum dihubungkan'
  const t = r.today
  if (!t) return 'Belum ada jadwal'
  switch (t.state) {
    case 'posted': return t.at ? `Sudah posting · ${jam(t.at)}` : 'Sudah posting'
    case 'posting': return 'Sedang posting'
    case 'checking': return 'Sedang dipastikan'
    case 'manual': return 'Draf di HP'
    case 'scheduled': return t.detail === 'PAUSED' ? 'Dijeda' : t.detail === 'PUBLISH_OFF' ? 'Siap, publikasi nonaktif' : t.at ? `Terjadwal ${jam(t.at)}` : 'Terjadwal'
    case 'failed': return 'Dilewati'
    default: return POSTING_LIVE[r.platform] ? 'Belum ada jadwal' : 'Posting menyusul'
  }
}

type Tone = 'good' | 'live' | 'calm' | 'warn' | 'bad' | 'mute'
function rowTone(r: Row): Tone {
  if (r.need === 'failed') return 'bad'
  if (r.need) return 'warn'
  if (!r.here) return 'mute'
  if (r.today?.state === 'posted') return 'good'
  if (r.today?.state === 'posting') return 'live'
  if (r.today?.state === 'scheduled') return 'calm'
  return 'mute'
}
const TONE_TEXT: Record<Tone, string> = { good: 'text-patina', live: 'text-signal', calm: 'text-foreground', warn: 'text-ochre', bad: 'text-oxide', mute: 'text-muted-foreground' }
const TONE_TICK: Record<Tone, string> = { good: 'bg-patina', live: 'bg-signal animate-pulse', calm: 'bg-white/30', warn: 'bg-ochre', bad: 'bg-oxide', mute: 'bg-white/[.12]' }

/** The exact next step for a problem, in the admin's words. */
function guidance(r: Row): string | null {
  const where = `${r.device.name} · ${r.platform} ${slotName(r.userId)}`
  switch (r.need) {
    case 'login': return r.platform === 'Instagram'
      ? `Login @${r.username} lagi di ${where}, buka profilnya, lalu tekan Verifikasi. Posting hari ini dilewati sampai selesai.`
      : `Login @${r.username} lagi di ${where}, lalu tekan Scan HP.`
    case 'session': return r.platform === 'Instagram'
      ? `Akun ini tidak terlihat saat HP dicek. Buka profil @${r.username} di ${where}, lalu tekan Verifikasi.`
      : `Akun ini tidak ada lagi di TikTok ${r.device.name}. Login lagi di TikTok, lalu tekan Scan HP.`
    case 'checking': return 'Postingan sudah dikirim. RockBase sedang memastikan hasilnya — jangan posting ulang.'
    case 'manual': return `Ada draf Reel di ${where}. Selesaikan posting di HP; RockBase mengecek sendiri setelahnya.`
    case 'failed': return `Posting hari ini dilewati: ${FAIL_REASON[r.today?.detail ?? ''] ?? 'lihat Campaign Monitor untuk detail'}.`
    default: return null
  }
}

/* ───────────────────────── Device state ───────────────────────── */

/** What the phone is doing right now, from status + lease + scan. */
function activity(device: PhoneDevice, inv?: Inventory | null): { label: string; tone: 'agent' | 'ok' | 'warn' | 'off'; detail?: string | null } {
  if (inv?.scan?.state === 'running') return { label: 'Sedang membaca akun', tone: 'agent', detail: inv.scan.step }
  const owner = device.lease?.ownerId ?? ''
  if (owner.startsWith('operator:')) return { label: 'Dipegang operator', tone: 'warn' }
  if (device.status === 'BUSY' || (owner && !owner.startsWith('idle:'))) return { label: 'Agent bekerja', tone: 'agent' }
  if (device.status === 'OFFLINE') return { label: 'Tidak tersambung', tone: 'off', detail: 'Colok kabel USB dan buka kunci HP' }
  if (device.status === 'ATTENTION' || device.status === 'ERROR') return { label: 'Perlu dicek', tone: 'warn', detail: device.lastError?.replace(/^\[IG_(?:LOGOUT|REEL|CHECKPOINT):\d+\] /, '') }
  return { label: device.queueCount ? `Siap · ${device.queueCount} menunggu` : 'Siap', tone: 'ok' }
}
const ACT_TEXT = { agent: 'text-signal', ok: 'text-patina', warn: 'text-ochre', off: 'text-muted-foreground' }

/**
 * A phone body around the live screen: brushed metal rim, thin black bezel, centred punch-hole and
 * a faint glass sheen. Every size is relative, so the same body works at 56 px and at 88vh.
 */
function Handset({ children, glow }: { children: React.ReactNode; glow?: boolean }) {
  return <div className="relative">
    <span aria-hidden className="absolute -right-[2px] top-[18%] h-[11%] w-[3px] rounded-r-[3px] bg-[linear-gradient(90deg,#24272d,#737985_60%,#3a3e46)]" />
    <div className={cn('relative rounded-[14%/6.4%] bg-[linear-gradient(150deg,#8a909b_0%,#3a3e46_14%,#1b1d22_48%,#2a2d34_78%,#7b818c_100%)] p-[2px] transition-shadow duration-300',
      'shadow-[0_1px_0_rgba(255,255,255,.08)_inset,0_24px_40px_-22px_rgba(0,0,0,.95)]',
      glow && 'shadow-[0_0_0_1px_rgba(143,169,255,.6),0_0_22px_-4px_rgba(143,169,255,.5)]')}>
      <div className="rounded-[13.4%/6.1%] bg-[#040405] p-[3.2%]">
        <div className="relative overflow-hidden rounded-[10.5%/4.8%] bg-black">
          {children}
          <span aria-hidden className="pointer-events-none absolute left-1/2 top-[1.3%] aspect-square w-[4.4%] -translate-x-1/2 rounded-full bg-[radial-gradient(circle_at_35%_35%,#2a3140_0%,#07080a_55%)]" />
          <span aria-hidden className="pointer-events-none absolute inset-0 bg-[linear-gradient(118deg,rgba(255,255,255,.075)_0%,rgba(255,255,255,.02)_26%,rgba(255,255,255,0)_40%)]" />
        </div>
      </div>
    </div>
  </div>
}

function useInventories(devices: PhoneDevice[]) {
  const [invs, setInvs] = useState<Record<string, Inventory | null>>({})
  const ids = devices.map((d) => d.id).join(',')
  const seq = useRef(0)
  const load = useCallback(async () => {
    const current = ++seq.current
    const list = ids ? ids.split(',') : []
    const entries = await Promise.all(list.map(async (id) =>
      [id, await api.get<Inventory>(`/android/devices/${id}/accounts`).then((r) => r.data).catch(() => undefined)] as const))
    if (current !== seq.current) return
    setInvs((prev) => {
      const next: Record<string, Inventory | null> = {}
      for (const [id, inv] of entries) next[id] = inv === undefined ? prev[id] ?? null : inv
      return next
    })
  }, [ids])
  const scanning = Object.values(invs).some((i) => i?.scan?.state === 'running')
  useEffect(() => { void load(); const t = window.setInterval(load, scanning ? 1500 : 6000); return () => window.clearInterval(t) }, [load, scanning])
  return { invs, reload: load }
}

/* ───────────────────────── Phone rail ───────────────────────── */

function PhoneCard({ device, inv, rows, selected, onSelect, onFocus }: {
  device: PhoneDevice; inv: Inventory | null | undefined; rows: Row[]; selected: boolean; onSelect: () => void; onFocus: () => void
}) {
  const act = activity(device, inv)
  const posting = rows.find((r) => r.today?.state === 'posting')
  const here = rows.filter((r) => r.here).sort((a, b) => order(a) - order(b))
  const help = rows.filter((r) => r.group === 'help').length
  const offline = device.status === 'OFFLINE'
  const per = PLATFORMS.map((p) => {
    const list = here.filter((r) => r.platform === p)
    return { p, total: list.length, posted: list.filter((r) => r.group === 'posted').length }
  }).filter((x) => x.total)
  const sentence = posting ? `Memposting @${posting.username}` : act.label
  return <div className={cn('panel group relative flex h-full min-w-0 flex-col rounded-2xl p-2.5 transition-[box-shadow,border-color] duration-300',
    selected ? 'border-patina/60 shadow-[0_0_0_1px_hsl(var(--patina)/.45),0_18px_40px_-24px_rgba(0,0,0,.8)]' : 'hover:border-[hsl(var(--line-strong))]')}>
    {/* The whole card selects the phone; the screen on top of it opens the large view. */}
    <button type="button" onClick={onSelect} aria-pressed={selected} aria-label={`${device.name}: ${sentence}. Tampilkan akun HP ini`}
      className="absolute inset-0 z-0 rounded-2xl focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-patina" />
    <div className="pointer-events-none relative flex min-w-0 flex-1 items-stretch gap-3">
      <button type="button" onClick={onFocus} disabled={offline} aria-label={`Lihat layar ${device.name}`}
        className="pointer-events-auto relative z-10 w-[92px] shrink-0 self-start rounded-[12px] focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-patina disabled:cursor-default">
        <Handset glow={act.tone === 'agent' || Boolean(posting)}>
          {offline
            ? <div className="flex aspect-[9/20] items-center justify-center text-white/35"><Usb className="h-4 w-4" /></div>
            : <PhoneMirror deviceId={device.id} quality="thumb" compact className="aspect-[9/20] w-full rounded-none" />}
        </Handset>
        {!offline && <span aria-hidden className="absolute -bottom-1.5 -right-1.5 flex h-5 w-5 items-center justify-center rounded-full bg-background text-muted-foreground opacity-0 ring-1 ring-border transition-opacity group-hover:opacity-100"><Maximize2 className="h-3 w-3" /></span>}
      </button>
      <div className="flex min-w-0 flex-1 flex-col pt-0.5">
        <p className="truncate font-display text-xl font-semibold leading-tight">{device.name}</p>
        <p className={cn('mt-1 min-w-0 text-[13px] font-medium leading-[18px]', posting ? 'text-signal' : ACT_TEXT[act.tone])} title={sentence}>
          {posting
            ? <span className="min-w-0"><span className="block">Memposting</span><span className="block truncate">@{posting.username}</span></span>
            : <span className="line-clamp-2 min-w-0 break-words">{act.label}</span>}
        </p>
        <div className="mt-auto pt-2.5">
          {here.length > 0
            ? <span className="flex flex-wrap gap-[3px]" aria-hidden>{here.map((r) => <span key={r.key} className={cn('h-3 w-[4px] rounded-[2px]', TONE_TICK[rowTone(r)])} />)}</span>
            : <span className="block text-[13px] text-muted-foreground">{inv?.lastScanAt ? 'Belum ada akun terhubung' : 'Belum discan'}</span>}
          {per.length > 0 && <span className="mt-1.5 flex flex-col text-[13px] leading-5 tabular-nums text-muted-foreground">
            {per.map(({ p, total, posted }) => <span key={p} className="whitespace-nowrap" title={`${posted} dari ${total} akun ${p} sudah posting`}><span className={posted === total && POSTING_LIVE[p] ? 'text-patina' : 'text-foreground'}>{posted}/{total}</span> {p === 'Instagram' ? 'IG' : p}</span>)}
          </span>}
          {help > 0 && <span className="block text-[13px] font-medium leading-[18px] text-ochre" title={`${help} akun perlu dibantu`}>{help} perlu dibantu</span>}
        </div>
      </div>
    </div>
  </div>
}
const order = (r: Row) => ({ posted: 0, waiting: 1, help: 2, setup: 3 }[r.group] * 10 + (r.today?.state === 'posting' ? 0 : 1))

function NewPhoneCard({ phone, busy, onRegister }: { phone: Discovered; busy: boolean; onRegister: (name: string) => void }) {
  const [name, setName] = useState('')
  const apps = phone.users.flatMap((u) => [u.instagramInstalled && `Instagram ${slotName(u.userId, u.name)}`, u.tiktokInstalled && `TikTok ${slotName(u.userId, u.name)}`]).filter(Boolean)
  return <div className="flex min-w-0 flex-col gap-2.5 rounded-2xl border border-dashed border-signal/50 bg-signal/[.04] p-3.5">
    <p className="flex items-center gap-2 font-display text-base font-semibold"><Usb className="h-4 w-4 text-signal" />HP baru: {phone.model || phone.serial}</p>
    <p className="text-sm text-muted-foreground">{phone.authorized ? apps.join(' · ') || 'Instagram/TikTok belum terpasang' : phone.hint}</p>
    {phone.authorized && <div className="mt-auto flex gap-2">
      <input aria-label="Nama HP" className="min-w-0 flex-1 rounded-lg border border-border bg-background px-3 py-2 text-sm" placeholder={`HP-${phone.serial.slice(-4).toUpperCase()}`} value={name} onChange={(e) => setName(e.target.value)} />
      <Button size="sm" disabled={busy} onClick={() => onRegister(name)}>{busy ? 'Menyambungkan…' : 'Sambungkan'}</Button>
    </div>}
  </div>
}

/* ───────────────────────── Phone maintenance ───────────────────────── */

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
    : enabled ? 'Layar HP mati saat posting, lalu menyala lagi.' : blocked ? 'Bisa diaktifkan saat HP siap dan tidak dipakai.' : 'Hemat layar: hanya layar fisik yang mati saat posting.'
  return <div className="min-w-0">
    <button type="button" role="switch" aria-checked={enabled} aria-label={`Screen Off otomatis · ${device.name}`}
      aria-describedby={`screen-off-${device.id}`} disabled={pending || blocked} onClick={toggle}
      className="flex min-h-10 items-center gap-2.5 rounded-md text-left text-sm font-medium focus-visible:outline focus-visible:outline-2 focus-visible:outline-patina disabled:opacity-60">
      <span aria-hidden="true" className={cn('flex h-5 w-9 shrink-0 items-center rounded-full p-0.5', enabled ? 'bg-patina' : 'bg-white/25')}>
        <span className={cn('h-4 w-4 rounded-full motion-safe:transition-transform', enabled ? 'translate-x-4 bg-background' : 'bg-foreground')} />
      </span>
      Screen Off otomatis
    </button>
    <p id={`screen-off-${device.id}`} role="status" className="text-sm text-muted-foreground">{help}</p>
    {error && <p role="alert" className="mt-1 text-sm text-oxide">{error}</p>}
  </div>
}

function PhonePanel({ device, info, inv, rows, onChanged, onReload, onFocus, onClose }: {
  device: PhoneDevice; info?: Discovered; inv: Inventory | null | undefined; rows: Row[]
  onChanged: () => void; onReload: () => Promise<void>; onFocus: () => void; onClose: () => void
}) {
  const [working, setWorking] = useState<string | null>(null)
  const [msg, setMsg] = useState('')
  const [err, setErr] = useState('')
  const act = activity(device, inv)
  const offline = device.status === 'OFFLINE'
  const running = inv?.scan?.state === 'running'
  const identityProblem = (device.status === 'ATTENTION' || device.status === 'ERROR') && /identity|marker/i.test(device.lastError || '')
  const logoutHold = device.status === 'ATTENTION' && /^\[IG_(?:LOGOUT|REEL|CHECKPOINT):\d+\] /.test(device.lastError || '')
  const unmapped = rows.filter((r) => r.group === 'setup' && !r.elsewhere).length
  async function run(kind: string, fn: () => Promise<string | void>) {
    setWorking(kind); setErr(''); setMsg('')
    try { const m = await fn(); if (m) setMsg(m) } catch (e: any) { setErr(e.response?.data?.error || e.message) }
    finally { setWorking(null); await onReload(); onChanged() }
  }
  const scan = () => run('scan', async () => { await api.post(`/android/devices/${device.id}/scan-accounts`) })
  const mapAll = () => run('map', async () => {
    const { data } = await api.post<{ outcomes: { username: string; result: string; reason?: string }[] }>(`/android/devices/${device.id}/accounts/map`, { all: true })
    const ok = data.outcomes.filter((o) => ['mapped', 'created', 'moved'].includes(o.result)).length
    const skipped = data.outcomes.filter((o) => o.result === 'skipped')
    return `${ok} akun terhubung ke ${device.name}.${skipped.length ? ` ${skipped.length} dilewati: ${skipped.map((s) => `@${s.username} (${s.reason})`).join('; ')}` : ''}`
  })
  const checkPhone = () => run('check', async () => {
    const { data } = await api.post<{ device: PhoneDevice }>(`/android/devices/${device.id}/health`, { logoutHold: device.lastError })
    if (data.device.status !== 'READY') throw new Error('HP belum siap. Tutup popup dan buka profil Instagram yang aktif, lalu cek lagi.')
    return device.lastError?.startsWith('[IG_REEL:') ? 'HP siap. Reel tetap perlu ditinjau.' : device.lastError?.startsWith('[IG_CHECKPOINT:') ? 'HP siap. Posting Instagram lanjut setelah verifikasi selesai.' : 'HP siap. Akun yang keluar tetap perlu login ulang dan verifikasi.'
  })
  const reconnect = () => run('identity', async () => { await api.post(`/android/devices/${device.id}/reconnect-identity`); return `${device.name} tersambung lagi.` })
  const facts = [device.model || info?.model, info?.androidVersion && `Android ${info.androidVersion}`, info?.batteryLevel != null && `Baterai ${info.batteryLevel}%`].filter(Boolean)

  return <section aria-label={`Kelola ${device.name}`} className="panel rounded-2xl p-4 sm:p-5">
    <div className="flex flex-wrap items-start justify-between gap-x-6 gap-y-3">
      <div className="min-w-0">
        <h2 className="font-display text-xl font-semibold">Kelola {device.name}</h2>
        <p className="mt-0.5 flex flex-wrap items-center gap-x-2.5 gap-y-1 text-sm text-muted-foreground">
          <span>{facts.join(' · ')}</span>
          {info?.network === 'CELLULAR' && <span className="inline-flex items-center gap-1 text-patina"><Signal className="h-3.5 w-3.5" />Data seluler</span>}
          {info?.network === 'WIFI' && <span className="inline-flex items-center gap-1" title="Wi-Fi memakai IP yang sama dengan kantor. Untuk produksi pakai data seluler."><Wifi className="h-3.5 w-3.5 text-ochre" />{info.wifiSsid || 'Wi-Fi'}</span>}
          {inv?.lastScanAt && <span>Akun dibaca {sejak(inv.lastScanAt)}</span>}
        </p>
        {act.detail && act.tone !== 'ok' && !identityProblem && <p className={cn('mt-1.5 text-sm', ACT_TEXT[act.tone])}>{act.detail}</p>}
      </div>
      <button type="button" onClick={onClose} aria-label="Tutup panel HP" className="rounded-full p-1.5 text-muted-foreground hover:bg-white/5 hover:text-foreground"><X className="h-4 w-4" /></button>
    </div>
    {identityProblem && <div className="mt-3 flex flex-wrap items-center gap-3 rounded-xl border border-ochre/30 bg-ochre/[.06] p-3 text-sm">
      <span className="min-w-0 flex-1">HP ini dikenali dengan identitas berbeda (pernah dipakai di komputer lain, atau di-reset). Pastikan ini memang {device.name}, lalu sambungkan lagi.</span>
      <Button size="sm" variant="outline" disabled={!!working} onClick={reconnect}>Sambungkan lagi</Button>
    </div>}
    <div className="mt-4 grid gap-4 border-t border-border pt-4 md:grid-cols-[auto_auto_minmax(0,1fr)] md:items-center md:gap-8">
      <div className="flex flex-wrap gap-2">
        {logoutHold
          ? <Button onClick={checkPhone} disabled={!!working || running || !!device.lease} className="gap-2">
            {working === 'check' ? <Loader2 className="h-4 w-4 animate-spin" /> : <RefreshCw className="h-4 w-4" />}{working === 'check' ? 'Mengecek HP…' : 'Popup sudah ditutup, cek HP'}</Button>
          : <Button onClick={scan} variant={unmapped ? 'outline' : 'default'} disabled={offline || running || !!device.lease || !!working || act.tone === 'agent'} className="gap-2">
            {running ? <Loader2 className="h-4 w-4 animate-spin" /> : <ScanSearch className="h-4 w-4" />}{running ? 'Membaca akun…' : 'Scan HP'}</Button>}
        {!logoutHold && unmapped > 0 && !running && <Button onClick={mapAll} disabled={!!working || offline} className="gap-2">
          {working === 'map' ? <Loader2 className="h-4 w-4 animate-spin" /> : <Link2 className="h-4 w-4" />}Hubungkan {unmapped} akun baru</Button>}
        <Button variant="outline" onClick={onFocus} disabled={offline} className="gap-2"><Maximize2 className="h-4 w-4" />Lihat layar</Button>
      </div>
      {typeof device.screenOff === 'boolean' && !identityProblem ? <ScreenOffSwitch device={device} onChanged={onChanged} /> : <span />}
      <p className="text-sm text-muted-foreground md:text-right">{running ? (inv?.scan?.step || 'Membaca akun di HP…') : unmapped ? `${unmapped} akun di HP ini belum dipakai RockBase.` : ''}</p>
    </div>
    {msg && <p role="status" className="mt-3 rounded-lg border border-patina/30 bg-patina/10 p-2.5 text-sm">{msg}</p>}
    {(err || inv?.scan?.state === 'failed') && <p role="alert" className="mt-3 rounded-lg border border-oxide/30 bg-oxide/10 p-2.5 text-sm text-oxide">{err || inv?.scan?.error}</p>}
  </section>
}

/* ───────────────────────── Account board ───────────────────────── */

const GROUPS: { id: Group; label: string; hint: string }[] = [
  { id: 'help', label: 'Perlu dibantu', hint: 'Akun yang butuh tindakan admin' },
  { id: 'waiting', label: 'Belum posting', hint: 'Terjadwal atau belum ada jadwal hari ini' },
  { id: 'posted', label: 'Sudah posting', hint: 'Terverifikasi di profil akun' },
  { id: 'setup', label: 'Belum dihubungkan', hint: 'Ada di HP, belum dipakai RockBase' },
]
const COUNT_TONE: Record<Group, string> = { help: 'text-ochre', waiting: 'text-foreground', posted: 'text-patina', setup: 'text-muted-foreground' }

function AccountRow({ r, busy, onVerify, onMap }: { r: Row; busy: boolean; onVerify: (r: Row) => void; onMap: (r: Row, move: boolean) => void }) {
  const tone = rowTone(r)
  const guide = guidance(r)
  const action = r.need && ['login', 'session'].includes(r.need) && r.platform === 'Instagram'
    ? <Button size="sm" variant="outline" disabled={busy} onClick={() => onVerify(r)} aria-label={`Verifikasi @${r.username}`}>Verifikasi</Button>
    : !r.here && r.elsewhere ? <Button size="sm" variant="outline" disabled={busy} onClick={() => onMap(r, true)} title={`Akun ini juga login di ${r.device.name}. RockBase akan memakai HP ini.`}>Pindah ke {r.device.name}</Button>
    : !r.here ? <Button size="sm" variant={r.known ? 'outline' : 'default'} disabled={busy} onClick={() => onMap(r, false)}>Hubungkan</Button>
    : null
  return <li className="row-hover grid grid-cols-[minmax(0,1fr)_auto] items-center gap-x-4 gap-y-1.5 px-4 py-3 sm:px-5 md:grid-cols-[minmax(0,1.4fr)_minmax(0,.8fr)_minmax(0,1.1fr)_8.5rem]">
    <div className="flex min-w-0 items-center gap-3">
      <span aria-hidden className={cn('flex h-9 w-9 shrink-0 items-center justify-center rounded-full text-sm font-semibold uppercase ring-1',
        tone === 'good' ? 'bg-patina/10 text-patina ring-patina/35' : tone === 'warn' ? 'bg-ochre/10 text-ochre ring-ochre/35' : tone === 'bad' ? 'bg-oxide/10 text-oxide ring-oxide/35' : 'bg-white/[.05] text-muted-foreground ring-white/10')}>{r.username.slice(0, 1)}</span>
      <div className="min-w-0">
        <p className="truncate text-[15px] font-medium">@{r.username}</p>
        <p className="truncate text-[13px] text-muted-foreground">{r.platform}<span className="md:hidden"> · {r.device.name} {slotName(r.userId)}</span></p>
      </div>
    </div>
    <p className="hidden min-w-0 truncate text-sm md:block">{r.device.name}<span className="text-muted-foreground"> · {slotName(r.userId)}</span></p>
    <p className={cn('col-start-2 row-start-1 flex items-center justify-end gap-1.5 whitespace-nowrap text-sm md:col-start-auto md:row-start-auto md:justify-start', TONE_TEXT[tone])}>
      <Circle aria-hidden className={cn('h-2 w-2 fill-current stroke-none', r.today?.state === 'posting' && 'animate-pulse')} />{statusLabel(r)}
    </p>
    <div className="col-span-2 flex justify-start md:col-span-1 md:justify-end empty:hidden">{action}</div>
    {guide && <p className="col-span-2 -mt-0.5 max-w-3xl text-sm leading-relaxed text-muted-foreground md:col-span-4 md:pl-12">{guide}</p>}
  </li>
}

/* ───────────────────────── Page ───────────────────────── */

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
  const [selected, setSelected] = useState<string | null>(null)
  const [group, setGroup] = useState<Group | null>(null)
  const [platform, setPlatform] = useState<Platform | null>(null)
  const [query, setQuery] = useState('')
  const [rowBusy, setRowBusy] = useState(false)
  const [boardMsg, setBoardMsg] = useState<{ ok: boolean; text: string } | null>(null)
  const [showAllPosted, setShowAllPosted] = useState(false)

  const discover = useCallback(async () => {
    try { setPhones((await api.get<{ phones: Discovered[] }>('/android/devices/physical/discover')).data.phones); setError('') }
    catch (err: any) { setError(err.response?.data?.error || err.message) }
  }, [])
  useEffect(() => { void discover(); const t = window.setInterval(discover, 8000); return () => window.clearInterval(t) }, [discover])

  const physical = useMemo(() => devices.filter((d) => d.kind === 'PHYSICAL').sort((a, b) => a.name.localeCompare(b.name, 'id', { numeric: true })), [devices])
  const { invs, reload } = useInventories(physical)
  const bySerial = new Map(phones.map((p) => [p.serial, p]))
  const unregistered = phones.filter((p) => !p.registeredDeviceId)
  const connected = physical.filter((d) => d.status !== 'OFFLINE').length
  const rows = useMemo(() => buildRows(physical, invs), [physical, invs])
  const chosen = physical.find((d) => d.id === selected) ?? null

  const scoped = rows.filter((r) => (!chosen || r.device.id === chosen.id) && (!platform || r.platform === platform)
    && (!query.trim() || r.username.includes(query.trim().toLowerCase().replace(/^@/, ''))))
  const counts = Object.fromEntries(GROUPS.map((g) => [g.id, scoped.filter((r) => r.group === g.id).length])) as Record<Group, number>
  const visibleGroups = GROUPS.filter((g) => (group ? g.id === group : true) && counts[g.id] > 0)
  const today = new Date().toLocaleDateString('id-ID', { weekday: 'long', day: 'numeric', month: 'long', timeZone: 'Asia/Jakarta' })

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
  async function verify(r: Row) {
    if (!r.accountId) return
    setRowBusy(true); setBoardMsg(null)
    try {
      const { data } = await api.post<{ detected: string }>(`/accounts/${r.accountId}/android/verify-identity`)
      setBoardMsg({ ok: true, text: `@${data.detected} sudah terverifikasi. Postingan yang dilewati tidak dikirim ulang.` })
    } catch (error: unknown) {
      const detail = (error as { response?: { data?: { detected?: string } } }).response?.data
      setBoardMsg({ ok: false, text: detail?.detected ? `Yang terbuka @${detail.detected}. Buka profil @${r.username} di ${r.device.name} · ${slotName(r.userId)}, lalu Verifikasi lagi.`
        : `Belum bisa memverifikasi @${r.username}. Pastikan ${r.device.name} tersambung dan profilnya sudah terbuka di ${slotName(r.userId)}.` })
    } finally { await reload(); setRowBusy(false) }
  }
  async function map(r: Row, move: boolean) {
    setRowBusy(true); setBoardMsg(null)
    try {
      const { data } = await api.post<{ outcomes: { username: string; result: string; reason?: string }[] }>(`/android/devices/${r.device.id}/accounts/map`, { usernames: [r.username], move, platform: r.platform })
      const o = data.outcomes[0]
      setBoardMsg(o && o.result !== 'skipped' ? { ok: true, text: `@${r.username} (${r.platform}) sekarang posting lewat ${r.device.name}.` } : { ok: false, text: `@${r.username} belum bisa dihubungkan: ${o?.reason ?? 'coba scan HP lagi'}.` })
    } catch (e: any) { setBoardMsg({ ok: false, text: e.response?.data?.error || e.message }) }
    finally { await reload(); onChanged(); setRowBusy(false) }
  }

  return <section className="space-y-7">
    <header className="flex flex-wrap items-end justify-between gap-4">
      <div>
        <h1 className="font-display text-3xl font-semibold tracking-tight sm:text-4xl">{PHONES_DESTINATION.label}</h1>
        <p className="mt-1.5 max-w-2xl text-base text-muted-foreground">Semua HP dan akunnya di satu layar. Pilih HP untuk melihat akunnya saja atau mengelolanya.</p>
      </div>
      <div className="flex items-center gap-3 text-sm text-muted-foreground">
        <span><span className="font-semibold tabular-nums text-foreground">{connected}</span> dari {physical.length} HP tersambung</span>
        <Button size="sm" variant="outline" className="gap-1.5" onClick={() => { void discover(); onChanged(); void reload() }}><RefreshCw className="h-3.5 w-3.5" />Cek USB</Button>
      </div>
    </header>
    {error && <p role="alert" className="rounded-lg border border-oxide/30 bg-oxide/10 p-3 text-sm text-oxide">{error}</p>}

    {/* 1 · Every phone, side by side */}
    <div>
    <div role="list" aria-label="HP" style={{ '--cols': Math.min(6, Math.max(1, physical.length + unregistered.length)) } as React.CSSProperties}
      className="-mx-4 flex snap-x snap-mandatory gap-3 overflow-x-auto px-4 pb-1 sm:mx-0 sm:grid sm:grid-cols-[repeat(auto-fill,minmax(220px,1fr))] sm:overflow-visible sm:px-0 sm:pb-0 xl:[grid-template-columns:repeat(var(--cols),minmax(0,1fr))]">
      {physical.map((device) => <div role="listitem" key={device.id} className="w-[70%] max-w-[280px] shrink-0 snap-start sm:w-auto sm:max-w-none">
        <PhoneCard device={device} inv={invs[device.id]} rows={rows.filter((r) => r.device.id === device.id)} selected={selected === device.id}
          onSelect={() => setSelected((s) => (s === device.id ? null : device.id))} onFocus={() => setFocus(device)} />
      </div>)}
      {unregistered.map((p) => <div role="listitem" key={p.serial} className="w-[70%] max-w-[280px] shrink-0 snap-start sm:w-auto sm:max-w-none">
        <NewPhoneCard phone={p} busy={busy === p.serial} onRegister={(name) => register(p.serial, name)} />
      </div>)}
      {!physical.length && !unregistered.length && <div role="listitem" className="flex w-full items-center gap-3 rounded-2xl border border-dashed border-border p-5 text-sm text-muted-foreground sm:col-span-full">
        <Plug className="h-5 w-5 shrink-0" />
        <span>Aktifkan USB debugging, colok kabel, lalu tap “Izinkan” di HP. HP muncul di sini otomatis.</span>
      </div>}
    </div>
    {physical.length > 0 && <p className="mt-3 flex flex-wrap items-center gap-x-4 gap-y-1 text-[13px] text-muted-foreground">
      <span>Satu garis = satu akun:</span>
      {([['bg-patina', 'sudah posting'], ['bg-white/30', 'terjadwal'], ['bg-white/[.12]', 'belum ada jadwal'], ['bg-ochre', 'perlu dibantu'], ['bg-oxide', 'dilewati']] as const).map(([c, l]) =>
        <span key={l} className="inline-flex items-center gap-1.5"><span aria-hidden className={cn('h-3 w-[5px] rounded-[2px]', c)} />{l}</span>)}
      <span className="hidden sm:ml-auto sm:inline">HP baru yang dicolok muncul otomatis.</span>
    </p>}
    </div>

    {chosen && <PhonePanel key={chosen.id} device={chosen} info={chosen.adbSerial ? bySerial.get(chosen.adbSerial) : undefined} inv={invs[chosen.id]}
      rows={rows.filter((r) => r.device.id === chosen.id)} onChanged={onChanged} onReload={reload} onFocus={() => setFocus(chosen)} onClose={() => setSelected(null)} />}

    {/* 2 · Today, as filters · 3 · the accounts */}
    <section aria-labelledby="board-title" className="space-y-4">
      <div className="flex flex-wrap items-baseline justify-between gap-x-6 gap-y-1">
        <h2 id="board-title" className="font-display text-2xl font-semibold">Akun hari ini{chosen && <span className="text-muted-foreground"> · {chosen.name}</span>}</h2>
        <p className="text-sm capitalize text-muted-foreground">{today}</p>
      </div>
      {(() => {
        const active = scoped.filter((r) => r.group !== 'setup')
        const parts = ([['posted', 'bg-patina'], ['waiting', 'bg-white/25'], ['help', 'bg-ochre']] as const).map(([id, c]) => ({ id, c, n: counts[id] }))
        return <div className="panel rounded-2xl px-4 py-4 sm:px-5">
          <p className="font-display text-xl font-semibold leading-snug sm:text-2xl">
            <span className="tabular-nums text-patina">{counts.posted}</span> dari <span className="tabular-nums">{active.length}</span> akun sudah posting hari ini
          </p>
          <div className="mt-3 flex h-2.5 overflow-hidden rounded-full bg-white/[.06]" role="img" aria-label={`${counts.posted} sudah posting, ${counts.waiting} belum, ${counts.help} perlu dibantu`}>
            {active.length > 0 && parts.map((s) => s.n > 0 && <span key={s.id} className={cn('h-full border-r border-background last:border-r-0', s.c)} style={{ width: `${(s.n / active.length) * 100}%` }} />)}
          </div>
          <div role="group" aria-label="Saring status" className="mt-3.5 flex flex-wrap gap-2">
            {GROUPS.filter((g) => g.id !== 'setup' || counts.setup > 0 || group === 'setup').map((g) => {
              const on = group === g.id
              return <button key={g.id} type="button" aria-pressed={on} onClick={() => setGroup(on ? null : g.id)} title={g.hint}
                className={cn('inline-flex items-center gap-2 rounded-full border px-3 py-1.5 text-sm transition-colors focus-visible:outline focus-visible:outline-2 focus-visible:outline-patina',
                  on ? 'border-patina/60 bg-patina/10 text-foreground' : 'border-border text-muted-foreground hover:border-[hsl(var(--line-strong))] hover:text-foreground')}>
                <span className={cn('font-semibold tabular-nums', counts[g.id] ? COUNT_TONE[g.id] : 'text-muted-foreground')}>{counts[g.id]}</span>{g.label}
              </button>
            })}
          </div>
        </div>
      })()}

      <div className="flex flex-wrap items-center gap-3">
        <div role="group" aria-label="Platform" className="inline-flex rounded-full border border-border p-0.5">
          {([null, ...PLATFORMS] as (Platform | null)[]).map((p) => <button key={p ?? 'all'} type="button" aria-pressed={platform === p} onClick={() => setPlatform(p)}
            className={cn('rounded-full px-3.5 py-1.5 text-sm transition-colors focus-visible:outline focus-visible:outline-2 focus-visible:outline-patina', platform === p ? 'bg-secondary text-foreground' : 'text-muted-foreground hover:text-foreground')}>{p ?? 'Semua'}</button>)}
        </div>
        {chosen && <button type="button" onClick={() => setSelected(null)} className="inline-flex items-center gap-1.5 rounded-full border border-patina/40 bg-patina/10 px-3 py-1.5 text-sm text-patina">
          Hanya {chosen.name}<X className="h-3.5 w-3.5" aria-label="Tampilkan semua HP" /></button>}
        <label className="relative ml-auto w-full sm:w-64">
          <span className="sr-only">Cari akun</span>
          <Search aria-hidden className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-muted-foreground" />
          <input value={query} onChange={(e) => setQuery(e.target.value)} placeholder="Cari @akun" className="w-full rounded-full border border-border bg-background/60 py-2 pl-9 pr-3 text-sm placeholder:text-muted-foreground focus-visible:outline focus-visible:outline-2 focus-visible:outline-patina" />
        </label>
      </div>
      {platform === 'TikTok' && <p className="text-sm text-muted-foreground">Akun TikTok terbaca otomatis setiap Scan HP. Posting otomatis TikTok menyusul.</p>}
      {boardMsg && <p role={boardMsg.ok ? 'status' : 'alert'} className={cn('rounded-lg border p-2.5 text-sm', boardMsg.ok ? 'border-patina/30 bg-patina/10' : 'border-ochre/30 bg-ochre/[.07]')}>{boardMsg.text}</p>}

      {visibleGroups.map((g) => {
        const list = scoped.filter((r) => r.group === g.id).sort((a, b) => a.device.name.localeCompare(b.device.name, 'id', { numeric: true }) || a.platform.localeCompare(b.platform) || a.username.localeCompare(b.username))
        const folded = g.id === 'posted' && group !== 'posted' && !query.trim() && !showAllPosted && list.length > 8
        const shown = folded ? list.slice(0, 6) : list
        return <section key={g.id} aria-label={g.label} className={cn('panel overflow-hidden rounded-2xl', g.id === 'help' && 'border-ochre/35')}>
          <h3 className="flex items-baseline justify-between gap-3 border-b border-border px-4 py-3 sm:px-5">
            <span className={cn('font-semibold', g.id === 'help' && 'text-ochre')}>{g.label} <span className="font-normal tabular-nums text-muted-foreground">{list.length}</span></span>
            <span className="hidden text-sm text-muted-foreground sm:inline">{g.hint}</span>
          </h3>
          <ul className="divide-y divide-border/70">{shown.map((r) => <AccountRow key={r.key} r={r} busy={rowBusy} onVerify={verify} onMap={map} />)}</ul>
          {folded && <button type="button" onClick={() => setShowAllPosted(true)} className="w-full border-t border-border px-5 py-3 text-left text-sm text-patina hover:bg-secondary/45 focus-visible:outline focus-visible:outline-2 focus-visible:outline-patina">
            Tampilkan semua {list.length} akun yang sudah posting</button>}
        </section>
      })}
      {!visibleGroups.length && <div className="panel-quiet rounded-2xl px-5 py-8 text-center text-sm text-muted-foreground">
        {rows.length ? 'Tidak ada akun yang cocok dengan pilihan ini.' : physical.length ? 'Belum ada akun. Pilih HP di atas lalu tekan Scan HP.' : 'Colok HP pertama untuk mulai.'}
      </div>}
    </section>

    <CampaignMonitor />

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
          {controlMsg && <p className="rounded-lg border border-oxide/40 p-2 text-sm text-oxide">{controlMsg}</p>}
        </div>
      </div>
    </div>, document.body)}
  </section>
}
