import { useCallback, useEffect, useState } from 'react'
import { ArrowLeft, Circle, Maximize2, Plug, Smartphone, Wifi, Signal, X } from 'lucide-react'
import api from '@/lib/api'
import { Button } from '@/components/ui/button'
import { Badge } from '@/components/ui/badge'
import PhoneMirror from '@/components/farm/PhoneMirror'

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

const tone: Record<string, string> = {
  READY: 'bg-emerald-500', BUSY: 'bg-sky-500', ATTENTION: 'bg-amber-500', ERROR: 'bg-red-500', OFFLINE: 'bg-zinc-500', BOOTING: 'bg-amber-500',
}

/** What the phone is doing right now, in plain words, from status + lease. */
function activity(device: PhoneDevice): { label: string; detail: string | null; agent: boolean } {
  const lease = device.lease
  if (lease?.ownerId?.startsWith('operator:')) return { label: 'Operator sedang memegang HP', detail: null, agent: false }
  if (device.status === 'BUSY' || (lease && !lease.ownerId.startsWith('idle:'))) {
    return { label: 'Agent bekerja', detail: lease ? `job ${lease.jobId.slice(0, 8)}` : null, agent: true }
  }
  if (device.status === 'OFFLINE') return { label: 'Tidak tersambung', detail: 'colok USB / izinkan debugging', agent: false }
  if (device.status === 'ATTENTION' || device.status === 'ERROR') return { label: 'Perlu dicek', detail: device.lastError ?? null, agent: false }
  return { label: device.queueCount ? `Siap · ${device.queueCount} antre` : 'Siap', detail: null, agent: false }
}

function SlotChips({ users }: { users: Slot[] }) {
  return <div className="flex flex-wrap gap-1">{users.map((u) => (
    <span key={u.userId} className={`rounded border px-1.5 py-0.5 text-[10px] ${u.instagramInstalled ? 'border-emerald-500/40 text-emerald-400' : 'border-border text-muted-foreground'}`}>
      {u.userId === 0 ? 'Utama' : u.userId === 999 ? 'Dual app' : u.name} · IG {u.instagramInstalled ? '✓' : '—'}
    </span>))}</div>
}

export default function PhoneWall({ devices, onChanged }: { devices: PhoneDevice[]; onChanged: () => void }) {
  const [phones, setPhones] = useState<Discovered[]>([])
  const [names, setNames] = useState<Record<string, string>>({})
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

  async function register(serial: string) {
    setBusy(serial)
    try { await api.post('/android/devices/physical', { serial, name: names[serial] || undefined }); await discover(); onChanged() }
    catch (err: any) { setError(err.response?.data?.error || err.message) }
    finally { setBusy(null) }
  }

  async function control(device: PhoneDevice, body: Record<string, unknown>) {
    setControlMsg('')
    try { await api.post(`/android/devices/${device.id}/control`, body) }
    catch (err: any) { setControlMsg(err.response?.data?.error || err.message) }
  }

  return <section className="space-y-4">
    <div className="flex flex-wrap items-end justify-between gap-2">
      <div>
        <h2 className="text-lg font-semibold">HP tersambung</h2>
        <p className="text-sm text-muted-foreground">Layar live dari HP lewat USB. Mirror hanya menonton; kendali tetap lewat antrean agent atau tombol operator.</p>
      </div>
      <Button size="sm" variant="outline" onClick={() => { void discover(); onChanged() }}>Scan USB</Button>
    </div>
    {error && <p role="alert" className="rounded border border-red-500/40 p-2 text-sm text-red-400">{error}</p>}

    {unregistered.map((p) => (
      <div key={p.serial} className="flex flex-wrap items-center gap-3 rounded-lg border border-dashed border-sky-500/50 bg-sky-500/5 p-3">
        <Plug className="h-5 w-5 text-sky-400" />
        <div className="min-w-0 flex-1">
          <p className="font-medium">HP baru: {p.model || p.serial} <span className="font-mono text-xs text-muted-foreground">{p.serial}</span></p>
          <p className="text-xs text-muted-foreground">
            {p.authorized ? [p.manufacturer, p.androidVersion && `Android ${p.androidVersion}`, p.miuiVersion && `MIUI ${p.miuiVersion}`].filter(Boolean).join(' · ') : p.hint}
          </p>
          {p.authorized && <div className="mt-1"><SlotChips users={p.users} /></div>}
        </div>
        {p.authorized && <>
          <input aria-label="Nama HP" className="w-36 rounded border border-border bg-background px-2 py-1 text-sm" placeholder={`HP-${p.serial.slice(-4).toUpperCase()}`}
            value={names[p.serial] ?? ''} onChange={(e) => setNames({ ...names, [p.serial]: e.target.value })} />
          <Button size="sm" disabled={busy !== null} onClick={() => register(p.serial)}>{busy === p.serial ? 'Mendaftarkan…' : 'Daftarkan'}</Button>
        </>}
      </div>
    ))}

    {!physical.length && !unregistered.length && <p className="text-sm text-muted-foreground">Belum ada HP. Colok HP Android dengan USB debugging aktif, lalu tekan Scan USB.</p>}

    <div className="grid gap-4 [grid-template-columns:repeat(auto-fill,minmax(190px,1fr))]">
      {physical.map((device) => {
        const info = device.adbSerial ? bySerial.get(device.adbSerial) : undefined
        const act = activity(device)
        return <article key={device.id} className={`overflow-hidden rounded-xl border bg-card ${act.agent ? 'border-sky-500/70 shadow-[0_0_0_1px_rgba(14,165,233,.35)]' : 'border-border'}`}>
          <header className="flex items-center justify-between gap-2 px-3 py-2">
            <div className="min-w-0">
              <p className="truncate text-sm font-semibold">{device.name}</p>
              <p className="truncate text-[11px] text-muted-foreground">{device.model || info?.model || device.adbSerial}</p>
            </div>
            <span className={`h-2.5 w-2.5 shrink-0 rounded-full ${tone[device.status] ?? 'bg-zinc-500'}`} title={device.status} />
          </header>
          <button type="button" className="group relative block w-full" onClick={() => setFocus(device)} disabled={device.status === 'OFFLINE'}>
            {device.status === 'OFFLINE'
              ? <div className="flex aspect-[9/20] items-center justify-center bg-black/80 text-xs text-white/60">Tidak tersambung</div>
              : <PhoneMirror deviceId={device.id} quality="thumb" paused={focus?.id === device.id} className="aspect-[9/20] w-full" />}
            <span className="absolute bottom-2 right-2 hidden rounded bg-black/70 p-1 text-white group-hover:block"><Maximize2 className="h-3.5 w-3.5" /></span>
          </button>
          <footer className="space-y-1.5 px-3 py-2 text-xs">
            <p className={`flex items-center gap-1.5 font-medium ${act.agent ? 'text-sky-400' : ''}`}>
              {act.agent && <Circle className="h-2 w-2 animate-pulse fill-current" />}{act.label}
              {act.detail && <span className="truncate font-normal text-muted-foreground">· {act.detail}</span>}
            </p>
            <div className="flex flex-wrap items-center gap-2 text-[11px] text-muted-foreground">
              {info?.network === 'WIFI' && <span className="inline-flex items-center gap-1 text-amber-400" title={info.hint ?? ''}><Wifi className="h-3 w-3" />Wi-Fi</span>}
              {info?.network === 'CELLULAR' && <span className="inline-flex items-center gap-1 text-emerald-400"><Signal className="h-3 w-3" />Data seluler</span>}
              {info?.batteryLevel != null && <span>{info.batteryLevel}%{info.batteryTempC != null ? ` · ${info.batteryTempC.toFixed(0)}°C` : ''}</span>}
              <span>{device._count.accounts} akun</span>
            </div>
            {info?.users?.length ? <SlotChips users={info.users} /> : null}
          </footer>
        </article>
      })}
    </div>

    {focus && <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/80 p-4" role="dialog" aria-label={`Live ${focus.name}`}>
      <div className="flex max-h-full gap-4">
        <PhoneMirror deviceId={focus.id} quality="focus" className="h-[86vh] aspect-[9/20]"
          onPoint={(p) => control(focus, { action: 'tap-ratio', x: p.x, y: p.y })} />
        <div className="flex w-56 flex-col gap-2 text-white">
          <div className="flex items-center justify-between"><p className="font-semibold">{focus.name}</p>
            <button type="button" aria-label="Tutup" onClick={() => setFocus(null)} className="rounded p-1 hover:bg-white/10"><X className="h-4 w-4" /></button></div>
          <Badge variant="outline" className="w-fit text-white">{activity(focus).label}</Badge>
          <p className="text-xs text-white/60">Klik layar untuk tap. Ditolak otomatis kalau agent sedang memakai HP ini.</p>
          <Button size="sm" variant="outline" className="gap-1.5" onClick={() => control(focus, { action: 'back' })}><ArrowLeft className="h-3.5 w-3.5" />Back</Button>
          <Button size="sm" variant="outline" className="gap-1.5" onClick={() => control(focus, { action: 'home' })}><Smartphone className="h-3.5 w-3.5" />Home</Button>
          {controlMsg && <p className="rounded border border-red-500/40 p-2 text-xs text-red-300">{controlMsg}</p>}
        </div>
      </div>
    </div>}
  </section>
}
