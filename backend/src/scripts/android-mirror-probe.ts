/**
 * Live probe (real device, read-only): subscribe to a scrcpy mirror for N seconds and write the raw
 * H.264 stream to a file so it can be checked with ffprobe. Never taps or types.
 *
 *   npx ts-node --transpile-only src/scripts/android-mirror-probe.ts <serial> [thumb|focus] [seconds] [out.h264]
 */
import { writeFileSync } from 'fs';
import { scrcpyMirror, MirrorQuality } from '../services/ScrcpyMirrorService';

async function main() {
  const [serial, quality = 'thumb', secondsArg = '6', out] = process.argv.slice(2);
  if (!serial) throw new Error('usage: android-mirror-probe <serial> [thumb|focus] [seconds] [out.h264]');
  const chunks: Buffer[] = [];
  let keys = 0; let packets = 0; let firstAt = 0; let meta: unknown = null; let ended: string | null = null;
  const started = Date.now();
  const unsubscribe = await scrcpyMirror.subscribe(serial, quality as MirrorQuality, {
    onMeta: (m) => { meta = m; },
    onPacket: (p) => { if (!firstAt) firstAt = Date.now(); packets++; if (p.key) keys++; chunks.push(p.data); },
    onEnd: (reason) => { ended = reason; },
  });
  const connectMs = Date.now() - started;
  await new Promise((resolve) => setTimeout(resolve, Number(secondsArg) * 1000));
  unsubscribe();
  scrcpyMirror.stopAll('probe done');
  const bytes = chunks.reduce((sum, c) => sum + c.length, 0);
  if (out) writeFileSync(out, Buffer.concat(chunks));
  console.log(JSON.stringify({ serial, quality, meta, connectMs, firstPacketMs: firstAt ? firstAt - started : null, packets, keyFrames: keys,
    kbps: Math.round((bytes * 8) / 1000 / Number(secondsArg)), endedEarly: ended }));
  setTimeout(() => process.exit(0), 500);
}

main().catch((error) => { console.error(error); process.exit(1); });
