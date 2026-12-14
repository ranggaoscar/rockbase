import { ChildProcess, execFile, spawn } from 'child_process';
import { createHash, randomInt } from 'crypto';
import { createWriteStream, existsSync, mkdirSync, readFileSync, renameSync } from 'fs';
import * as https from 'https';
import * as net from 'net';
import * as path from 'path';
import { promisify } from 'util';
import { androidAdbPath } from './AndroidIdentityService';
import { isAdbSerial } from './androidSerial';
import { logger } from './logger';

/**
 * Live, read-only screen mirror of an Android device (phone or emulator) via scrcpy-server.
 *
 * The phone's own hardware encoder produces H.264; this process only relays bytes, the browser
 * decodes with WebCodecs. `control=false`: the mirror can never tap or type. Operator input keeps
 * going through the leased /control endpoint and agents through the scheduler.
 *
 * One scrcpy session per (serial, quality) is shared by every viewer and stopped shortly after the
 * last viewer leaves, so an unwatched phone costs nothing.
 */

export const SCRCPY_VERSION = '5.1';
// Published SHA-256 for scrcpy-server-v5.1 (github.com/Genymobile/scrcpy/blob/v5.1/doc/build.md).
const SCRCPY_SHA256 = '7adb82c9634e015df3b34d7eef44a2a0fde4cd2a5d302a886e438e47f15c1739';
const SCRCPY_URL = `https://github.com/Genymobile/scrcpy/releases/download/v${SCRCPY_VERSION}/scrcpy-server-v${SCRCPY_VERSION}`;
const DEVICE_JAR = '/data/local/tmp/rockbase-scrcpy-server.jar';

export type MirrorQuality = 'thumb' | 'focus';
const PROFILES: Record<MirrorQuality, { maxSize: number; maxFps: number; bitRate: number }> = {
  // Grid tiles: small and cheap. Focus: one phone opened large.
  thumb: { maxSize: 640, maxFps: 12, bitRate: 1_000_000 },
  focus: { maxSize: 1280, maxFps: 30, bitRate: 4_000_000 },
};

export interface MirrorMeta { width: number; height: number; codec: 'h264' }
export interface MirrorListener {
  onMeta(meta: MirrorMeta): void;
  onPacket(packet: { data: Buffer; key: boolean; config: boolean; pts: number }): void;
  onEnd(reason: string): void;
}

const runFile = promisify(execFile);
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

function serverJarPath(): string {
  if (process.env.SCRCPY_SERVER_PATH) return process.env.SCRCPY_SERVER_PATH;
  return path.resolve(__dirname, '..', '..', '..', 'rockbase-data', 'tools', `scrcpy-server-v${SCRCPY_VERSION}`);
}

const sha256 = (file: string) => createHash('sha256').update(readFileSync(file)).digest('hex');

function download(url: string, target: string, redirects = 5): Promise<void> {
  return new Promise((resolve, reject) => {
    https.get(url, (res) => {
      if (res.statusCode && res.statusCode >= 300 && res.statusCode < 400 && res.headers.location && redirects > 0) {
        res.resume(); download(res.headers.location, target, redirects - 1).then(resolve, reject); return;
      }
      if (res.statusCode !== 200) { res.resume(); reject(new Error(`scrcpy-server download failed: HTTP ${res.statusCode}`)); return; }
      const out = createWriteStream(target);
      res.pipe(out);
      out.on('finish', () => out.close(() => resolve()));
      out.on('error', reject);
    }).on('error', reject);
  });
}

let jarReady: Promise<string> | null = null;
/** Local jar, fetched from the official release on first use and verified against the pinned hash. */
export function ensureServerJar(): Promise<string> {
  if (!jarReady) {
    jarReady = (async () => {
      const file = serverJarPath();
      if (!existsSync(file)) {
        mkdirSync(path.dirname(file), { recursive: true });
        const partial = `${file}.part`;
        await download(SCRCPY_URL, partial);
        if (sha256(partial) !== SCRCPY_SHA256) throw new Error('scrcpy-server checksum mismatch; refusing to use it');
        renameSync(partial, file);
      }
      if (!process.env.SCRCPY_SERVER_PATH && sha256(file) !== SCRCPY_SHA256) throw new Error(`scrcpy-server at ${file} does not match the pinned SHA-256`);
      return file;
    })().catch((error) => { jarReady = null; throw error; });
  }
  return jarReady;
}

async function adb(serial: string, args: string[], timeout = 15000): Promise<string> {
  const { stdout } = await runFile(androidAdbPath(), ['-s', serial, ...args], { timeout, windowsHide: true, maxBuffer: 1024 * 1024 });
  return String(stdout).trim();
}

class MirrorSession {
  private listeners = new Set<MirrorListener>();
  private waitingForKey = new Set<MirrorListener>();
  private child: ChildProcess | null = null;
  private socket: net.Socket | null = null;
  private port: number | null = null;
  private meta: MirrorMeta | null = null;
  /** Latest SPS/PPS config packet; the server sends it separately, so it is prefixed to key frames here. */
  private config: Buffer | null = null;
  /** Current group of pictures for late joiners, bounded so a long static GOP cannot grow forever. */
  private gop: { data: Buffer; key: boolean; config: boolean; pts: number }[] = [];
  private gopBytes = 0;
  private stopTimer: NodeJS.Timeout | null = null;
  private ended = false;
  readonly startedAt = Date.now();
  bytes = 0;
  packets = 0;

  constructor(readonly serial: string, readonly quality: MirrorQuality, private readonly onClosed: () => void) {}

  get viewers() { return this.listeners.size; }

  add(listener: MirrorListener) {
    if (this.stopTimer) { clearTimeout(this.stopTimer); this.stopTimer = null; }
    this.listeners.add(listener);
    if (this.meta) listener.onMeta(this.meta);
    // A late viewer cannot decode P-frames without their references. Replay the current GOP
    // (config-prefixed key frame + every delta since), so even a static screen shows immediately.
    if (this.gop.length) { for (const packet of this.gop) listener.onPacket(packet); }
    else this.waitingForKey.add(listener);
  }

  remove(listener: MirrorListener) {
    this.listeners.delete(listener);
    this.waitingForKey.delete(listener);
    if (!this.listeners.size && !this.stopTimer) this.stopTimer = setTimeout(() => this.stop('no viewers'), 4000);
  }

  async start() {
    const jar = await ensureServerJar();
    const localSize = readFileSync(jar).length;
    const remote = await adb(this.serial, ['shell', `stat -c %s ${DEVICE_JAR} 2>/dev/null || echo 0`]).catch(() => '0');
    if (Number(remote) !== localSize) await adb(this.serial, ['push', jar, DEVICE_JAR], 60000);

    const scid = randomInt(1, 0x7fffffff).toString(16).padStart(8, '0');
    this.port = Number(await adb(this.serial, ['forward', 'tcp:0', `localabstract:scrcpy_${scid}`]));
    if (!Number.isSafeInteger(this.port) || this.port <= 0) throw new Error('adb forward did not return a port');
    const p = PROFILES[this.quality];
    const args = ['-s', this.serial, 'shell', `CLASSPATH=${DEVICE_JAR}`, 'app_process', '/', 'com.genymobile.scrcpy.Server', SCRCPY_VERSION,
      `scid=${scid}`, 'log_level=warn', 'tunnel_forward=true', 'audio=false', 'control=false', 'cleanup=true',
      'video_codec=h264', `max_size=${p.maxSize}`, `max_fps=${p.maxFps}`, `video_bit_rate=${p.bitRate}`,
      'video_codec_options=i-frame-interval=1', 'send_device_meta=false', 'power_on=false'];
    this.child = spawn(androidAdbPath(), args, { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    let serverLog = '';
    this.child.stdout?.on('data', (chunk) => { serverLog = (serverLog + chunk).slice(-2000); });
    this.child.stderr?.on('data', (chunk) => { serverLog = (serverLog + chunk).slice(-2000); });
    this.child.on('exit', (code) => { if (!this.ended) this.stop(`scrcpy server exited (${code}): ${serverLog.trim().slice(-300)}`); });

    // A forward connection succeeds before the device listens; the dummy byte proves the server is up.
    const deadline = Date.now() + 8000;
    while (!this.ended) {
      const socket = await this.tryConnect();
      if (socket) { this.attach(socket); return; }
      if (Date.now() > deadline) throw new Error(`scrcpy server did not accept the video socket: ${serverLog.trim().slice(-300)}`);
      await sleep(150);
    }
  }

  private tryConnect(): Promise<net.Socket | null> {
    return new Promise((resolve) => {
      const socket = net.connect({ host: '127.0.0.1', port: this.port! });
      let done = false;
      const finish = (value: net.Socket | null) => {
        if (done) return; done = true;
        socket.removeAllListeners('data'); socket.removeAllListeners('close'); socket.removeAllListeners('error');
        if (!value) socket.destroy();
        resolve(value);
      };
      socket.once('data', (chunk: Buffer) => {
        socket.pause();
        if (chunk.length > 1) socket.unshift(chunk.subarray(1)); // anything after the dummy byte is stream data
        finish(socket);
      });
      socket.once('close', () => finish(null));
      socket.once('error', () => finish(null));
      setTimeout(() => finish(null), 1500);
    });
  }

  private attach(socket: net.Socket) {
    this.socket = socket;
    let buffer: Buffer = Buffer.alloc(0);
    let codecRead = false;
    socket.on('data', (chunk: Buffer) => {
      buffer = buffer.length ? Buffer.concat([buffer, chunk]) : chunk;
      for (;;) {
        if (!codecRead) {
          if (buffer.length < 4) return;
          const codec = buffer.readUInt32BE(0);
          if (codec !== 0x68323634) { this.stop(`unexpected video codec 0x${codec.toString(16)}`); return; }
          codecRead = true; buffer = buffer.subarray(4); continue;
        }
        if (buffer.length < 12) return;
        if (buffer[0] & 0x80) {
          // Session packet: (re)sized capture, e.g. after rotation.
          this.meta = { width: buffer.readUInt32BE(4), height: buffer.readUInt32BE(8), codec: 'h264' };
          buffer = buffer.subarray(12);
          this.gop = []; this.gopBytes = 0; // a new capture session restarts the encoder
          for (const listener of this.listeners) { this.waitingForKey.add(listener); listener.onMeta(this.meta); }
          continue;
        }
        const size = buffer.readUInt32BE(8);
        if (buffer.length < 12 + size) return;
        const config = Boolean(buffer[0] & 0x40);
        const key = Boolean(buffer[0] & 0x20);
        const pts = Number(buffer.readBigUInt64BE(0) & 0x1fffffffffffffffn);
        const data = Buffer.from(buffer.subarray(12, 12 + size));
        buffer = buffer.subarray(12 + size);
        this.bytes += size; this.packets++;
        if (config) { this.config = data; continue; }
        // Every key frame carries the config, so any key frame is a self-contained decoder entry point.
        const packet = { data: key && this.config ? Buffer.concat([this.config, data]) : data, key, config: false, pts };
        if (key) { this.gop = [packet]; this.gopBytes = packet.data.length; }
        else if (this.gop.length) {
          this.gop.push(packet); this.gopBytes += packet.data.length;
          if (this.gop.length > 600 || this.gopBytes > 4_000_000) { this.gop = []; this.gopBytes = 0; }
        }
        for (const listener of this.listeners) {
          if (this.waitingForKey.has(listener)) { if (!key) continue; this.waitingForKey.delete(listener); }
          listener.onPacket(packet);
        }
      }
    });
    socket.on('close', () => this.stop('video socket closed'));
    socket.on('error', (error) => this.stop(`video socket error: ${error.message}`));
    socket.resume();
  }

  stop(reason: string) {
    if (this.ended) return;
    this.ended = true;
    if (this.stopTimer) clearTimeout(this.stopTimer);
    this.socket?.destroy();
    if (this.child && this.child.exitCode === null) this.child.kill();
    if (this.port) void adb(this.serial, ['forward', '--remove', `tcp:${this.port}`]).catch(() => undefined);
    for (const listener of this.listeners) listener.onEnd(reason);
    this.listeners.clear();
    logger.info('Android mirror stopped', { serial: this.serial, quality: this.quality, reason, packets: this.packets, bytes: this.bytes,
      seconds: Math.round((Date.now() - this.startedAt) / 1000) });
    this.onClosed();
  }
}

export class ScrcpyMirrorService {
  private sessions = new Map<string, MirrorSession>();
  private starting = new Map<string, Promise<MirrorSession>>();

  /** Subscribe to a live mirror. Returns an unsubscribe function. */
  async subscribe(serial: string, quality: MirrorQuality, listener: MirrorListener): Promise<() => void> {
    if (!isAdbSerial(serial)) throw new Error('Invalid ADB device serial');
    if (!PROFILES[quality]) throw new Error('Unknown mirror quality');
    const key = `${serial}|${quality}`;
    let session = this.sessions.get(key);
    if (!session) {
      let pending = this.starting.get(key);
      if (!pending) {
        const created = new MirrorSession(serial, quality, () => { if (this.sessions.get(key) === created) this.sessions.delete(key); });
        pending = created.start().then(() => { this.sessions.set(key, created); return created; })
          .catch((error) => { created.stop(`start failed: ${error.message}`); throw error; })
          .finally(() => this.starting.delete(key));
        this.starting.set(key, pending);
      }
      session = await pending;
    }
    session.add(listener);
    const owned = session;
    return () => owned.remove(listener);
  }

  status() {
    return [...this.sessions.values()].map((session) => ({ serial: session.serial, quality: session.quality, viewers: session.viewers,
      packets: session.packets, bytes: session.bytes, seconds: Math.round((Date.now() - session.startedAt) / 1000) }));
  }

  stopAll(reason = 'shutdown') { for (const session of [...this.sessions.values()]) session.stop(reason); }
}

export const scrcpyMirror = new ScrcpyMirrorService();
