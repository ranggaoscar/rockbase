import type { Socket } from 'socket.io';
import { PrismaClient } from '@prisma/client';
import { androidRuntime } from './AndroidRuntimeService';
import { scrcpyMirror, MirrorQuality } from './ScrcpyMirrorService';
import { logger } from './logger';

/**
 * Socket.io wiring for live Android mirrors (read-only video).
 *
 *   client → android_mirror_join  { deviceId, quality: 'thumb'|'focus' }
 *   client → android_mirror_leave { deviceId, quality }
 *   server → android_mirror_meta   { deviceId, quality, width, height, codec }
 *   server → android_mirror_packet { deviceId, quality, key, data: ArrayBuffer }
 *   server → android_mirror_end    { deviceId, quality, reason }
 *
 * Viewing is allowed for Admin/Operator in Local Mode only. The mirror never sends input.
 */
const prisma = new PrismaClient();
const MAX_MIRRORS_PER_SOCKET = 24;

export function registerAndroidMirrorHandlers(socket: Socket, isLocalMode: boolean) {
  const subscriptions = new Map<string, () => void>();
  const keyOf = (deviceId: string, quality: string) => `${deviceId}|${quality}`;

  socket.on('android_mirror_join', async (payload: { deviceId?: unknown; quality?: unknown }) => {
    const deviceId = String(payload?.deviceId ?? '');
    const quality = (payload?.quality === 'focus' ? 'focus' : 'thumb') as MirrorQuality;
    const key = keyOf(deviceId, quality);
    const end = (reason: string) => socket.emit('android_mirror_end', { deviceId, quality, reason });
    if (!isLocalMode) return end('Android mirror requires Windows Local Mode');
    if (!['Admin', 'Operator'].includes(socket.data.user?.role)) return end('FORBIDDEN');
    if (subscriptions.has(key)) return;
    if (subscriptions.size >= MAX_MIRRORS_PER_SOCKET) return end('Too many mirrors open in this window');
    // Reserve with a unique token before the first await. A leave (or leave + re-join) while this join
    // is still starting replaces/removes the token, and this join then releases its own subscription.
    const token = () => undefined;
    let mine: () => void = token;
    subscriptions.set(key, token);
    let skipping = false;
    try {
      const device = await prisma.androidDevice.findUnique({ where: { id: deviceId } });
      if (!device) throw new Error('Device not found');
      const serial = await androidRuntime.resolveSerial(device.avdName);
      if (!serial) throw new Error('Device is not connected');
      const unsubscribe = await scrcpyMirror.subscribe(serial, quality, {
        onMeta: (meta) => socket.emit('android_mirror_meta', { deviceId, quality, ...meta }),
        onPacket: (packet) => {
          // A congested client drops frames instead of buffering without bound. Once a delta is dropped
          // the following deltas are undecodable, so skip until the next key frame.
          if (packet.key) skipping = false;
          else if (skipping || Number((socket.conn as any)?.writeBuffer?.length ?? 0) > 120) { skipping = true; return; }
          socket.emit('android_mirror_packet', { deviceId, quality, key: packet.key, data: packet.data });
        },
        onEnd: (reason) => { if (subscriptions.get(key) === mine) subscriptions.delete(key); end(reason); },
      });
      if (subscriptions.get(key) !== token) { unsubscribe(); return; } // left (or re-joined) while starting
      mine = unsubscribe;
      subscriptions.set(key, unsubscribe);
    } catch (error: any) {
      if (subscriptions.get(key) === token) subscriptions.delete(key);
      logger.warn('Android mirror join failed', { deviceId, quality, error: error?.message });
      end(error?.message || 'Mirror failed');
    }
  });

  socket.on('android_mirror_leave', (payload: { deviceId?: unknown; quality?: unknown }) => {
    const key = keyOf(String(payload?.deviceId ?? ''), payload?.quality === 'focus' ? 'focus' : 'thumb');
    const unsubscribe = subscriptions.get(key);
    subscriptions.delete(key);
    unsubscribe?.();
  });

  socket.on('disconnect', () => {
    for (const unsubscribe of subscriptions.values()) unsubscribe();
    subscriptions.clear();
  });
}
