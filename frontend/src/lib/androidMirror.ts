import { io, type Socket } from 'socket.io-client'

/**
 * One shared socket for every live Android mirror on the page. The backend relays raw H.264
 * (Annex B, SPS/PPS prefixed to every key frame); the browser decodes it with WebCodecs.
 */
export type MirrorQuality = 'thumb' | 'focus'
export interface MirrorMeta { deviceId: string; quality: MirrorQuality; width: number; height: number }
export interface MirrorPacket { deviceId: string; quality: MirrorQuality; key: boolean; data: ArrayBuffer }
export interface MirrorEnd { deviceId: string; quality: MirrorQuality; reason: string }

type Handlers = { meta: (m: MirrorMeta) => void; packet: (p: MirrorPacket) => void; end: (e: MirrorEnd) => void }

let socket: Socket | null = null
const handlers = new Map<string, Set<Handlers>>()
const keyOf = (deviceId: string, quality: MirrorQuality) => `${deviceId}|${quality}`

// A stream also ends when the phone drops off USB/ADB for a moment. Keep asking while someone still
// watches: 3 s, 6 s, 12 s … capped at 30 s. Permission/mode refusals are final.
const FINAL = /FORBIDDEN|Local Mode|Too many mirrors/
const retries = new Map<string, { attempt: number; timer: number }>()
function scheduleRejoin(e: MirrorEnd) {
  const key = keyOf(e.deviceId, e.quality)
  if (!handlers.has(key) || FINAL.test(e.reason || '') || retries.get(key)?.timer) return
  const attempt = (retries.get(key)?.attempt ?? 0) + 1
  const timer = window.setTimeout(() => {
    retries.set(key, { attempt, timer: 0 })
    if (handlers.has(key) && socket?.connected) socket.emit('android_mirror_join', { deviceId: e.deviceId, quality: e.quality })
  }, Math.min(30000, 3000 * 2 ** (attempt - 1)))
  retries.set(key, { attempt, timer })
}

function getSocket(): Socket {
  if (socket) return socket
  const token = localStorage.getItem('sc_token')
  socket = io({ transports: ['websocket'], reconnection: true, reconnectionDelay: 1500, auth: token ? { token } : undefined })
  const dispatch = <K extends keyof Handlers>(kind: K) => (payload: Parameters<Handlers[K]>[0]) => {
    for (const h of handlers.get(keyOf(payload.deviceId, payload.quality)) ?? []) (h[kind] as (p: typeof payload) => void)(payload)
  }
  socket.on('android_mirror_meta', (m: MirrorMeta) => { retries.delete(keyOf(m.deviceId, m.quality)); dispatch('meta')(m) })
  socket.on('android_mirror_packet', dispatch('packet'))
  socket.on('android_mirror_end', (e: MirrorEnd) => { dispatch('end')(e); scheduleRejoin(e) })
  // Transport loss does not deliver android_mirror_end. Invalidate the frozen frame;
  // Socket.IO owns reconnect and the next connect event will join each stream once.
  socket.on('disconnect', () => {
    for (const { timer } of retries.values()) window.clearTimeout(timer)
    retries.clear()
    for (const [key, listeners] of handlers) {
      const [deviceId, quality] = key.split('|')
      for (const listener of listeners) listener.end({ deviceId, quality: quality as MirrorQuality, reason: 'Disconnected' })
    }
  })
  // Re-join every open mirror after a reconnect (backend restart, sleep, etc.).
  socket.on('connect', () => {
    for (const key of handlers.keys()) {
      const [deviceId, quality] = key.split('|')
      socket?.emit('android_mirror_join', { deviceId, quality })
    }
  })
  return socket
}

export function subscribeMirror(deviceId: string, quality: MirrorQuality, h: Handlers): () => void {
  const s = getSocket()
  const key = keyOf(deviceId, quality)
  let set = handlers.get(key)
  if (!set) { set = new Set(); handlers.set(key, set) }
  const first = set.size === 0
  set.add(h)
  if (first && s.connected) s.emit('android_mirror_join', { deviceId, quality })
  return () => {
    set!.delete(h)
    if (!set!.size) {
      handlers.delete(key)
      const pending = retries.get(key); if (pending?.timer) window.clearTimeout(pending.timer)
      retries.delete(key)
      s.emit('android_mirror_leave', { deviceId, quality })
    }
  }
}

/** `avc1.PPCCLL` from the first SPS NAL unit in an Annex B buffer, or null. */
export function avcCodecString(data: Uint8Array): string | null {
  for (let i = 0; i + 4 < data.length; i++) {
    const three = data[i] === 0 && data[i + 1] === 0 && data[i + 2] === 1
    if (!three) continue
    const nal = i + 3
    if ((data[nal] & 0x1f) === 7 && nal + 3 < data.length) {
      const hex = (v: number) => v.toString(16).padStart(2, '0')
      return `avc1.${hex(data[nal + 1])}${hex(data[nal + 2])}${hex(data[nal + 3])}`
    }
  }
  return null
}

export const webCodecsSupported = () => typeof window !== 'undefined' && 'VideoDecoder' in window
