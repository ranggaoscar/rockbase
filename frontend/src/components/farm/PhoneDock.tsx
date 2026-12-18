import { useEffect, useState } from 'react'
import { Link } from 'react-router-dom'
import { ArrowRight, Plug, Smartphone } from 'lucide-react'
import api from '@/lib/api'
import PhoneMirror from '@/components/farm/PhoneMirror'
import { cn } from '@/lib/utils'

interface Device { id: string; name: string; kind?: string; model?: string | null; status: string; lease?: { ownerId: string } | null }
interface InvAccount { username: string; missing: boolean; rockbase: null | { engine: string; homeDeviceId: string | null } }
interface Inventory { slots: { platform?: string; userId: number; accounts: InvAccount[] }[]; lastScanAt: string | null; total: number; scan: { state: string } | null }

interface Row { device: Device; inv: Inventory | null }

/**
 * Home entry to the social accounts that live on plugged-in phones: one small live handset per
 * phone with how many accounts it holds and how many RockBase can already post through it.
 */
export default function PhoneDock() {
  const [rows, setRows] = useState<Row[] | null>(null)
  const [unavailable, setUnavailable] = useState(false)

  useEffect(() => {
    let alive = true
    const load = async () => {
      try {
        const devices = ((await api.get<{ devices: Device[] }>('/android/devices')).data.devices ?? []).filter((d) => d.kind === 'PHYSICAL')
        const withInv = await Promise.all(devices.map(async (device) => ({ device,
          inv: await api.get<Inventory>(`/android/devices/${device.id}/accounts`).then((r) => r.data).catch(() => null) })))
        if (alive) setRows(withInv)
      } catch { if (alive) setUnavailable(true) }
    }
    void load()
    const timer = window.setInterval(load, 15000)
    return () => { alive = false; window.clearInterval(timer) }
  }, [])

  if (unavailable) return null

  return <section aria-labelledby="phones-home" className="space-y-3">
    <div className="flex items-end justify-between gap-3">
      <div>
        <h2 id="phones-home" className="font-display text-xl font-semibold">Social media di HP</h2>
        <p className="text-sm text-muted-foreground">Akun Instagram yang login di HP yang tercolok ke komputer ini.</p>
      </div>
      <Link to="/android-farm" className="inline-flex min-h-11 shrink-0 items-center gap-1 whitespace-nowrap text-sm text-patina">Kelola HP<ArrowRight className="h-4 w-4" /></Link>
    </div>

    <div className="grid gap-3 sm:grid-cols-2 xl:grid-cols-3">
      {rows === null && <div className="panel h-[132px] animate-pulse rounded-2xl" aria-busy />}
      {rows?.map(({ device, inv }) => {
        // Home (frozen) speaks about Instagram accounts; TikTok lives on the Phones & Accounts page.
        const present = (inv?.slots ?? []).filter((s) => (s.platform ?? 'Instagram') === 'Instagram').flatMap((s) => s.accounts).filter((a) => !a.missing)
        const ready = present.filter((a) => a.rockbase?.engine === 'android' && a.rockbase.homeDeviceId === device.id).length
        const unmapped = present.length - ready
        const offline = device.status === 'OFFLINE'
        const working = inv?.scan?.state === 'running' || device.status === 'BUSY' || Boolean(device.lease && !device.lease.ownerId.startsWith('idle:'))
        return <Link key={device.id} to="/android-farm" className="panel sheen group flex min-w-0 items-center gap-4 rounded-2xl p-3 pr-5 transition-[border-color] hover:border-[hsl(var(--line-strong))]">
          <div className={cn('w-[60px] shrink-0 rounded-[14px] bg-[#0b0c0f] p-[3px] ring-1 ring-white/10', working && 'ring-sky-400/60')}>
            <div className="overflow-hidden rounded-[11px] bg-black">
              {offline ? <div className="flex aspect-[9/20] items-center justify-center text-white/30"><Plug className="h-4 w-4" /></div>
                : <PhoneMirror deviceId={device.id} quality="thumb" className="aspect-[9/20] w-full rounded-none" />}
            </div>
          </div>
          <div className="min-w-0 flex-1">
            <p className="truncate font-medium">{device.name}</p>
            <p className="font-display mt-1 text-3xl font-semibold tabular-nums leading-none">{inv?.lastScanAt ? present.length : '—'}
              <span className="ml-1.5 font-sans text-sm font-normal text-muted-foreground">akun</span></p>
            <p className="mt-1.5 text-sm text-muted-foreground">
              {offline ? 'Tidak tersambung'
                : working ? <span className="text-sky-300">Agent sedang bekerja</span>
                : !inv?.lastScanAt ? 'Belum discan'
                : unmapped ? <>{ready} terhubung · <span className="text-amber-300">{unmapped} belum dihubungkan</span></>
                : `${ready} terhubung ke RockBase`}
            </p>
          </div>
        </Link>
      })}
      {rows !== null && <Link to="/android-farm" className="flex items-center py-4 sm:min-h-[132px] gap-3 rounded-2xl border border-dashed border-border p-4 text-sm text-muted-foreground transition-colors hover:text-foreground">
        <Smartphone className="h-5 w-5 shrink-0" />
        <span>{rows.length ? 'Colok HP lain untuk menambah akun' : 'Colok HP dengan USB debugging aktif untuk mulai'}</span>
      </Link>}
    </div>
  </section>
}
