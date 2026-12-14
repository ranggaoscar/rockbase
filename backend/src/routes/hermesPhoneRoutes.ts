/**
 * Agent control plane for physical phones (mounted at /internal/hermes, same bearer boundary).
 *
 *   GET  /phones                     phones + what is mapped to them
 *   GET  /phones/:id/accounts        scan inventory (in RockBase / new / missing)
 *   POST /phones/:id/scan            start a read-only account scan (202; poll /accounts)
 *   POST /phones/:id/map             { usernames: [...] } | { all: true }
 *   POST /phone-posts                { accountId, caption, media: "/uploads/<file>", idempotencyKey }
 *   GET  /phone-posts/:id            job status
 *
 * A phone post is queued on the account's home phone and runs under the device lease. The worker
 * switches to the account inside Instagram, verifies the active username, builds the post and stops
 * at the Share button unless ANDROID_PUBLISH_APPROVED=true. Share is pressed at most once per job.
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

const router = Router();
const prisma = new PrismaClient();
const scans = AccountScanService.shared(prisma);
const mapping = new AccountMappingService(prisma);
const uploadRoot = path.resolve(process.cwd(), 'uploads');

router.use(['/phones', '/phone-posts'], authenticateHermesInternal);
router.use(['/phones', '/phone-posts'], (_req, res, next) => {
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

router.post('/phone-posts', async (req: Request, res: Response) => {
  try {
    const { accountId, caption, media, idempotencyKey } = req.body || {};
    if (typeof accountId !== 'string' || typeof caption !== 'string' || !caption.trim() || caption.length > 2200
      || typeof idempotencyKey !== 'string' || !/^[a-zA-Z0-9_:-]{8,128}$/.test(idempotencyKey)) {
      res.status(400).json({ error: 'accountId, caption (1-2200 chars), media and idempotencyKey (8-128 safe chars) required' }); return;
    }
    const account = await prisma.socialAccount.findUnique({ where: { id: accountId }, include: { homeDevice: true } });
    if (!account || account.platform !== 'Instagram' || account.executionEngine !== 'android' || !account.homeDeviceId || !account.homeDevice) {
      res.status(409).json({ error: 'Account is not mapped to a phone; scan the phone and map it first' }); return;
    }
    if (account.androidHealth !== 'HEALTHY') { res.status(409).json({ error: `Account needs attention on its phone: ${account.androidHealthReason || account.androidHealth}` }); return; }
    if (!account.homeDevice.enabled) { res.status(409).json({ error: 'Home phone is disabled' }); return; }
    const stillLoggedIn = await prisma.androidAppAccount.findFirst({ where: { deviceId: account.homeDeviceId,
      username: account.username.toLowerCase(), androidUserId: account.androidUserId ?? 0, missingSince: null } });
    if (!stillLoggedIn) {
      res.status(409).json({ error: `@${account.username} is no longer logged in on ${account.homeDevice.name} (last scan). Log it in on a phone, scan that phone and map it.` }); return;
    }
    const { file, sha256 } = await resolveUpload(media).catch((e) => { res.status(400).json({ error: e.message }); return { file: '', sha256: '' }; });
    if (!file) return;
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
        approvedAt: new Date(), caption, mediaPath: file, mediaSha256: sha256, idempotencyKey: key } });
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

router.get('/phone-posts/:id', async (req: Request, res: Response) => {
  try {
    const job = await prisma.androidJob.findUnique({ where: { id: String(req.params.id) },
      select: { id: true, accountId: true, deviceId: true, status: true, reason: true, result: true, createdAt: true, startedAt: true, finishedAt: true, publishBoundaryAt: true } });
    if (!job) { res.status(404).json({ error: 'Phone post not found' }); return; }
    res.json({ job });
  } catch (error) { err(res, error, 500); }
});

export default router;
