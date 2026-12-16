/**
 * Phone video preparation (PhoneVideoPrep) with real ffmpeg on small synthetic clips that carry
 * what phones and editors produce: rotation flags, GPS tags, landscape and 4:5 frames, 60 fps,
 * 10-bit HLG HEVC, MOV with PCM audio. No database, no phone.
 */
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const ff = (...args: string[]) => execFileSync('ffmpeg', ['-v', 'error', '-y', ...args], { windowsHide: true });
const probe = (file: string) => JSON.parse(execFileSync('ffprobe', ['-v', 'error', '-show_streams', '-show_format', '-of', 'json', file],
  { windowsHide: true }).toString()) as { streams: any[]; format: any };
/** Mean brightness (0-255) of rows y1..y2 of the frame at 1 s. */
function rows(file: string, y1: number, y2: number) {
  const gray = execFileSync('ffmpeg', ['-v', 'error', '-ss', '1', '-i', file, '-frames:v', '1', '-f', 'rawvideo', '-pix_fmt', 'gray', '-'], { windowsHide: true, maxBuffer: 64 << 20 });
  const w = 1080;
  let sum = 0;
  for (let y = y1; y < y2; y++) for (let x = 0; x < w; x++) sum += gray[y * w + x];
  return sum / ((y2 - y1) * w);
}
const hasEncoder = (name: string) => execFileSync('ffmpeg', ['-hide_banner', '-encoders'], { windowsHide: true }).toString().includes(` ${name} `);

async function main() {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'rb-video-prep-'));
  const uploads = path.join(root, 'uploads');
  await fs.mkdir(uploads);
  process.chdir(root); // AndroidMediaService resolves uploads from the working directory
  const { prepareReelVideo, VideoPrepError } = await import('../services/PhoneVideoPrep');
  const { inspectPhoneMedia } = await import('../services/AndroidMediaService');
  const at = (name: string) => path.join(uploads, name);
  const tone = ['-f', 'lavfi', '-i', 'sine=f=440:d=3'];
  try {
    // ── 1. Phone clip stored sideways (display rotation) with GPS and device tags ──
    // Upright portrait picture with a white top band, stored rotated 90° clockwise + display flag.
    ff('-f', 'lavfi', '-i', 'color=black:s=360x640:r=30:d=3', ...tone, '-vf', 'drawbox=x=0:y=0:w=360:h=128:color=white:t=fill,transpose=1',
      '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-shortest', at('stored.mp4'));
    ff('-display_rotation', '90', '-i', at('stored.mp4'), '-c', 'copy', '-metadata', 'location=+01.2345+101.2345/',
      '-metadata', 'com.xiaomi.pro_video=1', at('phone.mp4'));
    assert.equal(probe(at('phone.mp4')).streams[0].width, 640, 'stored landscape');
    const phone = await prepareReelVideo(at('phone.mp4'));
    assert.equal(phone.changed, true);
    assert.equal(phone.mode, 'encode');
    assert.deepEqual(phone.adjustments, ['rotated', 'resized', 'location-removed']);
    assert.equal(path.basename(phone.file).startsWith('reel-'), true);
    const out = probe(phone.file);
    const [v, a] = out.streams;
    assert.deepEqual([v.codec_name, v.pix_fmt, v.width, v.height, v.avg_frame_rate, v.color_transfer], ['h264', 'yuv420p', 1080, 1920, '30/1', 'bt709']);
    assert.equal((v.side_data_list ?? []).some((d: any) => d.rotation), false, 'no rotation flag left');
    assert.deepEqual([a.codec_name, Number(a.sample_rate), a.channels], ['aac', 44100, 1], 'AAC 44.1 kHz audio copied as is');
    assert.ok(!Object.keys(out.format.tags ?? {}).some(k => /location|xiaomi/i.test(k)), JSON.stringify(out.format.tags));
    assert.ok(Math.abs(Number(out.format.duration) - 3) < 0.2);
    assert.ok(rows(phone.file, 0, 300) > 200 && rows(phone.file, 600, 1920) < 40, 'white band on top: upright, not sideways or upside down');
    const strict = await inspectPhoneMedia(phone.file);
    assert.equal(strict.sha256, phone.sha256, 'passes the strict posting validator');
    console.log('PASS sideways phone clip with GPS: upright 1080x1920, location and device tags removed, strict validator accepts it');

    // ── 2. Cache, self-input and concurrency ──
    const mtime = (await fs.stat(phone.file)).mtimeMs;
    const [again, self, twice] = await Promise.all([prepareReelVideo(at('phone.mp4')), prepareReelVideo(phone.file), prepareReelVideo(at('phone.mp4'))]);
    assert.deepEqual([again.file, again.sha256, twice.sha256], [phone.file, phone.sha256, phone.sha256]);
    assert.deepEqual([self.file, self.changed, self.sha256], [phone.file, false, phone.sha256], 'a prepared file is never prepared again');
    assert.equal((await fs.stat(phone.file)).mtimeMs, mtime, 'not encoded again');
    await fs.truncate(phone.file, 2000);
    const repaired = await prepareReelVideo(at('phone.mp4'));
    assert.equal(probe(repaired.file).streams[0].height, 1920, 'damaged cached copy is rebuilt');
    assert.ok(!(await fs.readdir(uploads)).some(f => f.endsWith('.part')), 'no temp files left');
    console.log('PASS cache: replays reuse the same file and sha256, prepared files pass through, damaged copy rebuilt, no temp files');

    // ── 3. Landscape slab video → black bars, never cropped ──
    ff('-f', 'lavfi', '-i', 'color=gray:s=1280x720:r=30:d=2', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', at('landscape.mp4'));
    const wide = await prepareReelVideo(at('landscape.mp4'));
    assert.deepEqual(wide.adjustments, ['letterboxed']);
    assert.ok(rows(wide.file, 0, 500) < 20 && rows(wide.file, 800, 1100) > 100 && rows(wide.file, 1420, 1920) < 20, 'whole frame kept between bars');
    assert.equal(probe(wide.file).streams.length, 1, 'no audio invented');
    console.log('PASS landscape: fitted with black bars, nothing cropped, no audio added');

    // ── 4. 60 fps, 1440x2560 and near-9:16 ──
    ff('-f', 'lavfi', '-i', 'testsrc2=s=1440x2560:r=60:d=2', '-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p', at('fast.mp4'));
    const fast = await prepareReelVideo(at('fast.mp4'));
    assert.deepEqual(fast.adjustments.filter(x => x !== 'video-reencoded'), ['resized', 'frame-rate'], 'video-reencoded only reflects the sample bitrate');
    assert.equal(probe(fast.file).streams[0].avg_frame_rate, '30/1');
    ff('-f', 'lavfi', '-i', 'testsrc2=s=1080x1940:r=30:d=2', '-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p', at('tall.mp4'));
    const tall = await prepareReelVideo(at('tall.mp4'));
    assert.deepEqual(tall.adjustments.filter(x => x !== 'video-reencoded'), ['cropped']);
    assert.ok(rows(tall.file, 0, 20) > 20, 'filled, no bars for a 1% difference');
    console.log('PASS 60 fps → 30, 1440x2560 → 1080x1920, 1% off 9:16 filled without bars');

    // ── 5. 10-bit HLG HEVC (iPhone / Samsung HDR) → SDR BT.709 ──
    if (hasEncoder('libx265')) {
      // Tagged like a phone HDR recording (setparams: ffmpeg 8 takes colour tags from the frames).
      ff('-f', 'lavfi', '-i', 'testsrc2=s=720x1280:r=30:d=2', '-vf', 'format=yuv420p10le,setparams=color_primaries=bt2020:color_trc=arib-std-b67:colorspace=bt2020nc',
        '-c:v', 'libx265', '-x265-params', 'log-level=error', '-tag:v', 'hvc1', at('hdr.mp4'));
      assert.equal(probe(at('hdr.mp4')).streams[0].color_transfer, 'arib-std-b67');
      const hdr = await prepareReelVideo(at('hdr.mp4'));
      assert.deepEqual(hdr.adjustments, ['hdr-to-sdr', 'video-reencoded']);
      const hv = probe(hdr.file).streams[0];
      assert.deepEqual([hv.codec_name, hv.pix_fmt, hv.color_primaries, hv.color_transfer], ['h264', 'yuv420p', 'bt709', 'bt709']);
      const level = rows(hdr.file, 0, 1920);
      assert.ok(level > 40 && level < 200, `tone-mapped picture is neither black nor blown out (${level.toFixed(0)})`);
      console.log('PASS 10-bit HLG HEVC → 8-bit SDR BT.709 H.264');
    } else console.log('SKIP HDR: this ffmpeg has no libx265 to build the sample');

    // ── 6. Already fine: unchanged; fine picture with only a GPS tag or MOV/PCM: no re-encode ──
    ff('-f', 'lavfi', '-i', 'testsrc2=s=720x1280:r=30:d=2', '-f', 'lavfi', '-i', 'sine=d=2', '-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p',
      '-c:a', 'aac', '-ar', '48000', '-shortest', '-map_metadata', '-1', '-fflags', '+bitexact', at('ready.mp4'));
    const ready = await prepareReelVideo(at('ready.mp4'));
    assert.deepEqual([ready.file, ready.changed, ready.mode, ready.adjustments], [at('ready.mp4'), false, 'none', []]);
    ff('-i', at('ready.mp4'), '-c', 'copy', '-metadata', 'com.apple.quicktime.location.ISO6709=+01.2345+101.2345/',
      '-movflags', 'use_metadata_tags', '-f', 'mov', at('iphone.mov'));
    assert.ok(Object.keys(probe(at('iphone.mov')).format.tags).includes('com.apple.quicktime.location.ISO6709'), 'sample carries an iPhone location key');
    const iphone = await prepareReelVideo(at('iphone.mov'));
    assert.deepEqual([iphone.mode, iphone.adjustments], ['remux', ['location-removed', 'container-mp4']]);
    assert.equal(probe(iphone.file).streams[0].nb_frames, probe(at('ready.mp4')).streams[0].nb_frames, 'picture copied, not re-encoded');
    assert.ok(!Object.keys(probe(iphone.file).format.tags ?? {}).some(k => /location/i.test(k)), 'location removed from the copy');
    ff('-i', at('ready.mp4'), '-c:v', 'copy', '-c:a', 'pcm_s16le', '-f', 'mov', at('pcm.mov'));
    const pcm = await prepareReelVideo(at('pcm.mov'));
    assert.deepEqual([pcm.mode, pcm.adjustments], ['audio', ['audio-aac', 'container-mp4']]);
    assert.equal(probe(pcm.file).streams[1].codec_name, 'aac');
    console.log('PASS ready file unchanged (same path and sha256); MOV with GPS remuxed; PCM audio → AAC without touching the picture');

    // ── 7. Refusals: too long, no picture, not a video ──
    ff('-f', 'lavfi', '-i', 'color=gray:s=180x320:r=1:d=91', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', at('long.mp4'));
    await assert.rejects(prepareReelVideo(at('long.mp4')), (e: Error) => e instanceof VideoPrepError && /1-90 seconds; this video is 91/.test(e.message));
    ff('-f', 'lavfi', '-i', 'sine=d=2', '-c:a', 'aac', '-f', 'mp4', at('voice.mp4'));
    await assert.rejects(prepareReelVideo(at('voice.mp4')), /No video picture/);
    await fs.writeFile(at('photo.mp4'), Buffer.concat([Buffer.from([255, 216, 255]), Buffer.alloc(500)]));
    await assert.rejects(prepareReelVideo(at('photo.mp4')), /Unreadable video file/);
    await assert.rejects(prepareReelVideo(at('missing.mp4')), /not found/);
    assert.equal((await fs.readdir(uploads)).filter(f => f.startsWith('reel-')).length, 7, 'only the 7 changed videos produced copies');
    console.log('PASS refused: 91 s, audio-only, renamed photo, missing file; nothing trimmed or invented');
  } finally {
    process.chdir(os.tmpdir());
    await fs.rm(root, { recursive: true, force: true });
  }
}

main().then(() => process.exit(0)).catch((error) => { console.error(error); process.exit(1); });