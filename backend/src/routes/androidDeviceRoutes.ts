import { Router, Response } from 'express';
import { Prisma, PrismaClient } from '@prisma/client';
import { AuthRequest, requireRole } from '../middleware/auth';
import { getRockBaseMode } from '../middleware/runtimeMode';
import { androidDevices, androidMaxConcurrent } from '../services/AndroidDeviceService';
import { androidRuntime } from '../services/AndroidRuntimeService';
import { AndroidDeviceLeaseService } from '../services/AndroidDeviceLeaseService';
import { PhysicalDeviceService } from '../services/PhysicalDeviceService';
import { AccountScanService } from '../services/AccountScanService';
import { AccountMappingService } from '../services/AccountMappingService';
import { campaignMonitor, controlCampaign, retryPhonePost, validCampaignKey } from '../services/PhoneCampaignService';
import { phoneScreenOff } from '../services/PhoneScreenOff';
import { scrcpyMirror } from '../services/ScrcpyMirrorService';

const router = Router();
const prisma = new PrismaClient();
const leases = new AndroidDeviceLeaseService(prisma);
const phones = new PhysicalDeviceService(prisma);
const scans = AccountScanService.shared(prisma);
const mapping = new AccountMappingService(prisma);
router.use((_req, res, next) => {
  if (getRockBaseMode() !== 'local' || process.platform !== 'win32') {
    res.status(501).json({ error: 'Android Farm requires Windows Local Mode' });
    return;
  }
  next();
});
router.use(requireRole(['Admin']));

function failure(res: Response, error: unknown) {
  if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002') {
    res.status(409).json({ error: 'Device name or AVD already registered' });
  } else if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2025') {
    res.status(404).json({ error: 'Device not found' });
  } else {
    res.status(409).json({ error: error instanceof Error ? error.message : 'Android operation failed' });
  }
}

router.get('/campaigns', async (req, res) => {
  const key = req.query.key;
  if (key !== undefined && !validCampaignKey(key)) { res.status(400).json({ error: 'Invalid batch key' }); return; }
  try {
    const view = await campaignMonitor(prisma, key);
    if (key && !view.selected) { res.status(404).json({ error: 'Batch not found' }); return; }
    res.json(view);
  } catch (error) { failure(res, error); }
});

for (const action of ['pause', 'resume'] as const) {
  router.post(`/campaigns/:key/${action}`, async (req, res) => {
    const key = req.params.key;
    if (!validCampaignKey(key) || !req.is('application/json') || req.body?.confirm !== action
        || (action === 'resume' && typeof req.body?.revision !== 'string')) {
      res.status(400).json({ error: 'Invalid campaign confirmation' }); return;
    }
    try {
      const applied = await controlCampaign(prisma, `agent-batch:${key}`, action, req.body.revision);
      if (!applied) { res.status(409).json({ error: 'Status berubah. Periksa lagi sebelum melanjutkan.' }); return; }
      const view = await campaignMonitor(prisma, key);
      if (!view.selected) { res.status(404).json({ error: 'Batch not found' }); return; }
      res.json(view);
    } catch (error) { failure(res, error); }
  });
}

// Operator retry for a post that stopped without crossing Share. The server re-checks the day's
// guard rails (Share once, kept draft, work in flight, retry cap) before queueing anything.
router.post('/campaigns/:key/retry/:jobId', async (req, res) => {
  const key = req.params.key;
  if (!validCampaignKey(key) || !req.is('application/json') || req.body?.confirm !== 'retry') {
    res.status(400).json({ error: 'Invalid retry confirmation' }); return;
  }
  try {
    const job = await prisma.androidJob.findUnique({ where: { id: req.params.jobId }, select: { batchId: true, type: true } });
    if (!job || job.batchId !== `agent-batch:${key}` || job.type !== 'ANDROID_IMAGE_POST') {
      res.status(404).json({ error: 'Post not found in this campaign' }); return;
    }
    const result = await retryPhonePost(prisma, req.params.jobId);
    res.status(result.code).json(result.body);
  } catch (error) { failure(res, error); }
});

router.get('/tooling', async (_req, res) => {
  const tooling = await androidRuntime.tooling();
  const avds = tooling.emulator ? await androidRuntime.listAvds().catch(() => []) : [];
  res.json({ ...tooling, avds, maxConcurrent: androidMaxConcurrent() });
});
// Physical phones on USB: discovery is read-only; registration writes the identity marker on the phone.
router.get('/physical/discover', async (_req, res) => {
  try { res.json({ phones: await phones.discover() }); } catch (error) { failure(res, error); }
});
router.post('/physical', async (req: AuthRequest, res: Response) => {
  try { res.status(201).json({ device: await phones.register(req.body || {}) }); } catch (error) { failure(res, error); }
});
// Phone came back with a different/missing identity marker (other PC, factory reset): operator reconnect.
router.post('/:id/reconnect-identity', async (req: AuthRequest, res: Response) => {
  try { res.json({ device: await phones.reconnectIdentity(String(req.params.id)) }); } catch (error) { failure(res, error); }
});
// Account inventory per phone: read-only scan of every Instagram app slot (main + dual app).
router.post('/:id/scan-accounts', async (req: AuthRequest, res: Response) => {
  try { res.status(202).json({ scan: await scans.start(String(req.params.id), `operator:${req.user?.id || 'local'}`) }); } catch (error) { failure(res, error); }
});
router.get('/:id/accounts', async (req: AuthRequest, res: Response) => {
  try {
    const id = String(req.params.id);
    res.json({ ...(await scans.inventory(id)), scan: scans.status(id) });
  } catch (error) { failure(res, error); }
});
// Map scanned accounts to RockBase: { usernames: [...] } or { all: true }. Unmap returns them to the browser path.
router.post('/:id/accounts/map', async (req: AuthRequest, res: Response) => {
  try {
    const body = req.body || {};
    const usernames = body.all === true ? 'all' : Array.isArray(body.usernames) ? body.usernames.slice(0, 200) : null;
    if (!usernames || (Array.isArray(usernames) && !usernames.length)) { res.status(400).json({ error: 'usernames[] or all:true required' }); return; }
    res.json({ outcomes: await mapping.map(String(req.params.id), usernames, `operator:${req.user?.id || 'local'}`, { move: body.move === true,
      ...(body.platform !== undefined ? { platform: String(body.platform) } : {}) }) });
  } catch (error) { failure(res, error); }
});
router.post('/:id/accounts/unmap', async (req: AuthRequest, res: Response) => {
  try {
    const usernames = Array.isArray(req.body?.usernames) ? req.body.usernames.slice(0, 200) : [];
    if (!usernames.length) { res.status(400).json({ error: 'usernames[] required' }); return; }
    res.json({ outcomes: await mapping.unmap(String(req.params.id), usernames, `operator:${req.user?.id || 'local'}`,
      req.body?.platform !== undefined ? { platform: String(req.body.platform) } : {}) });
  } catch (error) { failure(res, error); }
});
router.get('/mirror/status', (_req, res) => { res.json({ sessions: scrcpyMirror.status() }); });

router.get('/', async (_req, res) => {
  try {
    const devices = await androidDevices.list();
    const queued = await prisma.androidJob.groupBy({ by: ['deviceId'], where: { status: 'QUEUED' }, _count: { id: true } });
    const counts = new Map(queued.map(item => [item.deviceId, item._count.id]));
    // Emulator boot budget only; plugged-in phones are listed separately and never use these slots.
    const running = await androidRuntime.connected().then((serials) => serials.filter((s) => /^emulator-\d+$/.test(s))).catch(() => null);
    res.json({ devices: await Promise.all(devices.map(async device => ({ ...device, screenOff: await phoneScreenOff.enabled(device), queueCount: counts.get(device.id) || 0,
      lease: device.leaseOwner ? { ownerId: device.leaseOwner, jobId: device.leaseJobId, expiresAt: device.leaseExpiresAt } : null }))),
      running: running?.length ?? null, maxConcurrent: androidMaxConcurrent() });
  } catch (error) { failure(res, error); }
});
router.post('/', async (req: AuthRequest, res: Response) => {
  try { res.status(201).json({ device: await androidDevices.register(req.body || {}) }); } catch (error) { failure(res, error); }
});
for (const action of ['start', 'stop', 'restart', 'health'] as const) {
  router.post('/:id/' + action, async (req: AuthRequest, res: Response) => {
    try {
      const id = String(req.params.id);
      const device = action === 'health' ? await androidDevices.refresh(id, true, req.body?.logoutHold) : await androidDevices[action](id);
      res.json({ device });
    } catch (error) { failure(res, error); }
  });
}
router.get('/:id/screenshot', async (req: AuthRequest, res: Response) => {
  try {
    const image = await androidDevices.screenshot(String(req.params.id));
    res.setHeader('Content-Type', 'image/png');
    res.setHeader('Cache-Control', 'no-store');
    res.send(image);
  } catch (error) { failure(res, error); }
});

router.post('/:id/screen-off', async (req: AuthRequest, res: Response) => {
  const id = String(req.params.id);
  const enabled = req.body?.enabled;
  if (!req.is('application/json') || typeof enabled !== 'boolean') {
    res.status(400).json({ error: 'Pilih aktif atau nonaktif.' }); return;
  }
  try {
    const device = await prisma.androidDevice.findUnique({ where: { id } });
    if (!device) { res.status(404).json({ error: 'HP tidak ditemukan.' }); return; }
    if (device.kind !== 'PHYSICAL' || !device.persistentMarker || (enabled && device.status !== 'READY')) {
      res.status(409).json({ error: 'Sambungkan HP terdaftar dan pastikan statusnya Siap.' }); return;
    }
    const lease = await leases.acquire(id, `operator:screen-off:${req.user?.id || 'local'}`);
    if (!lease) { res.status(409).json({ error: 'HP sedang digunakan atau perlu diperiksa.' }); return; }
    try {
      await lease.assertOwner();
      const current = await prisma.androidDevice.findUniqueOrThrow({ where: { id } });
      if (current.persistentMarker !== device.persistentMarker || (enabled && current.status !== 'READY')) {
        throw new Error('Kondisi HP berubah. Cek ulang.');
      }
      await phoneScreenOff.configure(current, enabled, () => lease.assertOwner());
      res.json({ screenOff: await phoneScreenOff.enabled(current) });
    } finally { await lease.release(); }
  } catch (error) { failure(res, error); }
});

router.post('/:id/control', async (req: AuthRequest, res: Response) => {
  const id = String(req.params.id);
  try {
    const device = await prisma.androidDevice.findUnique({ where: { id } });
    if (!device) { res.status(404).json({ error: 'Device not found' }); return; }
    if (!device.enabled || device.status !== 'READY') { res.status(409).json({ error: 'Device must be enabled and READY for operator control' }); return; }
    const lease = await leases.acquire(id, `operator:${req.user?.id || 'local'}`);
    if (!lease) { res.status(409).json({ error: 'Device is leased by a job or needs operator attention' }); return; }
    try {
      const serial = await androidRuntime.resolveSerial(device.avdName);
      if (!serial || !await androidRuntime.health(serial)) throw new Error('Device is not booted and responsive');
      await lease.assertOwner();
      await androidRuntime.control(serial, req.body || {});
      await prisma.androidDevice.updateMany({ where: { id, leaseOwner: lease.ownerId }, data: { idleSince: new Date() } });
      res.json({ success: true });
    } finally { await lease.release(); }
  } catch (error) { failure(res, error); }
});

export default router;
