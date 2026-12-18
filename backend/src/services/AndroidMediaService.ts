import { createHash } from 'crypto';
import { promises as fs } from 'fs';
import * as path from 'path';
import { execFile } from 'child_process';
import { promisify } from 'util';
import { isAdbSerial } from './androidSerial';

const runFile = promisify(execFile);
const mediaRoot = path.resolve(process.cwd(), 'uploads');
const androidDirectory = '/sdcard/Pictures/RockBase';
const sdkAdb = () => {
  const root = process.env.ANDROID_SDK_ROOT || process.env.ANDROID_HOME || (process.env.LOCALAPPDATA && path.join(process.env.LOCALAPPDATA, 'Android', 'Sdk'));
  return root ? path.join(root, 'platform-tools', process.platform === 'win32' ? 'adb.exe' : 'adb') : 'adb';
};

export function phoneMediaKind(file: string | null) {
  return file && /\.mp4$/i.test(file) ? 'REEL' : 'PHOTO';
}

/** Keep the initial phone Reel profile small and deterministic. No URL input or transcoding. */
async function validateReel(source: string) {
  let streams: { codec_type: string; codec_name: string; pix_fmt: string; width: number; height: number; duration: string }[] = [];
  // One retry: a probe of a good file failed once mid-batch (18 Dec, 140 ms when re-run) and ended the job FAILED.
  for (let attempt = 0; ; attempt++) {
    try {
      const { stdout } = await runFile('ffprobe', ['-v', 'error', '-protocol_whitelist', 'file', '-f', 'mov',
        '-show_entries', 'stream=codec_type,codec_name,pix_fmt,width,height,duration', '-of', 'json', source],
        { timeout: 20000, windowsHide: true, maxBuffer: 65536 });
      streams = JSON.parse(stdout).streams;
      break;
    } catch (error: any) {
      if (error.code === 'ENOENT') throw new Error('MP4 requires ffprobe on PATH on this PC');
      if (attempt >= 1) throw new Error('Unreadable Reel MP4');
      console.warn(`[AndroidMedia] ffprobe failed once (${String(error?.message || error).slice(0, 160)}); retrying`);
      await new Promise((r) => setTimeout(r, 1500));
    }
  }
  const video = streams.filter(s => s.codec_type === 'video');
  const v = video[0];
  if (video.length !== 1 || v.codec_name !== 'h264' || v.pix_fmt !== 'yuv420p' || !(v.width > 0 && v.height > v.width)
      || !(Number(v.duration) >= 1 && Number(v.duration) <= 90) || streams.length > 2
      || streams.some(s => s !== v && (s.codec_type !== 'audio' || s.codec_name !== 'aac'))) {
    throw new Error('Reel requires vertical H.264 yuv420p MP4, 1-90 seconds, optional AAC audio');
  }
}

export async function inspectPhoneMedia(mediaPath: string) {
  const source = await fs.realpath(mediaPath).catch(() => { throw new Error('media file not found in uploads'); });
  const root = await fs.realpath(mediaRoot);
  if (path.dirname(source) !== root || phoneMediaKind(source) !== phoneMediaKind(mediaPath)) throw new Error('Media must be a direct file in RockBase uploads');
  const stat = await fs.stat(source);
  const reel = phoneMediaKind(source) === 'REEL';
  const limit = reel ? 100 : 20;
  if (!stat.isFile() || stat.size < 100 || stat.size > limit * 1024 * 1024) throw new Error(`Media must be a 100-byte to ${limit}-MB file`);
  const file = await fs.readFile(source);
  const jpeg = file.subarray(0, 3).equals(Buffer.from([0xff, 0xd8, 0xff]));
  const png = file.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]));
  if (reel) {
    if (file.toString('latin1', 4, 8) !== 'ftyp' || !/^(isom|iso[2-9]|mp4[12]|avc1)$/.test(file.toString('latin1', 8, 12))) throw new Error('Expected an MP4 video');
    await validateReel(source);
  } else if (!jpeg && !png) throw new Error('Only JPEG, PNG or MP4 media is supported');
  return { source, bytes: file.length, sha256: createHash('sha256').update(file).digest('hex'), ext: reel ? 'mp4' : jpeg ? 'jpg' : 'png' };
}

export class AndroidMediaService {
  private async run(args: string[], timeout = 30_000): Promise<string> {
    const { stdout } = await runFile(sdkAdb(), args, { timeout, windowsHide: true, maxBuffer: 1024 * 1024 });
    return String(stdout).trim();
  }

  private validate(serial: string, jobId: string) {
    if (!isAdbSerial(serial) || !/^[a-f0-9]{8}-[a-f0-9-]{27,}$/.test(jobId)) throw new Error('Invalid emulator serial or Android job ID');
  }

  async stage(serial: string, jobId: string, mediaPath: string, approvedSha?: string) {
    this.validate(serial, jobId);
    const { source, bytes, sha256: expected, ext } = await inspectPhoneMedia(mediaPath);
    if (approvedSha && approvedSha !== expected) throw new Error('Media changed since approval');
    const remote = `${androidDirectory}/${jobId}.${ext}`;
    try {
      await this.run(['-s', serial, 'shell', 'mkdir', '-p', androidDirectory]);
      await this.run(['-s', serial, 'push', source, remote], 90_000);
      const actual = (await this.run(['-s', serial, 'shell', 'sha256sum', remote])).split(/\s+/)[0];
      if (actual !== expected) throw new Error('Media transfer checksum mismatch');
      // adb push keeps the PC file's mtime, but Instagram's picker shows the time the photo reached the
      // gallery. The adapter finds the staged tile by matching the two, so stamp the device copy "now"
      // right before the scan (observed: a 09:55 upload staged at 10:06 was otherwise never found).
      await this.run(['-s', serial, 'shell', 'touch', remote]);
      await this.run(['-s', serial, 'shell', 'am', 'broadcast', '-a', 'android.intent.action.MEDIA_SCANNER_SCAN_FILE', '-d', `file://${remote}`]);
      return { remote, bytes, sha256: actual };
    } catch (error) {
      await this.cleanup(serial, jobId, remote).catch(() => undefined);
      throw error;
    }
  }

  async cleanup(serial: string, jobId: string, remote: string) {
    this.validate(serial, jobId);
    if (remote !== `${androidDirectory}/${jobId}.jpg` && remote !== `${androidDirectory}/${jobId}.png` && remote !== `${androidDirectory}/${jobId}.mp4`) throw new Error('Refusing to remove file outside this job staging path');
    await this.run(['-s', serial, 'shell', 'rm', '-f', remote]);
    // Re-scan the now-missing path so the gallery drops its tile instead of showing a blank one.
    await this.run(['-s', serial, 'shell', 'am', 'broadcast', '-a', 'android.intent.action.MEDIA_SCANNER_SCAN_FILE', '-d', `file://${remote}`]).catch(() => undefined);
  }
}

export const androidMedia = new AndroidMediaService();
