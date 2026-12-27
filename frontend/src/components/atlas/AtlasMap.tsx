import { useLayoutEffect, useMemo, useRef, useState } from 'react'
import { RotateCcw, RotateCw, Focus } from 'lucide-react'
import { colors, fmt, groups, type Point } from './model'
import { draw, type Hit } from './projection'

const start = -0.46
export default function AtlasMap({
  list,
  active,
  onPick,
  comparable = true,
}: {
  list: Point[]
  active: Point
  onPick: (r: Point) => void
  comparable?: boolean
}) {
  const surface = useRef<HTMLCanvasElement>(null)
  const hits = useRef<Hit[]>([])
  const drag = useRef<{ x: number; angle: number; moved: boolean } | null>(null)
  const [angle, turn] = useState(start)
  const [flat, flatMode] = useState(false)
  const [compare, overlay] = useState(false)
  const [width, setWidth] = useState(0)
  const [tip, show] = useState<{ r: Point; x: number; y: number } | null>(null)
  const labels = groups[active.ai ? 'ai' : 'seo']
  const scene = useMemo(
    () =>
      labels.map((_, g) => {
        const subset = list.filter((r) => r.g === g).sort((a, b) => b.i - a.i || b.c - a.c)
        const bars = subset.slice(0, width < 470 ? 5 : 8)
        if (active.g === g && !bars.includes(active)) bars[bars.length - 1] = active
        return bars
      }),
    [list, active, width, labels],
  )
  useLayoutEffect(() => {
    const canvas = surface.current!
    function paint() {
      setWidth(canvas.clientWidth)
      hits.current = draw(canvas, scene, active, angle, flat, compare, tip?.r.k ?? '')
    }
    paint()
    const observer = new ResizeObserver(paint)
    observer.observe(canvas)
    return () => observer.disconnect()
  }, [scene, active, angle, flat, compare, tip?.r])
  function hit(x: number, y: number) {
    return [...hits.current].reverse().find((h) => x >= h.x && x <= h.x + h.w && y >= h.y && y <= h.y + h.h)?.r
  }
  const keys = scene.flat()
  return (
    <div className="rb-map rb-card">
      <div className="rb-row between">
        <div>
          <h3>
            {flat ? 'Perbandingan 2D' : 'Peta 3D'} · {flat ? Math.min(keys.length, 12) : keys.length}{' '}
            {active.ai ? 'URL' : 'keyword'}
          </h3>
          <small>{flat ? 'Panjang bar = tayangan' : 'Tinggi ∝ √tayangan · geser untuk memutar'}</small>
        </div>
        <div className="rb-row compact">
          {comparable && (
            <button aria-pressed={compare} onClick={() => overlay(!compare)}>
              Bandingkan
            </button>
          )}
          {!flat && (
            <>
              <button aria-label="Putar kiri" onClick={() => turn(angle - 0.26)}>
                <RotateCcw />
              </button>
              <button aria-label="Putar kanan" onClick={() => turn(angle + 0.26)}>
                <RotateCw />
              </button>
              <button aria-label="Sudut awal" onClick={() => turn(start)}>
                <Focus />
              </button>
            </>
          )}
          <button onClick={() => flatMode(!flat)}>Lihat {flat ? '3D' : '2D'}</button>
        </div>
      </div>
      {compare && (
        <small className="rb-gold">
          Garis kuning menunjukkan periode lalu. Tanda — berarti data tidak tersedia.
        </small>
      )}
      <div className="rb-stage">
        <canvas
          ref={surface}
          tabIndex={0}
          aria-label="Peta pencarian. Gunakan panah kiri dan kanan untuk memutar, atas dan bawah untuk memilih. Data lengkap ada di tabel."
          onPointerDown={(e) => {
            drag.current = { angle, x: e.clientX, moved: false }
            e.currentTarget.setPointerCapture(e.pointerId)
          }}
          onPointerMove={(e) => {
            const d = drag.current
            if (d) {
              if (Math.abs(e.clientX - d.x) > 4) {
                d.moved = true
                show(null)
                if (!flat) turn(d.angle + (e.clientX - d.x) * 0.009)
              }
              return
            }
            if (e.pointerType === 'touch') return
            const { offsetX: x, offsetY: y } = e.nativeEvent
            const r = hit(x, y)
            show(r ? { r, x: Math.max(0, Math.min(width - 220, x + 8)), y: Math.max(1, y - 74) } : null)
          }}
          onPointerLeave={() => show(null)}
          onPointerCancel={() => {
            drag.current = null
            show(null)
          }}
          onPointerUp={(e) => {
            const r = hit(e.nativeEvent.offsetX, e.nativeEvent.offsetY)
            if (drag.current && !drag.current.moved && r) onPick(r)
            drag.current = null
            show(null)
          }}
          onKeyDown={(e) => {
            if (!e.key.startsWith('Arrow')) return
            e.preventDefault()
            if (e.key === 'ArrowLeft' || e.key === 'ArrowRight')
              turn(angle + (e.key === 'ArrowLeft' ? -0.26 : 0.26))
            else onPick(keys[(keys.indexOf(active) + (e.key === 'ArrowUp' ? -1 : 1) + keys.length) % keys.length])
          }}
        />
        {tip && list.includes(tip.r) && (
          <div className="rb-tip" style={{ top: tip.y, left: tip.x }}>
            {tip.r.label.slice(0, 70)} · {tip.r.i} tayang · {tip.r.c} klik{' '}
            {tip.r.p != null && ' · posisi ' + fmt(tip.r.p, 1)}
          </div>
        )}
      </div>
      <div className="rb-row">
        {labels.map(
          (label, i) =>
            !!scene[i].length && (
              <small key={label}>
                <i style={{ background: colors[i] }} />
                {label}
              </small>
            ),
        )}
        {!flat && <small>◆ Ada klik</small>}
      </div>
    </div>
  )
}
