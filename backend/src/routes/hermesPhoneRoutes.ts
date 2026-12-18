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
import { batchView, BatchInput, createPhoneBatch, decisionData, optedNotice, preparePhonePost, reelNotice, resolveUpload, sessionSkip } from '../services/PhoneBatchService';
import { autoBatchEnabled, autoCatalogFile, autoJobsPerAccount, runAutoBatch } from '../services/PhoneAutoBatchService';
import { textInputProblem } from '../services/instagram/AdbInstagramUiAdapter';

const router = Router();
const prisma = new PrismaClient();
const scans = AccountScanService.shared(prisma);
const mapping = new AccountMappingService(prisma);
const physical = new PhysicalDeviceService(prisma);
const uploadRoot = path.resolve(process.cwd(), 'uploads');

router.use(['/phones', '/phone-posts', '/phone-batches', '/phone-media', '/phone-auto'], authenticateHermesInternal);
router.use(['/phones', '/phone-posts', '/phone-batches', '/phone-media', '/phone-auto'], (_req, res, next) => {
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

// Make a phone video Reel-ready ahead of posting and see what changed. Idempotent: the same source
// always returns the same prepared file and sha256. Posting the original reference does the same.
router.post('/phone-media/prepare', async (req: Request, res: Response) => {
  try {
    const out = await resolveUpload(req.body?.media);
    res.json({ media: `/uploads/${path.basename(out.file)}`, sha256: out.sha256, mediaKind: phoneMediaKind(out.file),
      changed: Boolean(out.prepared), adjustments: out.prepared?.adjustments ?? [], output: out.video?.output ?? null });
  } catch (error) { err(res, error, 400); }
});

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
    const ready = await preparePhonePost(prisma, { accountId, caption, media, reelPublish: req.body?.reelPublish });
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
    const result = await createPhoneBatch(prisma, (req.body || {}) as BatchInput);
    res.status(result.code).json(result.body);
  } catch (error) { err(res, error, 500); }
});

// Automatic queue filling (PHONE_AUTO_BATCH=1). A run only queues work; Share still needs the
// ANDROID_PUBLISH_APPROVED gate, and one Share per account per day stays in force.
router.get('/phone-auto', async (_req: Request, res: Response) => {
  try {
    res.json({ enabled: autoBatchEnabled(), catalog: autoCatalogFile(), retriesPerAccount: autoJobsPerAccount(),
      pace: process.env.PHONE_AUTO_PACE ?? 'cepat' });
  } catch (error) { err(res, error, 500); }
});

router.post('/phone-auto/plan', async (req: Request, res: Response) => {
  try { res.json(await runAutoBatch(prisma, { dryRun: (req.body || {}).dryRun === true })); }
  catch (error) { err(res, error, 500); }
});

// Persist state before replying: old BullMQ deliveries and a restarted worker cannot wake paused rows.
// Interrupted editors require a human check. Never rewind a crossed boundary, even on resume.
for (const action of ['pause', 'resume'] as const) {
  router.post(`/phone-batches/:batchKey/${action}`, async (req: Request, res: Response) => {
    try {
      const key = String(req.params.batchKey);
      if (!/^[a-zA-Z0-9_:-]{8,100}$/.test(key)) { res.status(400).json({ error: 'Invalid batch key' }); return; }
      const batchId = `agent-batch:${key}`;
      await controlCampaign(prisma, batchId, action);
      const view = await batchView(prisma, batchId);
      if (!view.plan.length) { res.status(404).json({ error: 'Batch not found' }); return; }
      res.json(view);
    } catch (error) { err(res, error, 500); }
  });
}

router.get('/phone-batches/:batchKey', async (req: Request, res: Response) => {
  try {
    const view = await batchView(prisma, `agent-batch:${String(req.params.batchKey)}`);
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