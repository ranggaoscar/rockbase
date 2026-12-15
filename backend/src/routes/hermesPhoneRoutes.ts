/**
 * Agent control plane for physical phones (mounted at /internal/hermes, same bearer boundary).
 *
 *   GET  /phones                     phones + what is mapped to them
 *   GET  /phones/usb                 phones plugged in over USB right now (registered or not)
 *   POST /phones/register            { serial, name? } — first time a phone is plugged in (adopts its identity)
 *   GET  /phones/:id/accounts        scan inventory (in RockBase / new / missing)
 *   POST /phones/:id/scan            start a read-only account scan (202; poll /accounts)
 *   POST /phones/:id/map             { usernames: [...] } | { all: true }
 *   POST /phone-posts                { accountId, caption, media: "/uploads/<file>", idempotencyKey, pace? }
 *   GET  /phone-posts/:id            job status
 *   POST /phone-posts/batch          { batchKey, pace?, startAt?, shuffle?, posts: [{ accountId, caption, media }] }
 *   GET  /phone-batches/:batchKey    plan + status of every post in the batch
 *
 * A phone post is queued on the account's home phone and runs under the device lease. Paced posts
 * (the default for the agent) start inside 08:00–22:00 WIB with human pauses between accounts on the
 * same phone and a read-only feed scroll before posting. The worker switches to the account inside
 * Instagram, verifies the active username, builds the post and stops at the Share button unless
 * ANDROID_PUBLISH_APPROVED=true. Share is pressed at most once per job.
 */
import { createHash } from 'crypto';
import { promises as fs } from 'fs';
import * as path from 'path';
import { Router, Request, Response } from 'express';
import { Prisma, PrismaClient } from '@prisma/client';
import { authenticateHermesInternal } from '../middleware/hermesAuth';
import { getRockBaseMode } from '../middleware/runtimeMode';
import { AccountScanService, slotLabel } from '../services/AccountScanService';
import { AccountMappingService } from '../services/AccountMappingService';
import { PhysicalDeviceService } from '../services/PhysicalDeviceService';
import { defaultPace, parsePace, planPhoneQueue, PhonePace } from '../services/PhonePostPacing';
import { textInputProblem } from '../services/instagram/AdbInstagramUiAdapter';

const router = Router();
const prisma = new PrismaClient();
const scans = AccountScanService.shared(prisma);
const mapping = new AccountMappingService(prisma);
const physical = new PhysicalDeviceService(prisma);
const uploadRoot = path.resolve(process.cwd(), 'uploads');

router.use(['/phones', '/phone-posts', '/phone-batches'], authenticateHermesInternal);
router.use(['/phones', '/phone-posts', '/phone-batches'], (_req, res, next) => {
  if (getRockBaseMode() !== 'local' || process.platform !== 'win32') { res.status(501).json({ error: 'PHONES_LOCAL_ONLY', message: 'Phones are available in Windows Local Mode only' }); return; }
  next();
});

const err = (res: Response, error: unknown, status = 409) => res.status(status).json({ error: error instanceof Error ? error.message : String(error) });
const publishApproved = () => process.env.ANDROID_PUBLISH_APPROVED === 'true';

router.get('/phones', async (_req: Request, res: Response) => {
  try {
    const devices = await prisma.androidDevice.findMany({ where: { kind: 'PHYSICAL' }, orderBy: { name: 'asc' },
      include: { accounts: { select: { id: true, username: true, androidUserId: true, androidHealth: true, androidHealthReason: true } } } });
    const counts = await prisma.androidAppAccount.groupBy({ by: ['deviceId'], where: { missingSince: null }, _count: { id: true } });
    const seen = new Map(counts.map((c) => [c.deviceId, c._count.id]));
    res.json({
      phones: devices.map((d) => ({
        id: d.id, name: d.name, model: d.model, status: d.status, enabled: d.enabled,
        busy: Boolean(d.leaseOwner && d.leaseExpiresAt && d.leaseExpiresAt > new Date()),
        lastAccountScanAt: d.lastAccountScanAt, accountsSeen: seen.get(d.id) ?? 0,
        mappedAccounts: d.accounts.map((a) => ({ ...a, slot: slotLabel(a.androidUserId ?? 0) })),
      })),
      publishApproved: publishApproved(),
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
    res.json({ outcomes: await mapping.map(String(req.params.id), usernames, 'hermes-agent', { move: body.move === true }) });
  } catch (error) { err(res, error); }
});

/** Resolve "/uploads/<file>" to a real PNG/JPEG inside the uploads directory, or throw. */
async function resolveUpload(reference: unknown): Promise<{ file: string; sha256: string }> {
  if (typeof reference !== 'string' || !/^\/uploads\/[A-Za-z0-9._-]+\.(png|jpe?g)$/i.test(reference)) {
    throw new Error('media must be an "/uploads/<file>.png|jpg" reference (upload it first)');
  }
  const file = path.resolve(uploadRoot, reference.slice('/uploads/'.length));
  if (path.dirname(file) !== uploadRoot) throw new Error('media must be inside uploads');
  const image = await fs.readFile(file).catch(() => null);
  if (!image) throw new Error('media file not found in uploads');
  const jpeg = image.subarray(0, 3).equals(Buffer.from([0xff, 0xd8, 0xff]));
  const png = image.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]));
  if (image.length < 100 || (!jpeg && !png)) throw new Error('Only a single PNG or JPEG image is supported');
  return { file, sha256: createHash('sha256').update(image).digest('hex') };
}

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

type PhoneReady = { account: Prisma.SocialAccountGetPayload<{ include: { homeDevice: true } }> & { homeDeviceId: string }; file: string; sha256: string };

/** Everything a phone post needs before it may be queued; returns [status, message] on refusal. */
async function preparePhonePost(accountId: unknown, caption: unknown, media: unknown): Promise<PhoneReady | [number, string]> {
  if (typeof accountId !== 'string' || !accountId) return [400, 'accountId is required'];
  const captionIssue = captionProblem(caption);
  if (captionIssue) return [400, captionIssue];
  const account = await prisma.socialAccount.findUnique({ where: { id: accountId }, include: { homeDevice: true } });
  if (!account || account.platform !== 'Instagram' || account.executionEngine !== 'android' || !account.homeDeviceId || !account.homeDevice) {
    return [409, 'Account is not mapped to a phone; scan the phone and map it first'];
  }
  if (account.androidHealth !== 'HEALTHY') return [409, `Account needs attention on its phone: ${account.androidHealthReason || account.androidHealth}`];
  if (!account.homeDevice.enabled) return [409, 'Home phone is disabled'];
  const stillLoggedIn = await prisma.androidAppAccount.findFirst({ where: { deviceId: account.homeDeviceId,
    username: account.username.toLowerCase(), androidUserId: account.androidUserId ?? 0, missingSince: null } });
  if (!stillLoggedIn) return [409, `@${account.username} is no longer logged in on ${account.homeDevice.name} (last scan). Log it in on a phone, scan that phone and map it.`];
  try {
    const { file, sha256 } = await resolveUpload(media);
    return { account: account as PhoneReady['account'], file, sha256 };
  } catch (error) { return [400, error instanceof Error ? error.message : String(error)]; }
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
    const ready = await preparePhonePost(accountId, caption, media);
    if (Array.isArray(ready)) { res.status(ready[0]).json({ error: ready[1] }); return; }
    const { account, file, sha256 } = ready;
    const key = `android-image:agent:${idempotencyKey}`;
    const existing = await prisma.androidJob.findUnique({ where: { idempotencyKey: key } });
    if (existing) {
      if (existing.accountId !== accountId || existing.caption !== caption || existing.mediaSha256 !== sha256) { res.status(409).json({ error: 'idempotencyKey already used for a different phone post' }); return; }
      res.json({ job: existing, reused: true, publishApproved: publishApproved() }); return;
    }
    let job;
    try {
      // The agent request is the approval to prepare. Publishing still needs ANDROID_PUBLISH_APPROVED.
      job = await prisma.androidJob.create({ data: { accountId, deviceId: account.homeDeviceId, type: 'ANDROID_IMAGE_POST', status: 'QUEUED',
        approvedAt: new Date(), caption, mediaPath: file, mediaSha256: sha256, idempotencyKey: key, pace } });
    } catch (error) {
      if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002') {
        const dup = await prisma.androidJob.findUnique({ where: { idempotencyKey: key } });
        res.json({ job: dup, reused: true, publishApproved: publishApproved() }); return;
      }
      throw error;
    }
    void (await import('../queue/androidDeviceWorker')).enqueueAndroidJob(job.id).catch((e) => console.error('Phone post enqueue failed:', e));
    res.status(202).json({ job, reused: false, publishApproved: publishApproved(),
      message: publishApproved() ? 'Queued on the phone; it will publish once.' : 'Queued on the phone; it stops at the Share screen (publish approval is off).' });
  } catch (error) { err(res, error, 500); }
});

router.post('/phone-posts/batch', async (req: Request, res: Response) => {
  try {
    const body = req.body || {};
    const batchKey = body.batchKey;
    if (typeof batchKey !== 'string' || !/^[a-zA-Z0-9_:-]{8,100}$/.test(batchKey)) { res.status(400).json({ error: 'batchKey (8-100 safe chars) required' }); return; }
    const pace = body.pace === undefined ? defaultPace() : parsePace(body.pace);
    if (!pace) { res.status(400).json({ error: 'pace must be cepat, normal or santai' }); return; }
    const posts = Array.isArray(body.posts) ? body.posts : [];
    if (!posts.length || posts.length > 50) { res.status(400).json({ error: 'posts must hold 1-50 items: { accountId, caption, media }' }); return; }
    const startAt = body.startAt ? new Date(body.startAt) : new Date();
    if (Number.isNaN(startAt.getTime())) { res.status(400).json({ error: 'startAt must be an ISO date' }); return; }
    const batchId = `agent-batch:${batchKey}`;
    const existing = await prisma.androidJob.findMany({ where: { batchId }, select: { id: true } });
    if (existing.length) { res.json({ ...(await batchView(batchId)), reused: true }); return; }

    // Validate everything first: a batch is queued whole or not at all.
    const errors: { index: number; accountId: unknown; error: string }[] = [];
    const ready: PhoneReady[] = [];
    const seen = new Set<string>();
    for (const [index, post] of posts.entries()) {
      const out = await preparePhonePost(post?.accountId, post?.caption, post?.media);
      if (Array.isArray(out)) { errors.push({ index, accountId: post?.accountId, error: out[1] }); continue; }
      if (seen.has(out.account.id)) { errors.push({ index, accountId: out.account.id, error: 'the same account appears twice in this batch' }); continue; }
      seen.add(out.account.id);
      ready.push({ ...out, caption: post.caption } as PhoneReady & { caption: string });
    }
    if (errors.length) { res.status(400).json({ error: 'Batch refused; nothing was queued', errors }); return; }

    const warnings: string[] = [];
    const sameCaption = new Map<string, number>(); const sameMedia = new Map<string, number>();
    for (const item of ready as (PhoneReady & { caption: string })[]) {
      sameCaption.set(item.caption.trim(), (sameCaption.get(item.caption.trim()) ?? 0) + 1);
      sameMedia.set(item.sha256, (sameMedia.get(item.sha256) ?? 0) + 1);
    }
    if ([...sameCaption.values()].some((n) => n > 1)) warnings.push('Some accounts get the exact same caption; vary captions per account so the posts do not look coordinated.');
    if ([...sameMedia.values()].some((n) => n > 1)) warnings.push('Some accounts get the exact same image file; vary the crop/edit or image per account.');

    // Plan each phone separately (one account at a time per phone), in random order by default.
    const byPhone = new Map<string, (PhoneReady & { caption: string })[]>();
    for (const item of ready as (PhoneReady & { caption: string })[]) {
      const list = byPhone.get(item.account.homeDeviceId) ?? [];
      list.push(item); byPhone.set(item.account.homeDeviceId, list);
    }
    const now = new Date();
    const start = startAt > now ? startAt : now;
    const rows: Prisma.AndroidJobCreateManyInput[] = [];
    for (const [deviceId, list] of byPhone) {
      if (body.shuffle !== false) list.sort(() => Math.random() - 0.5);
      const times = planPhoneQueue(list.length, { pace, start });
      list.forEach((item, i) => rows.push({ accountId: item.account.id, deviceId, type: 'ANDROID_IMAGE_POST', status: 'QUEUED', approvedAt: now,
        caption: item.caption, mediaPath: item.file, mediaSha256: item.sha256, idempotencyKey: `android-image:${batchId}:${item.account.id}`,
        notBefore: times[i], pace, batchId }));
    }
    await prisma.$transaction(rows.map((data) => prisma.androidJob.create({ data })));
    const { enqueueAndroidJob } = await import('../queue/androidDeviceWorker');
    const jobs = await prisma.androidJob.findMany({ where: { batchId }, select: { id: true, notBefore: true } });
    for (const job of jobs) void enqueueAndroidJob(job.id, Math.max(0, (job.notBefore?.getTime() ?? 0) - Date.now())).catch((e) => console.error('Batch enqueue failed:', e));
    res.status(202).json({ ...(await batchView(batchId)), reused: false, warnings,
      message: publishApproved() ? 'Queued; each phone publishes one account at a time.' : 'Queued; each post stops at the Share screen (publish approval is off).' });
  } catch (error) { err(res, error, 500); }
});

async function batchView(batchId: string) {
  const jobs = await prisma.androidJob.findMany({ where: { batchId }, orderBy: [{ notBefore: 'asc' }],
    select: { id: true, status: true, reason: true, notBefore: true, startedAt: true, finishedAt: true, publishBoundaryAt: true, pace: true,
      account: { select: { id: true, username: true } }, device: { select: { id: true, name: true } } } });
  const counts: Record<string, number> = {};
  for (const job of jobs) counts[job.status] = (counts[job.status] ?? 0) + 1;
  const last = jobs.reduce<Date | null>((max, j) => (j.notBefore && (!max || j.notBefore > max) ? j.notBefore : max), null);
  return {
    batchId, pace: jobs[0]?.pace ?? null, publishApproved: publishApproved(), counts,
    lastPlannedStartWib: last ? wibTime(last) : null,
    plan: jobs.map((j) => ({ jobId: j.id, accountId: j.account.id, username: j.account.username, phone: j.device.name, status: j.status,
      plannedStartWib: j.notBefore ? wibTime(j.notBefore) : null, reason: j.reason, publishedAt: j.publishBoundaryAt, finishedAt: j.finishedAt })),
  };
}

router.get('/phone-batches/:batchKey', async (req: Request, res: Response) => {
  try {
    const view = await batchView(`agent-batch:${String(req.params.batchKey)}`);
    if (!view.plan.length) { res.status(404).json({ error: 'Batch not found' }); return; }
    res.json(view);
  } catch (error) { err(res, error, 500); }
});

router.get('/phone-posts/:id', async (req: Request, res: Response) => {
  try {
    const job = await prisma.androidJob.findUnique({ where: { id: String(req.params.id) },
      select: { id: true, accountId: true, deviceId: true, status: true, reason: true, result: true, createdAt: true, startedAt: true, finishedAt: true, publishBoundaryAt: true, notBefore: true, pace: true, batchId: true } });
    if (!job) { res.status(404).json({ error: 'Phone post not found' }); return; }
    res.json({ job });
  } catch (error) { err(res, error, 500); }
});

export default router;
