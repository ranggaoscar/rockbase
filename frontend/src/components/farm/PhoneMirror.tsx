import { useEffect, useRef, useState } from 'react'
import { avcCodecString, subscribeMirror, webCodecsSupported, type MirrorQuality } from '@/lib/androidMirror'
import { cn } from '@/lib/utils'

interface Props {
  deviceId: string
  quality: MirrorQuality
  className?: string
  /** Pause the stream (e.g. tile scrolled out of view, or the same phone is open in focus). */
  paused?: boolean
  /** Click on the video, in device-capture pixel coordinates scaled to 0..1. */
  onPoint?: (point: { x: number; y: number }) => void
}

/**
 * Live, read-only phone screen. Decodes H.264 in the browser (WebCodecs, GPU when available) and
 * only streams while visible, so a grid of phones costs little when most tiles are off-screen.
 */
export default function PhoneMirror({ deviceId, quality, className, paused, onPoint }: Props) {
  const canvasRef = useRef<HTMLCanvasElement>(null)
  const boxRef = useRef<HTMLDivElement>(null)
  const [visible, setVisible] = useState(true)
  const [state, setState] = useState<'connecting' | 'live' | 'ended' | 'unsupported'>('connecting')
  const [reason, setReason] = useState('')
  const [fps, setFps] = useState(0)

  useEffect(() => {
    const el = boxRef.current
    if (!el || typeof IntersectionObserver === 'undefined') return
    const observer = new IntersectionObserver(([entry]) => setVisible(entry.isIntersecting), { rootMargin: '120px' })
    observer.observe(el)
    return () => observer.disconnect()
  }, [])

  useEffect(() => {
    if (paused || !visible) return
    if (!webCodecsSupported()) { setState('unsupported'); return }
    const canvas = canvasRef.current
    if (!canvas) return
    const ctx = canvas.getContext('2d')
    let decoder: VideoDecoder | null = null
    let configured = false
    let timestamp = 0
    let frames = 0
    let lastFrames = 0
    setState('connecting'); setReason('')
    const fpsTimer = window.setInterval(() => { setFps(frames - lastFrames); lastFrames = frames }, 1000)

    const makeDecoder = () => {
      decoder?.close()
      configured = false
      decoder = new VideoDecoder({
        output: (frame) => {
          if (canvas.width !== frame.displayWidth || canvas.height !== frame.displayHeight) {
            canvas.width = frame.displayWidth; canvas.height = frame.displayHeight
          }
          ctx?.drawImage(frame, 0, 0)
          frame.close()
          frames++
          setState((s) => (s === 'live' ? s : 'live'))
        },
        error: () => { configured = false },
      })
    }
    makeDecoder()

    const unsubscribe = subscribeMirror(deviceId, quality, {
      meta: (m) => { canvas.width = m.width; canvas.height = m.height; makeDecoder(); setState((s) => (s === 'ended' ? 'connecting' : s)) },
      packet: (p) => {
        if (!decoder || decoder.state === 'closed') makeDecoder()
        const data = new Uint8Array(p.data)
        if (!configured) {
          if (!p.key) return
          const codec = avcCodecString(data)
          if (!codec) return
          try { decoder!.configure({ codec, optimizeForLatency: true, hardwareAcceleration: 'prefer-hardware' }); configured = true }
          catch { return }
        }
        // Keep latency low: if the decoder falls behind, drop deltas until the next key frame.
        if (decoder!.decodeQueueSize > 8 && !p.key) return
        try {
          decoder!.decode(new EncodedVideoChunk({ type: p.key ? 'key' : 'delta', timestamp: (timestamp += 33_333), data }))
        } catch { configured = false }
      },
      end: (e) => { setState('ended'); setReason(e.reason) },
    })
    return () => {
      unsubscribe()
      window.clearInterval(fpsTimer)
      try { decoder?.close() } catch { /* already closed */ }
    }
  }, [deviceId, quality, paused, visible])

  const click = (event: React.MouseEvent<HTMLCanvasElement>) => {
    if (!onPoint || state !== 'live') return
    const rect = event.currentTarget.getBoundingClientRect()
    onPoint({ x: (event.clientX - rect.left) / rect.width, y: (event.clientY - rect.top) / rect.height })
  }

  return (
    <div ref={boxRef} className={cn('relative overflow-hidden rounded-md bg-black', className)}>
      <canvas ref={canvasRef} onClick={click} className={cn('block h-full w-full object-contain', onPoint && state === 'live' && 'cursor-crosshair')} />
      {state !== 'live' && (
        <div className="absolute inset-0 flex items-center justify-center p-3 text-center text-xs text-white/70">
          {paused ? 'Paused' : state === 'unsupported' ? 'This browser cannot decode the live stream (WebCodecs missing)'
            : state === 'ended' ? (/FORBIDDEN|Local Mode|Too many/.test(reason) ? `Stream stopped: ${reason}` : 'Menyambung ulang…') : 'Connecting…'}
        </div>
      )}
      {state === 'live' && quality === 'focus' && <span className="absolute right-1.5 top-1.5 rounded bg-black/60 px-1.5 py-0.5 font-mono text-[10px] text-white/80">{fps} fps</span>}
    </div>
  )
}
