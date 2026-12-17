/**
 * Real-device rehearsal of one phone post, WITHOUT publishing.
 *
 * Runs the production adapter on a plugged-in phone: foreground → identity → read-only feed scroll →
 * post counter → Create → staged photo → caption → final Share screen → verify → discard the draft →
 * post counter again (must be unchanged). pressShare is never called. Prints one JSON line per step.
 *
 * Usage: ts-node --transpile-only src/scripts/android-phone-post-probe.ts <serial> <image.png|jpg>
 *          [--user 0|999] [--warmup-ms 30000] [--caption "text"] [--expect username] [--switch username]
 *
 * --app tiktok rehearses the TikTok photo post (same steps, TikTok adapter).
 *
 * --switch makes that account active through the production account switcher first and switches
 * back to the original account at the end, so the phone is left as it was found.
 */
import { randomUUID } from 'crypto';
import { androidMedia } from '../services/AndroidMediaService';
import { AdbInstagramUiAdapter } from '../services/instagram/AdbInstagramUiAdapter';
import { TikTokPostAdapter } from '../services/tiktok/TikTokPostAdapter';

const arg = (name: string, fallback: string) => {
  const i = process.argv.indexOf(name);
  return i > 0 && process.argv[i + 1] ? process.argv[i + 1] : fallback;
};

async function main() {
  const [serial, image] = process.argv.slice(2);
  if (!serial || !image) throw new Error('usage: <serial> <image> [--user 0] [--warmup-ms 30000] [--caption text] [--expect username]');
  const userId = Number(arg('--user', '0'));
  const warmupMs = Number(arg('--warmup-ms', '30000'));
  const caption = arg('--caption', 'Rehearsal only - this draft is discarded.\nRockBase phone test');
  const expect = arg('--expect', '');
  const switchTo = arg('--switch', '').replace(/^@/, '').toLowerCase();
  let original: string | null = null;
  const jobId = randomUUID(); // staging requires a job-shaped id; the image must sit in backend/uploads
  const tiktok = arg('--app', 'instagram').toLowerCase() === 'tiktok';
  const adapter = tiktok ? TikTokPostAdapter.forDevice(serial, userId) : new AdbInstagramUiAdapter(serial, undefined, userId);
  const started = Date.now();
  const step = async <T>(name: string, fn: () => Promise<T>): Promise<T> => {
    const t = Date.now();
    try {
      const value = await fn();
      console.log(JSON.stringify({ step: name, ok: true, ms: Date.now() - t, value }));
      return value;
    } catch (error: any) {
      console.log(JSON.stringify({ step: name, ok: false, ms: Date.now() - t, error: error?.message || String(error) }));
      throw error;
    }
  };
  let staged: { remote: string } | null = null;
  let before: number | null = null;
  try {
    await step('begin-session', async () => { await adapter.beginSession(); return { galleryGranted: adapter.galleryGranted }; });
    staged = await step('stage', () => androidMedia.stage(serial, jobId, image));
    await step('foreground', () => adapter.ensureInstagramForeground());
    await step('security', () => adapter.detectSecurityState());
    let who = await step('identity', () => adapter.readActiveUsername());
    if (switchTo && who !== switchTo) {
      original = who;
      const ok = await step('switch-account', () => adapter.switchAccount(switchTo));
      if (!ok) throw new Error(`@${switchTo} is not in this slot's account switcher`);
      who = await step('identity-after-switch', () => adapter.readActiveUsername());
      if (who !== switchTo) throw new Error(`switch landed on @${who}, expected @${switchTo}`);
    }
    if (expect && who !== expect) throw new Error(`active account is @${who}, expected @${expect}`);
    await step('feed-scroll', () => adapter.browseFeed({ durationMs: warmupMs }));
    await step('security-after-scroll', () => adapter.detectSecurityState());
    before = await step('post-count-before', () => adapter.readPostCount());
    await step('open-create', () => adapter.openCreatePost());
    await step('select-photo', () => adapter.selectStagedImage(staged!.remote));
    await step('caption', () => adapter.enterCaption(caption));
    await step('share-screen', () => adapter.reachPublishBoundary());
    await step('verify-prepared', () => adapter.verifyPreparedState({ caption }));
    await step('evidence', () => adapter.captureEvidence(`probe-prepared-${jobId}`));
  } finally {
    await step('discard-draft', () => adapter.discardDraft()).catch(() => undefined);
    const after = await step('post-count-after', () => adapter.readPostCount()).catch(() => null);
    if (before !== null && after !== null && after !== before) console.log(JSON.stringify({ step: 'ALERT', error: `post count changed ${before} → ${after}` }));
    if (staged) await step('cleanup', () => androidMedia.cleanup(serial, jobId, staged!.remote)).catch(() => undefined);
    if (original) await step('switch-back', () => adapter.switchAccount(original!)).catch(() => undefined);
    await step('end-session', () => adapter.endSession()).catch(() => undefined);
    console.log(JSON.stringify({ step: 'total', ms: Date.now() - started }));
  }
}

main().catch(() => { process.exitCode = 1; });
