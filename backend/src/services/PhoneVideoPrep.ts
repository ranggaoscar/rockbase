/**
 * Phone videos straight from a camera or an editor, made safe for the Instagram Reel flow.
 *
 * Output profile: upright 1080x1920 (9:16), H.264 High yuv420p SDR BT.709, constant frame rate
 * (≤ 30 fps), AAC 48 kHz stereo, no metadata (location, device, dates), faststart MP4.
 *
 * - A file that already fits the profile is used unchanged (same path and sha256).
 * - Only the container or audio is redone when the picture is already fine (no quality loss).
 * - Otherwise the picture is re-encoded: rotation applied, HDR tone-mapped to SDR, scaled; a
 *   different aspect ratio is fitted with black bars (never cropped beyond 4%, so the slab stays whole).
 * - Duration is never changed: outside 1–90 s the video is refused.
 *
 * The prepared copy is written next to the source as `reel-<sha of source>.mp4` and reused, so
 * retries and replays never encode twice and keep the same sha256. ffmpeg runs one file at a time,
 * at below-normal priority on half the cores, so a phone being operated on the same PC stays smooth.
 * Inputs are read with the mov demuxer and the file protocol only.
 */
import { execFile, spawn } from 'child_process';
import { createHash, randomBytes } from 'crypto';
import { createReadStream, promises as fs } from 'fs';
import os from 'os';
import path from 'path';
import { promisify } from 'util';

const runFile = promisify(execFile);

export const VIDEO_SOURCE = /\.(mp4|mov|m4v)$/i;
const MAX_SOURCE_BYTES = 2 * 1024 ** 3;
const MAX_OUTPUT_BYTES = 100 * 1024 * 1024;
const MAX_VIDEO_BITRATE = 12_000_000;
const SAFE_TAGS = new Set(['major_brand', 'minor_version', 'compatible_brands', 'encoder']);
const MP4_BRAND = /^(isom|iso[2-9]|mp4[12]|avc1)$/;
const STANDARD_FPS: [number, string][] = [[15, '15'], [24000 / 1001, '24000/1001'], [24, '24'], [25, '25'], [30000 / 1001, '30000/1001'], [30, '30']];

export type VideoAdjustment =
  | 'rotated' | 'hdr-to-sdr' | 'resized' | 'cropped' | 'letterboxed' | 'frame-rate' | 'video-reencoded'
  | 'audio-aac' | 'location-removed' | 'metadata-removed' | 'extra-streams-removed' | 'container-mp4';

export class VideoPrepError extends Error {}

interface ProbeStream {
  index: number; codec_type: string; codec_name?: string; pix_fmt?: string; width?: number; height?: number;
  avg_frame_rate?: string; r_frame_rate?: string; duration?: string; bit_rate?: string;
  color_transfer?: string; color_primaries?: string; channels?: number; sample_rate?: string;
  disposition?: { attached_pic?: number }; side_data_list?: { rotation?: number }[]; tags?: Record<string, string>;
}

export interface VideoFacts {
  videoIndex: number;
  audioIndex: number | null;
  codec: string; pixFmt: string;
  coded: { width: number; height: number };
  display: { width: number; height: number };
  rotation: number;
  fps: number;
  durationSec: number;
  videoBitRate: number;
  hdr: boolean;
  audio: { codec: string; channels: number; sampleRate: number } | null;
  extraStreams: number;
  location: boolean;
  metadata: boolean;
  mp4Brand: boolean;
  bytes: number;
}

export interface VideoPlan {
  mode: 'none' | 'remux' | 'audio' | 'encode';
  adjustments: VideoAdjustment[];
  fit: 'fill' | 'pad';
  fps: string;
}

export interface PreparedVideo {
  file: string;
  sha256: string;
  changed: boolean;
  mode: VideoPlan['mode'];
  adjustments: VideoAdjustment[];
  output: { width: number; height: number; fps: number; durationSec: number; bytes: number };
}

const rate = (value?: string) => {
  const [n, d] = String(value ?? '').split('/').map(Number);
  return n > 0 && (d === undefined || d > 0) ? n / (d || 1) : 0;
};

async function ffprobe(file: string) {
  try {
    const { stdout } = await runFile('ffprobe', ['-v', 'error', '-protocol_whitelist', 'file', '-f', 'mov',
      '-show_streams', '-show_format', '-of', 'json', file], { timeout: 30_000, windowsHide: true, maxBuffer: 8 * 1024 * 1024 });
    return JSON.parse(stdout) as { streams?: ProbeStream[]; format?: { duration?: string; bit_rate?: string; tags?: Record<string, string> } };
  } catch (error: any) {
    if (error?.code === 'ENOENT') throw new VideoPrepError('Preparing videos needs ffmpeg and ffprobe on PATH on this PC');
    throw new VideoPrepError('Unreadable video file (expected an MP4 or MOV from a phone or editor)');
  }
}

export async function probeVideo(file: string): Promise<VideoFacts> {
  const [info, stat, head] = await Promise.all([ffprobe(file), fs.stat(file), readHead(file)]);
  const streams = info.streams ?? [];
  const videos = streams.filter(s => s.codec_type === 'video' && !s.disposition?.attached_pic);
  const audios = streams.filter(s => s.codec_type === 'audio');
  const v = videos[0];
  if (!v?.width || !v.height) throw new VideoPrepError('No video picture in this file');
  const side = v.side_data_list?.find(d => typeof d.rotation === 'number')?.rotation ?? Number(v.tags?.rotate ?? 0);
  const rotation = ((Math.round(Number(side) || 0) % 360) + 360) % 360;
  const quarter = rotation === 90 || rotation === 270;
  const a = audios[0];
  const tags = Object.keys(info.format?.tags ?? {});
  return {
    videoIndex: v.index,
    audioIndex: a ? a.index : null,
    codec: v.codec_name ?? '', pixFmt: v.pix_fmt ?? '',
    coded: { width: v.width, height: v.height },
    display: quarter ? { width: v.height, height: v.width } : { width: v.width, height: v.height },
    rotation,
    fps: rate(v.avg_frame_rate) || rate(v.r_frame_rate),
    durationSec: Number(v.duration) || Number(info.format?.duration) || 0,
    videoBitRate: Number(v.bit_rate) || Number(info.format?.bit_rate) || 0,
    hdr: /smpte2084|arib-std-b67/.test(v.color_transfer ?? '') || /bt2020/.test(v.color_primaries ?? ''),
    audio: a ? { codec: a.codec_name ?? '', channels: a.channels ?? 0, sampleRate: Number(a.sample_rate) || 0 } : null,
    extraStreams: streams.length - 1 - (a ? 1 : 0),
    location: tags.some(k => /location|gps|iso6709/i.test(k)),
    metadata: tags.some(k => !SAFE_TAGS.has(k.toLowerCase())),
    mp4Brand: head.subarray(4, 8).toString('latin1') === 'ftyp' && MP4_BRAND.test(head.subarray(8, 12).toString('latin1')),
    bytes: stat.size,
  };
}

async function readHead(file: string) {
  const handle = await fs.open(file, 'r');
  try { const buffer = Buffer.alloc(12); await handle.read(buffer, 0, 12, 0); return buffer; } finally { await handle.close(); }
}

/** What has to change for the Reel profile. Throws for videos that cannot be posted as a Reel. */
export function planVideo(f: VideoFacts): VideoPlan {
  if (!(f.durationSec >= 1 && f.durationSec <= 90)) {
    throw new VideoPrepError(`A Reel must be 1-90 seconds; this video is ${f.durationSec.toFixed(1)} s. Cut it first.`);
  }
  const video: VideoAdjustment[] = [];
  if (f.rotation) video.push('rotated');
  if (f.hdr) video.push('hdr-to-sdr');
  const off = Math.abs(f.display.width / f.display.height / (9 / 16) - 1);
  const widthOk = f.display.width >= 720 && f.display.width <= 1080;
  if (off > 0.04) video.push('letterboxed');
  else {
    if (off > 0.005) video.push('cropped');
    if (!widthOk) video.push('resized');
  }
  const fpsOk = f.fps >= 15 && f.fps <= 30.5;
  if (!fpsOk) video.push('frame-rate');
  if (f.codec !== 'h264' || f.pixFmt !== 'yuv420p' || f.videoBitRate > MAX_VIDEO_BITRATE || f.bytes > MAX_OUTPUT_BYTES) video.push('video-reencoded');
  const audio: VideoAdjustment[] = f.audio && (f.audio.codec !== 'aac' || f.audio.channels > 2 || ![44100, 48000].includes(f.audio.sampleRate)) ? ['audio-aac'] : [];
  const container: VideoAdjustment[] = [];
  if (f.location) container.push('location-removed');
  else if (f.metadata) container.push('metadata-removed');
  if (f.extraStreams > 0) container.push('extra-streams-removed');
  if (!f.mp4Brand) container.push('container-mp4');
  const nearest = STANDARD_FPS.reduce((best, item) => (Math.abs(item[0] - f.fps) < Math.abs(best[0] - f.fps) ? item : best));
  return {
    mode: video.length ? 'encode' : audio.length ? 'audio' : container.length ? 'remux' : 'none',
    adjustments: [...video, ...audio, ...container],
    fit: off > 0.04 ? 'pad' : 'fill',
    fps: fpsOk && Math.abs(nearest[0] - f.fps) <= 0.5 ? nearest[1] : '30',
  };
}

let filters: Promise<string> | null = null;
async function hasHdrFilters() {
  filters ??= runFile('ffmpeg', ['-hide_banner', '-filters'], { timeout: 20_000, windowsHide: true, maxBuffer: 4 * 1024 * 1024 })
    .then(r => String(r.stdout)).catch(() => '');
  const list = await filters;
  return /\szscale\s/.test(list) && /\stonemap\s/.test(list);
}

export function ffmpegArgs(source: string, target: string, f: VideoFacts, plan: VideoPlan, threads: number): string[] {
  const encode = plan.mode === 'encode';
  const audioEncode = plan.adjustments.includes('audio-aac');
  const scale = 'scale=1080:1920:flags=lanczos:out_color_matrix=bt709:out_range=tv:force_divisible_by=2:force_original_aspect_ratio=';
  const vf = [
    f.hdr ? 'zscale=t=linear:npl=100,format=gbrpf32le,zscale=p=bt709,tonemap=tonemap=hable:desat=0,zscale=t=bt709:m=bt709:r=tv,format=yuv420p' : null,
    `fps=${plan.fps}`,
    plan.fit === 'fill' ? `${scale}increase,crop=1080:1920` : `${scale}decrease,pad=1080:1920:(ow-iw)/2:(oh-ih)/2:color=black`,
    'setsar=1', 'format=yuv420p', 'setparams=color_primaries=bt709:color_trc=bt709:colorspace=bt709:range=tv',
  ].filter(Boolean).join(',');
  const gop = String(Math.round(2 * rate(plan.fps)));
  return ['-hide_banner', '-nostdin', '-v', 'error', '-y', '-protocol_whitelist', 'file', '-f', 'mov', '-i', source,
    '-map', `0:${f.videoIndex}`, ...(f.audioIndex !== null ? ['-map', `0:${f.audioIndex}`] : []),
    '-map_metadata', '-1', '-map_chapters', '-1', '-dn', '-sn',
    ...(encode
      ? ['-vf', vf, '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '19', '-maxrate', '8M', '-bufsize', '16M',
        '-profile:v', 'high', '-level:v', '4.1', '-g', gop, '-threads', String(threads),
        '-color_primaries', 'bt709', '-color_trc', 'bt709', '-colorspace', 'bt709', '-color_range', 'tv']
      : ['-c:v', 'copy']),
    ...(f.audioIndex === null ? [] : audioEncode ? ['-c:a', 'aac', '-b:a', '128k', '-ar', '48000', '-ac', '2'] : ['-c:a', 'copy']),
    '-movflags', '+faststart', '-fflags', '+bitexact', '-f', 'mp4', target];
}

let active = 0;
const waiting: (() => void)[] = [];
async function withSlot<T>(fn: () => Promise<T>): Promise<T> {
  const limit = Math.max(1, Number(process.env.PHONE_VIDEO_PREP_CONCURRENCY) || 1);
  while (active >= limit) await new Promise<void>(resolve => waiting.push(resolve));
  active++;
  try { return await fn(); } finally { active--; waiting.shift()?.(); }
}

function runFfmpeg(args: string[], timeoutMs: number): Promise<void> {
  return new Promise((resolve, reject) => {
    const child = spawn('ffmpeg', args, { windowsHide: true, stdio: ['ignore', 'ignore', 'pipe'] });
    try { if (child.pid) os.setPriority(child.pid, os.constants.priority.PRIORITY_BELOW_NORMAL); } catch { /* best effort */ }
    let stderr = '';
    child.stderr.on('data', (chunk) => { stderr = (stderr + chunk).slice(-2000); });
    const timer = setTimeout(() => { child.kill(); reject(new VideoPrepError('Video preparation took too long and was stopped')); }, timeoutMs);
    child.on('error', (error: any) => {
      clearTimeout(timer);
      reject(new VideoPrepError(error?.code === 'ENOENT' ? 'Preparing videos needs ffmpeg and ffprobe on PATH on this PC' : String(error?.message ?? error)));
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      if (code === 0) resolve();
      else reject(new VideoPrepError(`Video preparation failed: ${stderr.trim().split(/\r?\n/).pop() || `ffmpeg exit ${code}`}`));
    });
  });
}

async function sha256File(file: string) {
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(file)) hash.update(chunk as Buffer);
  return hash.digest('hex');
}

const describe = (f: VideoFacts, bytes = f.bytes) => ({ width: f.display.width, height: f.display.height,
  fps: Math.round(f.fps * 100) / 100, durationSec: Math.round(f.durationSec * 100) / 100, bytes });

/** The prepared file must fit the profile exactly, keep the duration and keep (or lack) audio like the source. */
async function verifiedOutput(file: string, source: VideoFacts): Promise<VideoFacts | null> {
  const out = await probeVideo(file).catch(() => null);
  if (!out) return null;
  let plan: VideoPlan;
  try { plan = planVideo(out); } catch { return null; }
  const tolerance = Math.max(0.5, source.durationSec * 0.03);
  if (plan.mode !== 'none' || out.bytes > MAX_OUTPUT_BYTES || (out.audioIndex === null) !== (source.audioIndex === null)
      || Math.abs(out.durationSec - source.durationSec) > tolerance) return null;
  return out;
}

const inflight = new Map<string, Promise<PreparedVideo>>();

/** Prepare one video in place (same directory). Concurrent calls for the same content share one run. */
export async function prepareReelVideo(source: string): Promise<PreparedVideo> {
  const stat = await fs.stat(source).catch(() => null);
  if (!stat?.isFile() || stat.size < 100) throw new VideoPrepError('media file not found in uploads');
  if (stat.size > MAX_SOURCE_BYTES) throw new VideoPrepError('Video is larger than 2 GB; export a smaller file');
  const sha256 = await sha256File(source);
  const key = `${path.dirname(source)}|${sha256}`;
  let job = inflight.get(key);
  if (!job) {
    job = prepare(source, sha256).finally(() => inflight.delete(key));
    inflight.set(key, job);
  }
  return job;
}

async function prepare(source: string, sourceSha: string): Promise<PreparedVideo> {
  const facts = await probeVideo(source);
  const plan = planVideo(facts);
  if (plan.mode === 'none') {
    return { file: source, sha256: sourceSha, changed: false, mode: 'none', adjustments: [], output: describe(facts) };
  }
  if (facts.hdr && plan.mode === 'encode' && !await hasHdrFilters()) {
    throw new VideoPrepError('HDR video needs an ffmpeg build with zscale and tonemap (gyan.dev essentials/full), or record in SDR');
  }
  const target = path.join(path.dirname(source), `reel-${sourceSha.slice(0, 24)}.mp4`);
  const done = async (file: string, out: VideoFacts): Promise<PreparedVideo> => ({
    file, sha256: await sha256File(file), changed: true, mode: plan.mode, adjustments: plan.adjustments, output: describe(out) });
  const cached = await verifiedOutput(target, facts);
  if (cached) return done(target, cached);
  await fs.rm(target, { force: true });
  const temp = path.join(path.dirname(source), `.reel-${sourceSha.slice(0, 24)}-${randomBytes(4).toString('hex')}.part`);
  try {
    const threads = Math.max(2, Math.floor(os.cpus().length / 2));
    await withSlot(() => runFfmpeg(ffmpegArgs(source, temp, facts, plan, threads), Math.max(180_000, facts.durationSec * 8_000)));
    const out = await verifiedOutput(temp, facts);
    if (!out) throw new VideoPrepError('Prepared video did not pass the Reel check; nothing was queued');
    try { await fs.rename(temp, target); } catch (error) {
      const other = await verifiedOutput(target, facts); // a concurrent process finished first
      if (!other) throw error;
    }
    return done(target, (await verifiedOutput(target, facts)) ?? out);
  } finally {
    await fs.rm(temp, { force: true }).catch(() => undefined);
  }
}