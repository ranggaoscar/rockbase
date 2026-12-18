/**
 * Agent control plane for physical phones (mounted at /internal/hermes, same bearer boundary).
 *
 *   GET  /phones                     phones + what is mapped to them
 *   GET  /phones/usb                 phones plugged in over USB right now (registered or not)
 *   POST /phones/register            { serial, name? } — first time a phone is plugged in (adopts its identity)
 *   GET  /phones/:id/accounts        scan inventory (in RockBase / new / missing)
 *   POST /phones/:id/scan            start a read-only account scan (202; poll /accounts)
 *   POST /phones/:id/map             { usernames: [...] } | { all: true }
 *   POST /phone-media/prepare        { media: "/uploads/<file>.mp4|mov" } — make a phone video Reel-ready (also automatic below)
 *   POST /phone-posts                { accountId, caption, media: "/uploads/<file>", idempotencyKey, pace? }
 *   GET  /phone-posts/:id            job status
 *   POST /phone-posts/batch          { batchKey, pace?, startAt?, shuffle?, allowPartial?, posts: [{ accountId, caption, media }] }
 *   GET  /phone-batches/:batchKey    plan + status of every post in the batch
 *
 * A phone post is queued on the account's home phone and runs under the device lease. Paced posts
 * (the default for the agent) start inside 08:00–22:00 WIB with human pauses between accounts on the
 * same phone and a read-only feed scroll before posting. The worker switches to the account inside
 * Instagram, verifies the active username, builds the post and stops at the Share button unless
 * ANDROID_PUBLISH_APPROVED=true. Share is pressed at most once per job.
 */
import { isReelPublish, reelDecision, ReelPublish, reelPublishMode, savedReelPublish } from '../services/instagram/ReelPublish';
import { MANUAL_REVIEW_RESULTS, reconcileState, reconcileView } from '../services/instagram/PublishReconcile';
import { controlCampaign } from '../services/PhoneCampaignService';
import { createHash } from 'crypto';
import { inspectPhoneMedia, phoneMediaKind } from '../services/AndroidMediaService';
import { prepareReelVideo, PreparedVideo, VIDEO_SOURCE } from '../services/PhoneVideoPrep';
import { promises as fsp } from 'fs';
import * as path from 'path';
import { Router, Request, Response } from 'express';
import { Prisma, PrismaClient } from '@prisma/client';
import { authenticateHermesInternal } from '../middleware/hermesAuth';
import { getRockBaseMode } from '../middleware/runtimeMode';
import { AccountScanService, slotLabel } from '../services/AccountScanService';
import { AccountMappingService } from '../services/AccountMappingService';
import { PhysicalDeviceService } from '../services/PhysicalDeviceService';
import { defaultPace, orderPhoneQueue, parseBatchOrder, parsePace, planPhoneQueue, PhonePace } from '../services/PhonePostPacing';
import { textInputProblem } from '../services/instagram/AdbInstagramUiAdapter';

const router = Router();
const prisma = new PrismaClient();
const scans = AccountScanService.shared(prisma);
const mapping = new AccountMappingService(prisma);
const physical = new PhysicalDeviceService(prisma);
const uploadRoot = path.resolve(process.cwd(), 'uploads');

router.use(['/phones', '/phone-posts', '/phone-batches', '/phone-media'], authenticateHermesInternal);
router.use(['/phones', '/phone-posts', '/phone-batches', '/phone-media'], (_req, res, next) => {
  if (getRockBaseMode() !== 'local' || process.platform !== 'win32') { res.status(501).json({ error: 'PHONES_LOCAL_ONLY', message: 'Phones are available in Windows Local Mode only' }); return; }
  next();
});

const err = (res: Response, error: unknown, status = 409) => res.status(status).json({ error: error instanceof Error ? error.message : String(error) });
const publishApproved = () => process.env.ANDROID_PUBLISH_APPROVED === 'true';

router.get('/phones', async (_req: Request, res: Response) => {
  try {
    const devices = await prisma.androidDevice.findMany({ where: { kind: 'PHYSICAL' }, orderBy: { name: 'asc' },
      include: { accounts: { select: { id: true, platform: true, username: true, androidUserId: true, androidHealth: true, androidHealthReason: true } } } });
    const counts = await prisma.androidAppAccount.groupBy({ by: ['deviceId', 'platform'], where: { missingSince: null }, _count: { id: true } });
    const seen = new Map<string, number>();
    const seenBy = new Map<string, Record<string, number>>();
    for (const c of counts) {
      seen.set(c.deviceId, (seen.get(c.deviceId) ?? 0) + c._count.id);
      seenBy.set(c.deviceId, { ...(seenBy.get(c.deviceId) ?? { Instagram: 0, TikTok: 0 }), [c.platform]: c._count.id });
    }
    res.json({
      phones: devices.map((d) => ({
        id: d.id, name: d.name, model: d.model, status: d.status, enabled: d.enabled,
        busy: Boolean(d.leaseOwner && d.leaseExpiresAt && d.leaseExpiresAt > new Date()),
        lastAccountScanAt: d.lastAccountScanAt, accountsSeen: seen.get(d.id) ?? 0,
        accountsSeenByPlatform: seenBy.get(d.id) ?? { Instagram: 0, TikTok: 0 },
        mappedAccounts: d.accounts.map((a) => ({ ...a, slot: slotLabel(a.androidUserId ?? 0) })),
      })),
      publishApproved: publishApproved(), reelPublishMode: reelPublishMode(),
      generatedAt: new Date().toISOString(),
    });
  } catch (error) { err(res, error, 500); }
});

// Declared before '/phones/:id/…' so "usb" and "register" are never read as phone ids.
router.get('/phones/usb', async (_req: Request, res: Response) => {
  try {
    const phones = await physical.discover();
    res.json({ phones: phones.map((p) => ({ ...p,
      next: !p.authorized ? 'On the phone: tap "Allow USB debugging" (tick "Always allow")'
        : !p.registeredDeviceId ? 'POST /internal/hermes/phones/register { serial }'
          : `Registered as ${p.registeredName}: POST /internal/hermes/phones/${p.registeredDeviceId}/scan` })) });
  } catch (error) { err(res, error, 500); }
});

router.post('/phones/register', async (req: Request, res: Response) => {
  try {
    const serial = req.body?.serial;
    if (typeof serial !== 'string' || !/^[A-Za-z0-9._:-]{4,64}$/.test(serial)) { res.status(400).json({ error: 'serial (from GET /phones/usb) is required' }); return; }
    const name = typeof req.body?.name === 'string' ? req.body.name.slice(0, 40) : undefined;
    const device = await physical.register({ serial, name });
    res.status(201).json({ device: { id: device.id, name: device.name, model: device.model, status: device.status }, next: `POST /internal/hermes/phones/${device.id}/scan` });
  } catch (error) {
    if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002') { res.status(409).json({ error: 'This phone (or a phone with that name) is already registered' }); return; }
    err(res, error);
  }
});

router.get('/phones/:id/accounts', async (req: Request, res: Response) => {
  try { const id = String(req.params.id); res.json({ ...(await scans.inventory(id)), scan: scans.status(id) }); } catch (error) { err(res, error, 500); }
});

router.post('/phones/:id/scan', async (req: Request, res: Response) => {
  try { res.status(202).json({ scan: await scans.start(String(req.params.id), 'hermes-agent') }); } catch (error) { err(res, error); }
});

router.post('/phones/:id/map', async (req: Request, res: Response) => {
  try {
    const body = req.body || {};
    const usernames = body.all === true ? 'all' : Array.isArray(body.usernames) ? body.usernames.slice(0, 200) : null;
    if (!usernames || (Array.isArray(usernames) && !usernames.length)) { res.status(400).json({ error: 'usernames[] or all:true required' }); return; }
    res.json({ outcomes: await mapping.map(String(req.params.id), usernames, 'hermes-agent', { move: body.move === true,
      ...(body.platform !== undefined ? { platform: String(body.platform) } : {}) }) });
  } catch (error) { err(res, error); }
});

type MediaPrepared = { from: string; media: string; adjustments: PreparedVideo['adjustments'] };

/**
 * Resolve "/uploads/<file>" to a real PNG/JPEG or Reel-ready MP4 inside the uploads directory, or throw.
 * Phone videos (MP4/MOV) are first prepared for the Reel profile (rotation, HDR, size, frame rate,
 * audio, metadata); the prepared copy is what gets queued and checksummed.
 */
async function resolveUpload(reference: unknown): Promise<{ file: string; sha256: string; prepared?: MediaPrepared; video?: PreparedVideo }> {
  if (typeof reference !== 'string' || !/^\/uploads\/[A-Za-z0-9._-]+\.(png|jpe?g|mp4|mov|m4v)$/i.test(reference)) {
    throw new Error('media must be an "/uploads/<file>.png|jpg|mp4|mov" reference (upload it first)');
  }
  const file = path.resolve(uploadRoot, reference.slice('/uploads/'.length));
  if (path.dirname(file) !== uploadRoot) throw new Error('media must be inside uploads');
  if (!VIDEO_SOURCE.test(file)) {
    const { sha256 } = await inspectPhoneMedia(file);
    return { file, sha256 };
  }
  const real = await fsp.realpath(file).catch(() => { throw new Error('media file not found in uploads'); });
  if (path.dirname(real) !== await fsp.realpath(uploadRoot)) throw new Error('Media must be a direct file in RockBase uploads');
  const video = await prepareReelVideo(real);
  const { sha256 } = await inspectPhoneMedia(video.file);
  if (sha256 !== video.sha256) throw new Error('Prepared video changed while it was checked; try again');
  return { file: video.file, sha256, video,
    prepared: video.changed ? { from: reference, media: `/uploads/${path.basename(video.file)}`, adjustments: video.adjustments } : undefined };
}

// Make a phone video Reel-ready ahead of posting and see what changed. Idempotent: the same source
// always returns the same prepared file and sha256. Posting the original reference does the same.
router.post('/phone-media/prepare', async (req: Request, res: Response) => {
  try {
    const out = await resolveUpload(req.body?.media);
    res.json({ media: `/uploads/${path.basename(out.file)}`, sha256: out.sha256, mediaKind: phoneMediaKind(out.file),
      changed: Boolean(out.prepared), adjustments: out.prepared?.adjustments ?? [], output: out.video?.output ?? null });
  } catch (error) { err(res, error, 400); }
});

/** The phone types captions with `input text`: printable ASCII, newlines allowed, ≤ 2200 chars. */
function captionProblem(caption: unknown): string | null {
  if (typeof caption !== 'string' || !caption.trim()) return 'caption is required';
  if (caption.length > 2200) return 'caption is longer than 2200 characters';
  for (const line of caption.split(/\r?\n/)) {
    const problem = line ? textInputProblem(line) : null;
    if (problem) return `caption: ${problem}. Write emoji-free plain text; line breaks are fine`;
  }
  return null;
}

type PhoneReady = { reelPublish?: ReelPublish; skip?: 'SECURITY_LOGIN_REQUIRED' | 'ACCOUNT_MISSING'; account: Prisma.SocialAccountGetPayload<{ include: { homeDevice: true } }> & { homeDeviceId: string }; file: string; sha256: string; prepared?: MediaPrepared };

/** Everything a phone post needs before it may be queued; returns [status, message] on refusal. */
async function preparePhonePost(accountId: unknown, caption: unknown, media: unknown, reelPublish?: unknown): Promise<PhoneReady | [number, string]> {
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

function sessionSkip(account: PhoneReady['account'], verificationResult: NonNullable<PhoneReady['skip']>) {
  return { status: 'SKIPPED', verificationResult, finishedAt: new Date(),
    reason: verificationResult === 'ACCOUNT_MISSING'
      ? `@${account.username} tidak terlihat saat scan. Periksa sesi di HP. Posting dilewati.`
      : `@${account.username} perlu login ulang di HP. Posting dilewati.` };
}

const reelNotice = 'Reels without reelPublish are preparation-only. Review the original audio decision manually.';
const optedNotice = 'Queued with per-item Reel authorization; the worker checks the PC policy again before Share.';
function decisionData(item: PhoneReady) {
  return item.reelPublish ? { result: reelDecision(item.reelPublish, item.account) } : {};
}
function phoneJob<T extends { mediaPath: string | null; result: unknown; status: string }>(row: T) {
  const { mediaPath, ...job } = row;
  return { ...job, mediaKind: phoneMediaKind(mediaPath), reelPublish: savedReelPublish(row.result), reconcile: reconcileView(row.status, row.result) };
}

const wibTime = (at: Date) => new Date(at.getTime() + 7 * 3600_000).toISOString().replace('T', ' ').slice(0, 16);

router.post('/phone-posts', async (req: Request, res: Response) => {
  try {
    const { accountId, caption, media, idempotencyKey } = req.body || {};
    if (typeof idempotencyKey !== 'string' || !/^[a-zA-Z0-9_:-]{8,128}$/.test(idempotencyKey)) {
      res.status(400).json({ error: 'accountId, caption (1-2200 chars), media and idempotencyKey (8-128 safe chars) required' }); return;
    }
    // Agent posts are paced by default; "none" queues immediately (operator tests only).
    const pace: PhonePace | null = req.body?.pace === 'none' ? null : parsePace(req.body?.pace) ?? defaultPace();
    const ready = await preparePhonePost(accountId, caption, media, req.body?.reelPublish);
    if (Array.isArray(ready)) { res.status(ready[0]).json({ error: ready[1] }); return; }
    const { account, file, sha256 } = ready;
    const key = `android-image:agent:${idempotencyKey}`;
    const existing = await prisma.androidJob.findUnique({ where: { idempotencyKey: key } });
    if (existing) {
      if (existing.accountId !== accountId || existing.caption !== caption || existing.mediaSha256 !== sha256 || savedReelPublish(existing.result) !== (ready.reelPublish ?? null)) { res.status(409).json({ error: 'idempotencyKey already used for a different phone post' }); return; }
      res.json({ job: phoneJob(existing), reused: true, publishApproved: publishApproved(), mediaPrepared: ready.prepared ?? null }); return;
    }
    let job;
    try {
      // The agent request is the approval to prepare. Publishing still needs ANDROID_PUBLISH_APPROVED.
      job = await prisma.androidJob.create({ data: { accountId, deviceId: account.homeDeviceId, type: 'ANDROID_IMAGE_POST', status: 'QUEUED',
        approvedAt: new Date(), caption, mediaPath: file, mediaSha256: sha256, idempotencyKey: key, pace, ...decisionData(ready),
        ...(ready.skip ? sessionSkip(account, ready.skip) : {}) } });
    } catch (error) {
      if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002') {
        const dup = await prisma.androidJob.findUnique({ where: { idempotencyKey: key } });
        if (!dup || dup.accountId !== accountId || dup.caption !== caption || dup.mediaSha256 !== sha256 || savedReelPublish(dup.result) !== (ready.reelPublish ?? null)) {
          res.status(409).json({ error: 'idempotencyKey already used for a different phone post' }); return;
        }
        res.json({ job: phoneJob(dup), reused: true, publishApproved: publishApproved(), mediaPrepared: ready.prepared ?? null }); return;
      }
      throw error;
    }
    if (job.status === 'SKIPPED') { res.status(202).json({ job: phoneJob(job), reused: false, publishApproved: publishApproved(), mediaPrepared: ready.prepared ?? null, message: job.reason }); return; }
    void (await import('../queue/androidDeviceWorker')).enqueueAndroidJob(job.id).catch((e) => console.error('Phone post enqueue failed:', e));
    res.status(202).json({ job: phoneJob(job), reused: false, publishApproved: publishApproved(), mediaPrepared: ready.prepared ?? null,
      message: ready.reelPublish ? optedNotice : phoneMediaKind(file) === 'REEL' ? reelNotice : publishApproved() ? 'Queued on the phone; it will publish once.' : 'Queued on the phone; it stops at the Share screen (publish approval is off).' });
  } catch (error) { err(res, error, 500); }
});

router.post('/phone-posts/batch', async (req: Request, res: Response) => {
  try {
    const body = req.body || {};
    const batchKey = body.batchKey;
    if (typeof batchKey !== 'string' || !/^[a-zA-Z0-9_:-]{8,100}$/.test(batchKey)) { res.status(400).json({ error: 'batchKey (8-100 safe chars) required' }); return; }
    const pace = body.pace === undefined ? defaultPace() : parsePace(body.pace);
    if (!pace) { res.status(400).json({ error: 'pace must be cepat, normal or santai' }); return; }
    const order = body.order === undefined ? 'random' : parseBatchOrder(body.order);
    if (!order) { res.status(400).json({ error: 'order must be random or slot' }); return; }
    const posts = Array.isArray(body.posts) ? body.posts : [];
    if (!posts.length || posts.length > 50) { res.status(400).json({ error: 'posts must hold 1-50 items: { accountId, caption, media }' }); return; }
    const startAt = body.startAt ? new Date(body.startAt) : new Date();
    if (Number.isNaN(startAt.getTime())) { res.status(400).json({ error: 'startAt must be an ISO date' }); return; }
    const batchId = `agent-batch:${batchKey}`;
    const existing = await prisma.androidJob.findMany({ where: { batchId }, select: { id: true } });
    const requestHash = createHash('sha256').update(JSON.stringify(body)).digest('hex');
    const replay = async (view: Awaited<ReturnType<typeof batchView>>) => {
      // Legacy preparation-only batches keep their original replay semantics.
      if (posts.some((item: any) => item?.reelPublish !== undefined) || view.plan.some(item => item.reelPublish)) {
        const prior = await prisma.idempotencyRecord.findUnique({ where: { scope_key: { scope: 'android-phone-batch', key: batchId } } });
        if (prior?.requestHash !== requestHash) {
          res.status(409).json({ error: 'Batch already exists with a different request; inspect it before proceeding' }); return;
        }
      }
      res.json({ ...view, reused: true });
    };
    if (existing.length) { await replay(await batchView(batchId)); return; }

    // Validation is atomic unless the caller explicitly accepts partial admission.
    const errors: { index: number; accountId: string | null; error: string }[] = [];
    const ready: PhoneReady[] = [];
    const mediaPrepared: ({ index: number; accountId: string } & MediaPrepared)[] = [];
    const seen = new Set<string>();
    for (const [index, post] of posts.entries()) {
      const out = await preparePhonePost(post?.accountId, post?.caption, post?.media, post?.reelPublish);
      if (Array.isArray(out)) { errors.push({ index, accountId: typeof post?.accountId === 'string' ? post.accountId.slice(0, 128) : null, error: out[1] }); continue; }
      if (seen.has(out.account.id)) { errors.push({ index, accountId: out.account.id, error: 'the same account appears twice in this batch' }); continue; }
      seen.add(out.account.id);
      ready.push({ ...out, caption: post.caption } as PhoneReady & { caption: string });
      if (out.prepared) mediaPrepared.push({ index, accountId: out.account.id, ...out.prepared });
    }
    if (errors.length && (body.allowPartial !== true || !ready.length)) { res.status(400).json({ error: 'Batch refused; nothing was queued', errors }); return; }

    const warnings: string[] = [];
    const hasReel = ready.some(item => !item.skip && phoneMediaKind(item.file) === 'REEL');
    if (ready.some(item => !item.skip && !item.reelPublish && phoneMediaKind(item.file) === 'REEL')) warnings.push(reelNotice);
    const sameCaption = new Map<string, number>(); const sameMedia = new Map<string, number>();
    for (const item of ready as (PhoneReady & { caption: string })[]) {
      sameCaption.set(item.caption.trim(), (sameCaption.get(item.caption.trim()) ?? 0) + 1);
      sameMedia.set(item.sha256, (sameMedia.get(item.sha256) ?? 0) + 1);
    }
    if ([...sameCaption.values()].some((n) => n > 1)) warnings.push('Some accounts get the exact same caption; vary captions per account so the posts do not look coordinated.');
    if ([...sameMedia.values()].some((n) => n > 1)) warnings.push('Some accounts get the exact same media file; vary the media per account.');

    // Plan each phone separately (one account at a time per phone), in random order by default.
    const rows: Prisma.AndroidJobCreateManyInput[] = [];
    const byPhone = new Map<string, (PhoneReady & { caption: string })[]>();
    for (const item of ready as (PhoneReady & { caption: string })[]) {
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
      const queue = body.shuffle === false ? list : orderPhoneQueue(list.map(item => ({ item, platform: item.account.platform, androidUserId: item.account.androidUserId ?? null })), order).map(entry => entry.item);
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
      const prior = await batchView(batchId);
      if (!prior.plan.length) throw error;
      await replay(prior); return;
    }
    const { enqueueAndroidJob } = await import('../queue/androidDeviceWorker');
    const jobs = await prisma.androidJob.findMany({ where: { batchId, status: 'QUEUED' }, select: { id: true, notBefore: true } });
    for (const job of jobs) void enqueueAndroidJob(job.id, Math.max(0, (job.notBefore?.getTime() ?? 0) - Date.now())).catch((e) => console.error('Batch enqueue failed:', e));
    res.status(202).json({ ...(await batchView(batchId)), reused: false, warnings, mediaPrepared,
      message: !jobs.length ? 'No posts queued; check the skipped accounts.' : hasReel ? (ready.some(item => !item.skip && item.reelPublish) ? optedNotice : reelNotice) : publishApproved() ? 'Queued; each phone publishes one account at a time.' : 'Queued; each post stops at the Share screen (publish approval is off).' });
  } catch (error) { err(res, error, 500); }
});

async function batchView(batchId: string) {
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

// Persist state before replying: old BullMQ deliveries and a restarted worker cannot wake paused rows.
// Interrupted editors require a human check. Never rewind a crossed boundary, even on resume.
for (const action of ['pause', 'resume'] as const) {
  router.post(`/phone-batches/:batchKey/${action}`, async (req: Request, res: Response) => {
    try {
      const key = String(req.params.batchKey);
      if (!/^[a-zA-Z0-9_:-]{8,100}$/.test(key)) { res.status(400).json({ error: 'Invalid batch key' }); return; }
      const batchId = `agent-batch:${key}`;
      await controlCampaign(prisma, batchId, action);
      const view = await batchView(batchId);
      if (!view.plan.length) { res.status(404).json({ error: 'Batch not found' }); return; }
      res.json(view);
    } catch (error) { err(res, error, 500); }
  });
}

router.get('/phone-batches/:batchKey', async (req: Request, res: Response) => {
  try {
    const view = await batchView(`agent-batch:${String(req.params.batchKey)}`);
    if (!view.plan.length) { res.status(404).json({ error: 'Batch not found' }); return; }
    res.json(view);
  } catch (error) { err(res, error, 500); }
});

// Ask for one more read-only check (also for jobs from older builds). It never presses Share:
// - AMBIGUOUS after RockBase's Share → COMPLETED / RECONCILED when confirmed;
// - a Reel stopped before Share and finished by a person (REEL_MANUAL_REVIEW / REEL_AUDIO_REVIEW)
//   → COMPLETED / MANUAL_CONFIRMED when the newest post matches.
router.post('/phone-posts/:id/reconcile', async (req: Request, res: Response) => {
  try {
    const id = String(req.params.id);
    const job = await prisma.androidJob.findUnique({ where: { id } });
    if (!job) { res.status(404).json({ error: 'Phone post not found' }); return; }
    const result = (job.result ?? {}) as Record<string, unknown>;
    const manual = job.status === 'NEEDS_ATTENTION' && !job.publishBoundaryAt
      && (MANUAL_REVIEW_RESULTS as readonly string[]).includes(job.verificationResult ?? '');
    if (job.type !== 'ANDROID_IMAGE_POST' || !(manual || (job.status === 'AMBIGUOUS' && job.publishBoundaryAt))) {
      res.status(409).json({ error: 'Only an AMBIGUOUS phone post or a Reel left for manual completion can be re-checked' }); return;
    }
    if (manual && (typeof result.postCountBefore !== 'number' || !job.caption)) {
      res.status(409).json({ error: 'This Reel has no post count recorded before it stopped; check Instagram manually' }); return;
    }
    const state = reconcileState(result);
    const now = new Date().toISOString();
    const reconcile = !state ? { dueAt: now, attempts: 0, limit: 1, ...(manual ? { manual: true } : {}) }
      : { ...state, dueAt: now, done: false, limit: Math.max(state.limit, state.attempts + 1), ...(manual ? { manual: true } : {}) };
    const changed = await prisma.androidJob.updateMany({ where: { id, status: job.status, result: { equals: job.result as any } },
      data: { result: { ...result, reconcile } as any } });
    if (!changed.count) { res.status(409).json({ error: 'Phone post changed; read it again' }); return; }
    const { enqueueAndroidJob } = await import('../queue/androidDeviceWorker');
    await enqueueAndroidJob(id);
    const updated = await prisma.androidJob.findUniqueOrThrow({ where: { id } });
    res.status(202).json({ job: phoneJob(updated) });
  } catch (error) { err(res, error, 500); }
});

router.get('/phone-posts/:id', async (req: Request, res: Response) => {
  try {
    const job = await prisma.androidJob.findUnique({ where: { id: String(req.params.id) },
      select: { id: true, mediaPath: true, accountId: true, deviceId: true, status: true, verificationResult: true, reason: true, result: true, createdAt: true, startedAt: true, finishedAt: true, publishBoundaryAt: true, notBefore: true, pace: true, batchId: true } });
    if (!job) { res.status(404).json({ error: 'Phone post not found' }); return; }
    res.json({ job: phoneJob(job) });
  } catch (error) { err(res, error, 500); }
});

export default router;