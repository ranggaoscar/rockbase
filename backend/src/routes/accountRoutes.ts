import { Router, Response } from 'express';
import { PrismaClient } from '@prisma/client';
import { authenticateToken, AuthRequest } from '../middleware/auth';
import { noStore, requireSecretAdmin, requireAccountWorkspace, ownsAccountWorkspace, requireLocalSecretOrigin } from '../middleware/secretAccess';
import { automationGuard } from '../middleware/automation';
import { encrypt, decrypt } from '../utils/encryption';
import multer from 'multer';
import { parse } from 'csv-parse';
import * as fs from 'fs';
import { sessionHealthService } from '../services/SessionHealthService';
import { accountPublicPayload, accountPublicSelect, normalizeAccountInput, normalizeImportedCookies } from '../utils/accountPayload';
import {
  importCookieBundle,
  getOnboardingSummary,
  listOnboarding,
  parseOnboardingListQuery,
  selectVerificationCandidates,
} from '../services/AccountOnboardingService';
import { createVerificationBatch, redisBatchStore } from '../services/VerificationBatchService';
import { resolveProxyAssignment, ProxyValidationError } from '../services/ProxyAssignmentService';

const router = Router();
const prisma = new PrismaClient();
const upload = multer({ dest: 'uploads/' });
const MAX_BULK_SESSION_CHECK = Math.max(1, Number(process.env.MAX_BULK_SESSION_CHECK || 3));

// All account routes require authentication
router.use((req, res, next) => {
  if (/\/(credentials|cookies)$/.test(req.path) || req.path === '/import-cookies-bulk') {
    noStore(req, res, () => requireLocalSecretOrigin(req, res, next));
  } else next();
});
router.use(authenticateToken);

// GET /api/accounts — list all accounts
router.get('/', async (req: AuthRequest, res: Response) => {
  try {
    const accounts = await prisma.socialAccount.findMany({
      where: { workspaceId: 'workspace-default' },
      select: accountPublicSelect as any,
      orderBy: { createdAt: 'desc' },
    });
    res.json({ accounts });
  } catch (err) {
    console.error('List accounts error:', err);
    res.status(500).json({ error: 'Failed to fetch accounts' });
  }
});

// GET /api/accounts/stats — summary stats for dashboard
router.get('/stats', async (req: AuthRequest, res: Response) => {
  try {
    const [total, active, warming_up, idle, error, instagram, tiktok] = await prisma.$transaction([
      prisma.socialAccount.count({ where: { workspaceId: 'workspace-default' } }),
      prisma.socialAccount.count({ where: { workspaceId: 'workspace-default', status: 'active' } }),
      prisma.socialAccount.count({ where: { workspaceId: 'workspace-default', status: 'warming_up' } }),
      prisma.socialAccount.count({ where: { workspaceId: 'workspace-default', status: 'idle' } }),
      prisma.socialAccount.count({ where: { workspaceId: 'workspace-default', status: 'error' } }),
      prisma.socialAccount.count({ where: { workspaceId: 'workspace-default', platform: 'Instagram' } }),
      prisma.socialAccount.count({ where: { workspaceId: 'workspace-default', platform: 'TikTok' } }),
    ]);
    const stats = {
      total, active, warming_up, idle, error, instagram, tiktok,
    };
    res.json(stats);
  } catch (err) {
    res.status(500).json({ error: 'Failed to fetch stats' });
  }
});

// GET /api/accounts/:id — get single account
// GET /api/accounts/session-health-summary
router.get('/session-health-summary', async (_req: AuthRequest, res: Response) => {
  try {
    const summary = await sessionHealthService.getSummary();
    res.json(summary);
  } catch (err) {
    console.error('Session health summary error:', err);
    res.status(500).json({ error: 'Failed to fetch session health summary' });
  }
});

// POST /api/accounts/check-session-bulk
router.post('/check-session-bulk', automationGuard, async (req: AuthRequest, res: Response) => {
  try {
    const accountIds = Array.isArray(req.body?.accountIds) ? req.body.accountIds.map(String) : [];
    if (accountIds.length === 0) {
      res.status(400).json({ error: 'accountIds is required' });
      return;
    }
    if (accountIds.length > MAX_BULK_SESSION_CHECK) {
      res.status(400).json({ error: `Bulk session check is limited to ${MAX_BULK_SESSION_CHECK} accounts` });
      return;
    }

    const results = await sessionHealthService.checkBulk(accountIds);
    res.json({ results, summary: await sessionHealthService.getSummary() });
  } catch (err: any) {
    console.error('Bulk session health check error:', err);
    res.status(500).json({ error: 'Failed to check sessions', details: err.message });
  }
});

// POST /api/accounts/check-session-all?platform=Instagram
// Checks all accounts for a given platform. Returns a streaming-style
// result array — frontend can poll status during the bulk run.
router.post('/check-session-all', automationGuard, async (req: AuthRequest, res: Response) => {
  try {
    const platform = String(req.query.platform || req.body?.platform || 'Instagram');
    const accounts = await prisma.socialAccount.findMany({
      where: { platform, status: { not: 'idle' } },
      select: { id: true },
    });
    const accountIds = accounts.map((a) => a.id);
    if (accountIds.length === 0) {
      res.json({ checked: 0, results: [], summary: await sessionHealthService.getSummary() });
      return;
    }
    if (accountIds.length > MAX_BULK_SESSION_CHECK) {
      res.status(400).json({ error: `Total ${platform} accounts (${accountIds.length}) exceeds bulk limit (${MAX_BULK_SESSION_CHECK}). Use check-session-bulk with accountIds instead.` });
      return;
    }
    const results = await sessionHealthService.checkBulk(accountIds);
    res.json({
      checked: results.length,
      results,
      summary: await sessionHealthService.getSummary(),
    });
  } catch (err: any) {
    console.error('Bulk-all session health check error:', err);
    res.status(500).json({ error: 'Failed to check sessions', details: err.message });
  }
});

// POST /api/accounts/session-sweep?force=true
// Triggers the daily health-check sweep manually. Returns the sweep result.
router.post('/session-sweep', automationGuard, async (req: AuthRequest, res: Response) => {
  try {
    const { sessionHealthScheduler } = await import('../services/SessionHealthScheduler');
    const force = req.query.force === 'true' || req.body?.force === true;
    const result = await sessionHealthScheduler.runSweep(force);
    res.json({ ...result, summary: await sessionHealthService.getSummary() });
  } catch (err: any) {
    console.error('Session sweep error:', err);
    res.status(500).json({ error: 'Failed to run session sweep', details: err.message });
  }
});

// ── Onboarding: derived state summary + paged list ───────────────────────
// Declared before /:id so "onboarding" is never treated as an account id.
router.get('/onboarding', async (_req: AuthRequest, res: Response) => {
  try {
    res.json(await getOnboardingSummary());
  } catch (err) {
    console.error('Onboarding summary error:', err);
    res.status(500).json({ error: 'Failed to read onboarding summary' });
  }
});

router.get('/onboarding/accounts', async (req: AuthRequest, res: Response) => {
  try {
    const query = parseOnboardingListQuery(req.query as Record<string, unknown>);
    const { accounts, total } = await listOnboarding(query);
    res.json({
      accounts,
      page: {
        limit: query.limit,
        offset: query.offset,
        total,
        hasMore: query.offset + accounts.length < total,
      },
    });
  } catch (err) {
    const message = (err as Error).message;
    if (/platform must|state must|limit must|offset must/.test(message)) {
      res.status(400).json({ error: message });
      return;
    }
    console.error('Onboarding list error:', err);
    res.status(500).json({ error: 'Failed to list onboarding accounts' });
  }
});

// ── Cookie bundle import ─────────────────────────────────────────────────
// One request, many accounts, per-row outcome. Login stays manual; this only
// transplants already-captured cookie jars (same operator, same or new machine).
router.post(
  '/import-cookies-bundle',
  noStore,
  requireSecretAdmin,
  requireLocalSecretOrigin,
  async (req: AuthRequest, res: Response) => {
    const bundle = req.body?.bundle ?? req.body?.accounts;
    const autoVerify = req.body?.autoVerify !== false;
    try {
      const report = await importCookieBundle(bundle, { autoVerify });
      res.json(report);
    } catch (err) {
      const message = (err as Error).message;
      if (/bundle must|bundle is limited/.test(message)) {
        res.status(400).json({ error: message });
        return;
      }
      console.error('Cookie bundle import error:', err);
      res.status(500).json({ error: 'Failed to import cookie bundle' });
    }
  },
);

// ── Verification batches (background, sequential) ────────────────────────
router.post('/verify-batch', automationGuard, async (req: AuthRequest, res: Response) => {
  try {
    const body = req.body ?? {};
    const selection = await selectVerificationCandidates({
      accountIds: Array.isArray(body.accountIds) ? body.accountIds.map(String) : undefined,
      platform: typeof body.platform === 'string' ? body.platform : undefined,
      limit: body.limit === undefined ? undefined : Number(body.limit),
    });
    if (selection.accountIds.length === 0) {
      res.status(400).json({
        error: 'NO_ELIGIBLE_ACCOUNTS',
        message: 'No accounts with a saved session are eligible for verification.',
      });
      return;
    }
    const label = typeof body.label === 'string' && body.label.trim()
      ? body.label.trim()
      : `manual:${new Date().toISOString()}`;
    const batch = await createVerificationBatch(selection.accountIds, label);
    if (!batch.queued) {
      res.status(503).json({
        error: 'QUEUE_UNAVAILABLE',
        message: 'Redis queue is unavailable; verification was not queued.',
      });
      return;
    }
    res.status(202).json({ ...batch, skipped: selection.skipped });
  } catch (err) {
    const message = (err as Error).message;
    if (/platform must/.test(message)) {
      res.status(400).json({ error: message });
      return;
    }
    console.error('Verification batch create error:', err);
    res.status(500).json({ error: 'Failed to queue verification batch' });
  }
});

router.get('/verify-batch/:id', async (req: AuthRequest, res: Response) => {
  try {
    const batch = await redisBatchStore.read(String(req.params.id));
    if (!batch) {
      res.status(404).json({ error: 'Verification batch not found' });
      return;
    }
    res.json({ batch });
  } catch (err) {
    console.error('Verification batch read error:', err);
    res.status(503).json({ error: 'QUEUE_UNAVAILABLE', message: 'Verification progress is unavailable while Redis is down.' });
  }
});

router.get('/:id', async (req: AuthRequest, res: Response) => {
  const id = String(req.params.id);
  try {
    const account = await prisma.socialAccount.findUnique({ where: { id }, select: accountPublicSelect as any });
    if (!account) { res.status(404).json({ error: 'Account not found' }); return; }
    res.json({ account: accountPublicPayload(account as any) });
  } catch (err) {
    res.status(500).json({ error: 'Failed to fetch account' });
  }
});

// GET /api/accounts/:id/credentials
router.get('/:id/credentials', noStore, requireSecretAdmin, requireAccountWorkspace(prisma), async (req: AuthRequest, res: Response) => {
  const id = String(req.params.id);
  try {
    const account = await prisma.socialAccount.findUnique({ where: { id } });
    if (!account) {
      res.status(404).json({ error: 'Account not found' });
      return;
    }

    let decryptedPassword = '';
    if (account.accountPassword) {
      try {
        decryptedPassword = decrypt(account.accountPassword);
      } catch {
        res.status(409).json({ error: 'Stored password cannot be decrypted safely' });
        return;
      }
    }

    res.json({
      username: account.username,
      email: account.email,
      password: decryptedPassword,
    });
  } catch (err) {
    res.status(500).json({ error: 'Failed to fetch account credentials' });
  }
});

// POST /api/accounts — create account
// POST /api/accounts/:id/check-session
router.post('/:id/check-session', automationGuard, async (req: AuthRequest, res: Response) => {
  const id = String(req.params.id);
  try {
    const result = await sessionHealthService.checkAccount(id);
    res.json({ result, summary: await sessionHealthService.getSummary() });
  } catch (err: any) {
    console.error('Session health check error:', err);
    res.status(500).json({ error: 'Failed to check session', details: err.message });
  }
});

router.post('/', async (req: AuthRequest, res: Response) => {
  const { username, password, platform, email, proxy, proxyId, brandTag, notes } = req.body;

  try {
    const normalized = normalizeAccountInput({ username, platform });
    // Encrypt account password if provided
    let encryptedPassword: string | undefined;
    if (password) {
      encryptedPassword = encrypt(String(password));
    }

    const data: any = {
      username: normalized.username,
      platform: normalized.platform,
      status: 'warming_up',
      warmingDay: 0,
      warmingStartDate: new Date(),
      workspaceId: 'workspace-default',
    };

    if (encryptedPassword) data.accountPassword = encryptedPassword;
    if (email) data.email = email;
    if (brandTag) data.brandTag = brandTag;
    if (notes) data.notes = notes;

    // A proxy is an account requirement, not a note. resolveProxyAssignment
    // parses/reuses/creates the Proxy row so BrowserManager actually uses it.
    const proxyAssignment = await resolveProxyAssignment(prisma as any, { proxyId, proxy });
    if (proxyAssignment.proxyId !== undefined) data.proxyId = proxyAssignment.proxyId;

    const account = await prisma.socialAccount.create({ data, select: accountPublicSelect as any });
    res.status(201).json({ account: accountPublicPayload(account as any) });
  } catch (err: any) {
    console.error('Create account error:', err);
    if (err instanceof ProxyValidationError) {
      res.status(400).json({ error: err.message });
      return;
    }
    if (/Username is required|Username is too long|Unsupported platform/.test(err.message || '')) {
      res.status(400).json({ error: err.message });
      return;
    }
    res.status(500).json({ error: 'Failed to create account' });
  }
});

// PATCH /api/accounts/:id — update account
router.patch('/:id', (req: AuthRequest, res: Response, next) => {
  if (req.body?.password) {
    noStore(req, res, () => requireSecretAdmin(req, res, () => requireAccountWorkspace(prisma)(req, res, next)));
  } else next();
}, async (req: AuthRequest, res: Response) => {
  const id = String(req.params.id);
  try {
    const { password } = req.body;
    const data: any = {};

    if (req.body.username !== undefined || req.body.platform !== undefined) {
      const existing = await prisma.socialAccount.findUnique({ where: { id }, select: { username: true, platform: true } });
      if (!existing) { res.status(404).json({ error: 'Account not found' }); return; }
      const normalized = normalizeAccountInput({
        username: req.body.username ?? existing.username,
        platform: req.body.platform ?? existing.platform,
      });
      if (req.body.username !== undefined) data.username = normalized.username;
      if (req.body.platform !== undefined) data.platform = normalized.platform;
    }
    for (const field of ['email', 'brandTag', 'notes', 'autoReplyEnabled', 'autoDmEnabled', 'replyTemplate', 'dmTemplate'] as const) {
      if (req.body[field] !== undefined) data[field] = req.body[field];
    }

    // Proxy changes go through the resolver: host:port[:user:pass] creates or
    // reuses a Proxy row, proxyId validates, null detaches.
    if (req.body.proxyId !== undefined || req.body.proxy !== undefined) {
      const assignment = await resolveProxyAssignment(prisma as any, {
        proxyId: req.body.proxyId,
        proxy: req.body.proxy,
      });
      if (assignment.proxyId !== undefined) data.proxyId = assignment.proxyId;
    }

    if (password) {
      data.accountPassword = encrypt(String(password));
    }

    const account = await prisma.socialAccount.update({ where: { id }, data, select: accountPublicSelect as any });
    res.json({ account: accountPublicPayload(account as any) });
  } catch (err: any) {
    console.error('Update account error:', err);
    if (err instanceof ProxyValidationError) {
      res.status(400).json({ error: err.message });
      return;
    }
    if (/Username is required|Username is too long|Unsupported platform/.test(err.message || '')) {
      res.status(400).json({ error: err.message });
      return;
    }
    res.status(500).json({ error: 'Failed to update account' });
  }
});

// DELETE /api/accounts/:id
router.delete('/:id', async (req: AuthRequest, res: Response) => {
  const id = String(req.params.id);
  try {
    await prisma.socialAccount.delete({ where: { id } });
    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ error: 'Failed to delete account' });
  }
});

// POST /api/accounts/:id/start-session
router.post('/:id/start-session', automationGuard, async (req: AuthRequest, res: Response) => {
  const id = String(req.params.id);
  try {
    await prisma.socialAccount.update({
      where: { id },
      data: { status: 'active', lastActive: new Date() },
    });
    res.json({ success: true, message: 'Session started' });
  } catch (err) {
    res.status(500).json({ error: 'Failed to start session' });
  }
});

// POST /api/accounts/import — bulk import from CSV
router.post('/import', upload.single('file'), async (req: AuthRequest, res: Response) => {
  if (!req.file) {
    res.status(400).json({ error: 'No CSV file provided' });
    return;
  }

  const results: any[] = [];
  const errors: string[] = [];
  let successCount = 0;
  let rowNumber = 0;

  try {
    const fileContent = fs.readFileSync(req.file.path);
    const parser = parse(fileContent, {
      columns: true,
      skip_empty_lines: true,
      trim: true,
    });

    for await (const row of parser) {
      rowNumber++;
      results.push(row);

      try {
        const { username, email, password, platform, brandTag, proxy, proxyId } = row;
        
        if (!username || !platform) {
          errors.push(`Row ${rowNumber}: Username and Platform are required`);
          continue;
        }

        let encryptedPassword: string | undefined;
        if (password) {
          encryptedPassword = encrypt(String(password));
        }

        const normalized = normalizeAccountInput({ username, platform });
        // Optional proxy column: "host:port" or "host:port:user:pass".
        const proxyAssignment = await resolveProxyAssignment(prisma as any, {
          proxyId: proxyId || undefined,
          proxy: proxy || undefined,
        });

        await prisma.socialAccount.create({
          data: {
            username: normalized.username,
            platform: normalized.platform,
            email: email || null,
            accountPassword: encryptedPassword || null,
            brandTag: brandTag || null,
            status: 'warming_up',
            warmingDay: 0,
            warmingStartDate: new Date(),
            workspaceId: 'workspace-default',
            ...(proxyAssignment.proxyId !== undefined ? { proxyId: proxyAssignment.proxyId } : {}),
          }
        });
        successCount++;
      } catch (err: any) {
        errors.push(`Row ${rowNumber} (${row.username || 'unknown'}): ${err.message}`);
      }
    }

    res.json({
      message: `Import complete: ${successCount} success, ${errors.length} failed.`,
      successCount,
      errorCount: errors.length,
      errors: errors.slice(0, 50), // Cap errors list
    });

  } catch (err: any) {
    console.error('Import error:', err);
    res.status(500).json({ error: 'Failed to process CSV file', details: err.message });
  } finally {
    fs.unlink(req.file.path, () => {});
  }
});

// POST /api/accounts/:id/stop-session

// POST /api/accounts/:id/stop-session
router.post('/:id/stop-session', async (req: AuthRequest, res: Response) => {
  const id = String(req.params.id);
  try {
    await prisma.socialAccount.update({
      where: { id },
      data: { status: 'idle' },
    });
    res.json({ success: true, message: 'Session stopped' });
  } catch (err) {
    res.status(500).json({ error: 'Failed to stop session' });
  }
});

// ── Cookie Paste ─────────────────────────────────────────────────────────────
// POST /api/accounts/:id/cookies — import cookies for an account (no Playwright needed)
router.post('/:id/cookies', noStore, requireSecretAdmin, requireAccountWorkspace(prisma), async (req: AuthRequest, res: Response) => {
  const id = String(req.params.id);
  const { cookies } = req.body;

  if (!cookies) {
    res.status(400).json({ error: 'cookies is required' });
    return;
  }

  try {
    const normalized = normalizeImportedCookies(cookies);

    // Encrypt cookies before storing
    const encrypted = encrypt(normalized.serialized);

    await prisma.socialAccount.update({
      where: { id },
      data: {
        cookies: encrypted,
        sessionHealth: 'UNKNOWN',
        sessionHealthReason: `Imported ${normalized.cookieCount} cookies; verification required`,
        sessionHealthCheckedAt: null,
        status: 'warming_up',
      },
    });

    res.json({
      success: true,
      message: 'Cookies imported securely. Run Check Session before automation.',
      requiresVerification: true,
      cookieCount: normalized.cookieCount,
    });
  } catch (err: any) {
    console.error('Cookie import error:', err);
    const status = /Cookies must|Cookie \d+|limited to 250/.test(err.message || '') ? 400 : 500;
    res.status(status).json({ error: status === 400 ? err.message : 'Failed to import cookies' });
  }
});

// POST /api/accounts/import-cookies-bulk — bulk import cookies via JSON
router.post('/import-cookies-bulk', noStore, requireSecretAdmin, async (req: AuthRequest, res: Response) => {
  const { accounts } = req.body;

  if (!Array.isArray(accounts) || accounts.length === 0) {
    res.status(400).json({ error: 'accounts array is required' });
    return;
  }

  let successCount = 0;
  const errors: { username?: string; error: string }[] = [];

  for (const entry of accounts) {
    try {
      const account = await prisma.socialAccount.findFirst({
        where: {
          OR: [
            { id: entry.id || '' },
            { username: entry.username || '' },
          ],
        },
      });

      if (!account || !await ownsAccountWorkspace(req, prisma, account.id)) {
        errors.push({ username: entry.username || entry.id, error: 'Account not found in authorized workspace' });
        continue;
      }

      if (!entry.cookies) {
        errors.push({ username: account.username, error: 'No cookies provided' });
        continue;
      }

      const normalized = normalizeImportedCookies(entry.cookies);
      const encrypted = encrypt(normalized.serialized);

      await prisma.socialAccount.update({
        where: { id: account.id },
        data: {
          cookies: encrypted,
          sessionHealth: 'UNKNOWN',
          sessionHealthReason: `Imported ${normalized.cookieCount} cookies; verification required`,
          sessionHealthCheckedAt: null,
          status: 'warming_up',
        },
      });

      successCount++;
    } catch (err: any) {
      errors.push({ username: entry.username || entry.id, error: err.message });
    }
  }

  res.json({
    success: successCount > 0,
    message: `Bulk import complete: ${successCount} success, ${errors.length} failed.`,
    successCount,
    errorCount: errors.length,
    errors: errors.slice(0, 50),
  });
});

// GET /api/accounts/:id/cookies — export cookies (for backup / export)
router.get('/:id/cookies', noStore, requireSecretAdmin, requireAccountWorkspace(prisma), async (req: AuthRequest, res: Response) => {
  const id = String(req.params.id);
  try {
    const account = await prisma.socialAccount.findUnique({ where: { id } });
    if (!account) {
      res.status(404).json({ error: 'Account not found' });
      return;
    }

    if (!account.cookies) {
      res.status(404).json({ error: 'No cookies stored for this account' });
      return;
    }

    let decrypted: string;
    try {
      decrypted = decrypt(account.cookies);
    } catch {
      res.status(409).json({ error: 'Stored cookies cannot be decrypted safely' });
      return;
    }

    // Try to parse as JSON for pretty display
    try {
      const parsed = JSON.parse(decrypted);
      res.json({ success: true, cookies: parsed });
    } catch {
      res.json({ success: true, cookies: decrypted });
    }
  } catch (err: any) {
    console.error('Cookie export error:', err);
    res.status(500).json({ error: 'Failed to export cookies' });
  }
});

export default router;
