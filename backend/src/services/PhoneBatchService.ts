/**
 * Queue building for physical phones. One code path for both the agent routes and the daily planner:
 * admission checks, Reel policy, per-phone slot order, planned start times and BullMQ enqueue.
 *
 * Nothing here presses Share; publishing still needs ANDROID_PUBLISH_APPROVED at run time.
 */
import { Prisma, PrismaClient } from '@prisma/client';
import { createHash } from 'crypto';
import { promises as fsp } from 'fs';
import * as path from 'path';
import { inspectPhoneMedia, phoneMediaKind } from './AndroidMediaService';
import { prepareReelVideo, PreparedVideo, VIDEO_SOURCE } from './PhoneVideoPrep';
import { isReelPublish, reelDecision, ReelPublish, reelPublishMode, savedReelPublish } from './instagram/ReelPublish';
import { reconcileView } from './instagram/PublishReconcile';
import { orderPhoneQueue, parseBatchOrder, parsePace, planPhoneQueue, PhonePace, defaultPace } from './PhonePostPacing';
import { textInputProblem } from './instagram/AdbInstagramUiAdapter';

export type MediaPrepared = { from: string; media: string; adjustments: PreparedVideo['adjustments'] };

export type PhoneReady = {
  reelPublish?: ReelPublish;
  skip?: 'SECURITY_LOGIN_REQUIRED' | 'ACCOUNT_MISSING';
  account: Prisma.SocialAccountGetPayload<{ include: { homeDevice: true } }> & { homeDeviceId: string };
  file: string; sha256: string; prepared?: MediaPrepared;
};

export const uploadRoot = () => path.resolve(process.cwd(), 'uploads');
export const publishApproved = () => process.env.ANDROID_PUBLISH_APPROVED === 'true';

/**
 * Resolve a `/uploads/<file>` reference to a checksummed device file. Videos are first made Reel-ready
 * (re-encode, original audio, metadata stripped); the prepared copy is what gets queued and checksummed.
 */
export async function resolveUpload(reference: unknown): Promise<{ file: string; sha256: string; prepared?: MediaPrepared; video?: PreparedVideo }> {
  const root = uploadRoot();
  if (typeof reference !== 'string' || !/^\/uploads\/[A-Za-z0-9._-]+\.(png|jpe?g|mp4|mov|m4v)$/i.test(reference)) {
    throw new Error('media must be an "/uploads/<file>.png|jpg|mp4|mov" reference (upload it first)');
  }
  const file = path.resolve(root, reference.slice('/uploads/'.length));
  if (path.dirname(file) !== root) throw new Error('media must be inside uploads');
  if (!VIDEO_SOURCE.test(file)) {
    const { sha256 } = await inspectPhoneMedia(file);
    return { file, sha256 };
  }
  const real = await fsp.realpath(file).catch(() => { throw new Error('media file not found in uploads'); });
  if (path.dirname(real) !== await fsp.realpath(root)) throw new Error('Media must be a direct file in RockBase uploads');
  const video = await prepareReelVideo(real);
  const { sha256 } = await inspectPhoneMedia(video.file);
  if (sha256 !== video.sha256) throw new Error('Prepared video changed while it was checked; try again');
  return { file: video.file, sha256, video,
    prepared: video.changed ? { from: reference, media: `/uploads/${path.basename(video.file)}`, adjustments: video.adjustments } : undefined };
}

/** The phone types captions with `input text`: printable ASCII, newlines allowed, ≤ 2200 chars. */
export function captionProblem(caption: unknown): string | null {
  if (typeof caption !== 'string' || !caption.trim()) return 'caption is required';
  if (caption.length > 2200) return 'caption is longer than 2200 characters';
  for (const line of caption.split(/\r?\n/)) {
    const problem = line ? textInputProblem(line) : null;
    if (problem) return `caption: ${problem}. Write emoji-free plain text; line breaks are fine`;
  }
  return null;
}

export interface PhonePostRequest { accountId: unknown; caption: unknown; media: unknown; reelPublish?: unknown }

/** Everything a phone post needs before it may be queued; returns [status, message] on refusal. */
export async function preparePhonePost(prisma: PrismaClient, request: PhonePostRequest): Promise<PhoneReady | [number, string]> {
  const { accountId, caption, media, reelPublish } = request;
  if (typeof accountId !== 'string' || !accountId) return [400, 'accountId is required'];
  const captionIssue = captionProblem(caption);
  if (captionIssue) return [400, captionIssue];
  const account = await prisma.socialAccount.findUnique({ where: { id: accountId }, include: { homeDevice: true } });
  if (!account || !['Instagram', 'TikTok'].includes(account.platform) || account.executionEngine !== 'android' || !account.homeDeviceId || !account.homeDevice) {
    return [409, 'Account is not mapped to a phone; scan the phone and map it first'];
  }
  const skipLogin = account.androidHealth === 'LOGIN_REQUIRED';
  if (!skipLogin && account.androidHealth !== 'HEALTHY') return [409, `Account needs attention on its phone: ${account.androidHealthReason || account.androidHealth}`];
  if (!skipLogin && !account.homeDevice.enabled) return [409, 'Home phone is disabled'];
  const inventory = await prisma.androidAppAccount.findUnique({ where: { deviceId_androidUserId_platform_username: {
    deviceId: account.homeDeviceId, username: account.username.toLowerCase(), androidUserId: account.androidUserId ?? 0, platform: account.platform,
  } }, select: { missingSince: true } });
  if (!skipLogin && !inventory) return [409, `No scan for @${account.username} on this phone and slot. Scan the phone and check the mapping.`];
  try {
    const { file, sha256, prepared } = await resolveUpload(media);
    // TikTok videos follow the Reel rules: without reelPublish they are prepared and discarded for review;
    // with it, they publish only from the direct surface (own sound, TikTok's suggested song removed).
    if (reelPublish !== undefined) {
      if (!isReelPublish(reelPublish) || phoneMediaKind(file) !== 'REEL' || account.homeDevice.kind !== 'PHYSICAL') {
        return [400, 'reelPublish requires a physical phone, MP4 and direct_only, disable_meta_ai or allow_meta_ai'];
      }
      if (reelPublishMode() !== reelPublish) return [409, 'Reel publication is off or the requested audio policy differs from this PC'];
    }
    return { account: account as PhoneReady['account'], file, sha256, reelPublish, prepared,
      skip: skipLogin ? 'SECURITY_LOGIN_REQUIRED' : inventory?.missingSince ? 'ACCOUNT_MISSING' : undefined };
  } catch (error) { return [400, error instanceof Error ? error.message : String(error)]; }
}

export function sessionSkip(account: PhoneReady['account'], verificationResult: NonNullable<PhoneReady['skip']>) {
  return { status: 'SKIPPED', verificationResult, finishedAt: new Date(),
    reason: verificationResult === 'ACCOUNT_MISSING'
      ? `@${account.username} tidak terlihat saat scan. Periksa sesi di HP. Posting dilewati.`
      : `@${account.username} perlu login ulang di HP. Posting dilewati.` };
}

export const reelNotice = 'Reels without reelPublish are preparation-only. Review the original audio decision manually.';
export const optedNotice = 'Queued with per-item Reel authorization; the worker checks the PC policy again before Share.';
export function decisionData(item: PhoneReady) {
  return item.reelPublish ? { result: reelDecision(item.reelPublish, item.account) } : {};
}

export const wibTime = (at: Date) => new Date(at.getTime() + 7 * 3600_000).toISOString().replace('T', ' ').slice(0, 16);

export async function batchView(prisma: PrismaClient, batchId: string) {
  const jobs = await prisma.androidJob.findMany({ where: { batchId }, orderBy: [{ notBefore: 'asc' }],
    select: { id: true, result: true, mediaPath: true, status: true, verificationResult: true, reason: true, notBefore: true, startedAt: true, finishedAt: true, publishBoundaryAt: true, pace: true,
      account: { select: { id: true, username: true } }, device: { select: { id: true, name: true } } } });
  const admission = await prisma.idempotencyRecord.findUnique({
    where: { scope_key: { scope: 'android-phone-batch', key: batchId } }, select: { resultReference: true },
  });
  const counts: Record<string, number> = {};
  for (const job of jobs) counts[job.status] = (counts[job.status] ?? 0) + 1;
  const last = jobs.reduce<Date | null>((max, j) => (j.notBefore && (!max || j.notBefore > max) ? j.notBefore : max), null);
  return {
    batchId, rejected: admission?.resultReference ?? [], pace: jobs[0]?.pace ?? null, publishApproved: publishApproved(), reelPublishMode: reelPublishMode(), counts,
    lastPlannedStartWib: last ? wibTime(last) : null,
    plan: jobs.map((j) => ({ jobId: j.id, reelPublish: savedReelPublish(j.result), reconcile: reconcileView(j.status, j.result), mediaKind: phoneMediaKind(j.mediaPath), accountId: j.account.id, username: j.account.username, phone: j.device.name, status: j.status,
      verificationResult: j.verificationResult, plannedStartWib: j.notBefore ? wibTime(j.notBefore) : null, reason: j.reason, publishBoundaryAt: j.publishBoundaryAt,
      publishedAt: j.status === 'COMPLETED' ? j.publishBoundaryAt : null, finishedAt: j.finishedAt })),
  };
}

export interface BatchPost { accountId: string; caption: string; media: string; reelPublish?: unknown }

export interface BatchInput {
  batchKey: unknown;
  posts: BatchPost[];
  pace?: unknown;
  order?: unknown;
  startAt?: unknown;
  shuffle?: unknown;
  allowPartial?: unknown;
}

/** Body of a created (or replayed) batch; `code` is the HTTP status the route must answer with. */
export interface BatchResult {
  code: number;
  body: {
    error?: string;
    errors?: { index: number; accountId: string | null; error: string }[];
    warnings?: string[];
    mediaPrepared?: ({ index: number; accountId: string } & MediaPrepared)[];
    message?: string;
    reused?: boolean;
    [key: string]: unknown;
  };
}

/**
 * Validate the whole batch first, then plan and queue it. One account appears once; every phone gets
 * its own sequence (slot order when asked) with planned start times inside the active window.
 */
export async function createPhoneBatch(prisma: PrismaClient, input: BatchInput): Promise<BatchResult> {
  const { batchKey } = input;
  if (typeof batchKey !== 'string' || !/^[a-zA-Z0-9_:-]{8,100}$/.test(batchKey)) return { code: 400, body: { error: 'batchKey (8-100 safe chars) required' } };
  const pace: PhonePace | null = input.pace === undefined ? defaultPace() : parsePace(input.pace);
  if (!pace) return { code: 400, body: { error: 'pace must be cepat, normal or santai' } };
  const order = input.order === undefined ? 'random' : parseBatchOrder(input.order);
  if (!order) return { code: 400, body: { error: 'order must be random or slot' } };
  const posts = Array.isArray(input.posts) ? input.posts : [];
  if (!posts.length || posts.length > 50) return { code: 400, body: { error: 'posts must hold 1-50 items: { accountId, caption, media }' } };
  const startAt = input.startAt ? new Date(input.startAt as string) : new Date();
  if (Number.isNaN(startAt.getTime())) return { code: 400, body: { error: 'startAt must be an ISO date' } };
  const batchId = `agent-batch:${batchKey}`;
  const existing = await prisma.androidJob.findMany({ where: { batchId }, select: { id: true } });
  const requestHash = createHash('sha256').update(JSON.stringify(input)).digest('hex');
  const replay = async (view: Awaited<ReturnType<typeof batchView>>): Promise<BatchResult> => {
    // Legacy preparation-only batches keep their original replay semantics.
    if (posts.some((item) => item?.reelPublish !== undefined) || view.plan.some((item) => item.reelPublish)) {
      const prior = await prisma.idempotencyRecord.findUnique({ where: { scope_key: { scope: 'android-phone-batch', key: batchId } } });
      if (prior?.requestHash !== requestHash) return { code: 409, body: { error: 'Batch already exists with a different request; inspect it before proceeding' } };
    }
    return { code: 200, body: { ...view, reused: true } };
  };
  if (existing.length) return replay(await batchView(prisma, batchId));

  // Validation is atomic unless the caller explicitly accepts partial admission.
  const errors: { index: number; accountId: string | null; error: string }[] = [];
  const ready: (PhoneReady & { caption: string })[] = [];
  const mediaPrepared: ({ index: number; accountId: string } & MediaPrepared)[] = [];
  const seen = new Set<string>();
  for (const [index, post] of posts.entries()) {
    const out = await preparePhonePost(prisma, { accountId: post?.accountId, caption: post?.caption, media: post?.media, reelPublish: post?.reelPublish });
    if (Array.isArray(out)) { errors.push({ index, accountId: typeof post?.accountId === 'string' ? post.accountId.slice(0, 128) : null, error: out[1] }); continue; }
    if (seen.has(out.account.id)) { errors.push({ index, accountId: out.account.id, error: 'the same account appears twice in this batch' }); continue; }
    seen.add(out.account.id);
    ready.push({ ...out, caption: post.caption });
    if (out.prepared) mediaPrepared.push({ index, accountId: out.account.id, ...out.prepared });
  }
  if (errors.length && (input.allowPartial !== true || !ready.length)) {
    return { code: 400, body: { error: 'Batch refused; nothing was queued', errors } };
  }

  const warnings: string[] = [];
  const hasReel = ready.some(item => !item.skip && phoneMediaKind(item.file) === 'REEL');
  if (ready.some(item => !item.skip && !item.reelPublish && phoneMediaKind(item.file) === 'REEL')) warnings.push(reelNotice);
  const sameCaption = new Map<string, number>(); const sameMedia = new Map<string, number>();
  for (const item of ready) {
    sameCaption.set(item.caption.trim(), (sameCaption.get(item.caption.trim()) ?? 0) + 1);
    sameMedia.set(item.sha256, (sameMedia.get(item.sha256) ?? 0) + 1);
  }
  if ([...sameCaption.values()].some((n) => n > 1)) warnings.push('Some accounts get the exact same caption; vary captions per account so the posts do not look coordinated.');
  if ([...sameMedia.values()].some((n) => n > 1)) warnings.push('Some accounts get the exact same media file; vary the media per account.');

  // Plan each phone separately (one account at a time per phone), in random order by default.
  const rows: Prisma.AndroidJobCreateManyInput[] = [];
  const byPhone = new Map<string, (PhoneReady & { caption: string })[]>();
  for (const item of ready) {
    if (item.skip) {
      rows.push({ accountId: item.account.id, deviceId: item.account.homeDeviceId, type: 'ANDROID_IMAGE_POST',
        ...decisionData(item), caption: item.caption, mediaPath: item.file, mediaSha256: item.sha256, idempotencyKey: `android-image:${batchId}:${item.account.id}`,
        pace, batchId, ...sessionSkip(item.account, item.skip) });
      continue;
    }
    const list = byPhone.get(item.account.homeDeviceId) ?? [];
    list.push(item); byPhone.set(item.account.homeDeviceId, list);
  }
  const now = new Date();
  const start = startAt > now ? startAt : now;
  for (const [deviceId, list] of byPhone) {
    // shuffle:false keeps the caller's order; otherwise random across the phone, or grouped by app slot.
    const queue = input.shuffle === false ? list : orderPhoneQueue(list.map(item => ({ item, platform: item.account.platform, androidUserId: item.account.androidUserId ?? null })), order).map(entry => entry.item);
    const times = planPhoneQueue(queue.length, { pace, start });
    queue.forEach((item, i) => rows.push({ accountId: item.account.id, deviceId, type: 'ANDROID_IMAGE_POST', status: 'QUEUED', approvedAt: now,
      ...decisionData(item), caption: item.caption, mediaPath: item.file, mediaSha256: item.sha256, idempotencyKey: `android-image:${batchId}:${item.account.id}`,
      notBefore: times[i], pace, batchId }));
  }
  // Keep rejected indexes alongside the original decision, even if account health later changes.
  try {
    await prisma.$transaction([
      prisma.idempotencyRecord.create({ data: {
        scope: 'android-phone-batch', key: batchId, status: 'COMPLETED',
        requestHash,
        resourceType: 'android_batch', resourceId: batchId, resultReference: errors,
      } }),
      ...rows.map((data) => prisma.androidJob.create({ data })),
    ]);
  } catch (error) {
    if (!(error instanceof Prisma.PrismaClientKnownRequestError) || error.code !== 'P2002') throw error;
    const prior = await batchView(prisma, batchId);
    if (!prior.plan.length) throw error;
    return replay(prior);
  }
  const { enqueueAndroidJob } = await import('../queue/androidDeviceWorker');
  const jobs = await prisma.androidJob.findMany({ where: { batchId, status: 'QUEUED' }, select: { id: true, notBefore: true } });
  for (const job of jobs) void enqueueAndroidJob(job.id, Math.max(0, (job.notBefore?.getTime() ?? 0) - Date.now())).catch((e) => console.error('Batch enqueue failed:', e));
  const view = await batchView(prisma, batchId);
  const opted = ready.some(item => !item.skip && item.reelPublish);
  return { code: 202, body: { ...view, reused: false, warnings, mediaPrepared,
    message: !jobs.length ? 'No posts queued; check the skipped accounts.'
      : hasReel ? (opted ? optedNotice : reelNotice)
      : publishApproved() ? 'Queued; each phone publishes one account at a time.'
      : 'Queued; each post stops at the Share screen (publish approval is off).' } };
}
