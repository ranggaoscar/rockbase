/**
 * Agent control plane for social operations.
 *
 * Mounted next to the existing shadow-campaign routes at /internal/hermes and
 * protected by the same bearer-token boundary (authenticateHermesInternal),
 * entirely separate from dashboard JWT access.
 *
 * Endpoints are documented in docs/AGENT_API.md.
 */
import { Router, Request, Response } from 'express';
import { PrismaClient } from '@prisma/client';
import { Queue } from 'bullmq';
import { authenticateHermesInternal } from '../middleware/hermesAuth';
import { automationGuard } from '../middleware/automation';
import { sessionHealthService } from '../services/SessionHealthService';
import { browserManager } from '../services/BrowserManager';
import {
  DurableIdempotencyService,
  IdempotencyConflictError,
  IdempotencyValidationError,
} from '../services/DurableIdempotencyService';
import { canonicalRequestHash } from '../utils/canonicalRequestHash';
import {
  getOnboardingSummary,
  listOnboarding,
  parseOnboardingListQuery,
  selectVerificationCandidates,
} from '../services/AccountOnboardingService';
import { createVerificationBatch, redisBatchStore } from '../services/VerificationBatchService';
import { postingCapacityGuard } from '../services/PostingCapacityGuard';
import {
  HERMES_AGENT_MAX_ACCOUNTS_PER_SUBMIT,
  HERMES_AGENT_SUBMIT_SCOPE,
  HermesAgentValidationError,
  accountQueryWhere,
  agentSubmitRequestHash,
  buildAgentCapacity,
  buildAgentSubmitInput,
  getAgentPost,
  hermesAgentAccountView,
  listAgentPosts,
  parseAccountsQuery,
  submitAgentPosts,
} from '../services/HermesAgentService';

const router = Router();
const prisma = new PrismaClient();
const durableIdempotency = new DurableIdempotencyService(prisma);

let agentQueue: Queue | null = null;
try {
  agentQueue = new Queue('automationQueue', {
    connection: {
      host: process.env.REDIS_HOST || '127.0.0.1',
      port: parseInt(process.env.REDIS_PORT || '6379'),
    },
  });
} catch {
  console.warn('[hermesAgentRoutes] Redis not available — queue counts and submissions will report unavailable');
  agentQueue = null;
}

const ACCOUNT_SELECT = {
  id: true,
  username: true,
  platform: true,
  status: true,
  brandTag: true,
  warmingDay: true,
  lastActive: true,
  sessionHealth: true,
  sessionHealthReason: true,
  sessionHealthCheckedAt: true,
  cookies: true,
  createdAt: true,
} as const;

function validationResponse(res: Response, error: unknown): boolean {
  if (error instanceof HermesAgentValidationError) {
    res.status(400).json({ error: 'VALIDATION_ERROR', message: error.message });
    return true;
  }
  if (error instanceof IdempotencyConflictError) {
    res.status(409).json({ error: error.message });
    return true;
  }
  if (error instanceof IdempotencyValidationError) {
    res.status(400).json({ error: error.message });
    return true;
  }
  return false;
}

router.use(authenticateHermesInternal);

// ── GET /internal/hermes/accounts — paged, safe account inventory ─────────
router.get('/accounts', async (req: Request, res: Response) => {
  try {
    const query = parseAccountsQuery(req.query as Record<string, unknown>);
    const where = accountQueryWhere(query);
    const [total, rows] = await Promise.all([
      prisma.socialAccount.count({ where }),
      prisma.socialAccount.findMany({
        where,
        select: ACCOUNT_SELECT,
        orderBy: [{ createdAt: 'desc' }],
        skip: query.offset,
        take: query.limit,
      }),
    ]);
    res.json({
      accounts: rows.map(hermesAgentAccountView),
      page: {
        limit: query.limit,
        offset: query.offset,
        total,
        hasMore: query.offset + rows.length < total,
      },
      generatedAt: new Date().toISOString(),
    });
  } catch (error) {
    if (validationResponse(res, error)) return;
    console.error('[HermesAgent] accounts list error:', error);
    res.status(500).json({ error: 'Failed to list accounts' });
  }
});

// ── GET /internal/hermes/accounts/:id ─────────────────────────────────────
router.get('/accounts/:id', async (req: Request, res: Response) => {
  try {
    const account = await prisma.socialAccount.findUnique({
      where: { id: String(req.params.id) },
      select: ACCOUNT_SELECT,
    });
    if (!account) {
      res.status(404).json({ error: 'Account not found' });
      return;
    }
    res.json({ account: hermesAgentAccountView(account) });
  } catch (error) {
    console.error('[HermesAgent] account detail error:', error);
    res.status(500).json({ error: 'Failed to read account' });
  }
});

// ── GET /internal/hermes/capacity — honest runtime + inventory capacity ───
router.get('/capacity', async (_req: Request, res: Response) => {
  try {
    const capacity = await buildAgentCapacity({
      queue: agentQueue,
      browserMetrics: browserManager.getMetrics(),
      usedTodayProbe: () => postingCapacityGuard.usedToday(),
    });
    res.json(capacity);
  } catch (error) {
    console.error('[HermesAgent] capacity error:', error);
    res.status(500).json({ error: 'Failed to read capacity' });
  }
});

// ── GET /internal/hermes/posts — recent submissions ──────────────────────
router.get('/posts', async (req: Request, res: Response) => {
  try {
    const limit = Math.min(Math.max(Number(req.query.limit ?? 25) || 25, 1), 100);
    const offset = Math.max(Number(req.query.offset ?? 0) || 0, 0);
    const status = typeof req.query.status === 'string' ? req.query.status.trim() : '';
    const accountId = typeof req.query.accountId === 'string' ? req.query.accountId.trim() : '';
    const { posts, total } = await listAgentPosts({
      status: status || undefined,
      accountId: accountId || undefined,
      limit,
      offset,
    });
    res.json({
      posts,
      page: { limit, offset, total, hasMore: offset + posts.length < total },
      generatedAt: new Date().toISOString(),
    });
  } catch (error) {
    console.error('[HermesAgent] posts list error:', error);
    res.status(500).json({ error: 'Failed to list posts' });
  }
});

// ── GET /internal/hermes/posts/:id — one submission + per-account results ─
router.get('/posts/:id', async (req: Request, res: Response) => {
  try {
    const post = await getAgentPost(String(req.params.id));
    if (!post) {
      res.status(404).json({ error: 'Post not found' });
      return;
    }
    res.json({ post });
  } catch (error) {
    console.error('[HermesAgent] post detail error:', error);
    res.status(500).json({ error: 'Failed to read post' });
  }
});

// ── GET /internal/hermes/onboarding — where the fleet stands ─────────────
router.get('/onboarding', async (_req: Request, res: Response) => {
  try {
    res.json(await getOnboardingSummary());
  } catch (error) {
    console.error('[HermesAgent] onboarding summary error:', error);
    res.status(500).json({ error: 'Failed to read onboarding summary' });
  }
});

router.get('/onboarding/accounts', async (req: Request, res: Response) => {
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
  } catch (error) {
    const message = (error as Error).message;
    if (/platform must|state must|limit must|offset must/.test(message)) {
      res.status(400).json({ error: 'VALIDATION_ERROR', message });
      return;
    }
    console.error('[HermesAgent] onboarding list error:', error);
    res.status(500).json({ error: 'Failed to list onboarding accounts' });
  }
});

// ── POST /internal/hermes/sessions/verify-batch — queued verification ────
// Declared before /sessions/:id/verify so "verify-batch" is not read as an id.
router.post('/sessions/verify-batch', automationGuard, async (req: Request, res: Response) => {
  try {
    const body = (req.body ?? {}) as Record<string, unknown>;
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
      : `agent:${new Date().toISOString()}`;
    const batch = await createVerificationBatch(selection.accountIds, label);
    if (!batch.queued) {
      res.status(503).json({
        error: 'QUEUE_UNAVAILABLE',
        message: 'Redis queue is unavailable; verification was not queued.',
      });
      return;
    }
    res.status(202).json({ ...batch, skipped: selection.skipped });
  } catch (error) {
    const message = (error as Error).message;
    if (/platform must/.test(message)) {
      res.status(400).json({ error: 'VALIDATION_ERROR', message });
      return;
    }
    console.error('[HermesAgent] verification batch create error:', error);
    res.status(500).json({ error: 'Failed to queue verification batch' });
  }
});

router.get('/sessions/verify-batch/:id', async (req: Request, res: Response) => {
  try {
    const batch = await redisBatchStore.read(String(req.params.id));
    if (!batch) {
      res.status(404).json({ error: 'Verification batch not found' });
      return;
    }
    res.json({ batch });
  } catch (error) {
    console.error('[HermesAgent] verification batch read error:', error);
    res.status(503).json({
      error: 'QUEUE_UNAVAILABLE',
      message: 'Verification progress is unavailable while Redis is down.',
    });
  }
});

// ── POST /internal/hermes/sessions/:id/verify — verify one session ────────
router.post('/sessions/:id/verify', automationGuard, async (req: Request, res: Response) => {
  const accountId = String(req.params.id);
  try {
    const account = await prisma.socialAccount.findUnique({
      where: { id: accountId },
      select: { id: true, username: true, platform: true, cookies: true, sessionHealth: true },
    });
    if (!account) {
      res.status(404).json({ error: 'Account not found' });
      return;
    }
    if (!account.cookies) {
      res.status(409).json({
        error: 'NO_SESSION',
        message: 'Account has no saved session yet — onboarding must complete first.',
        accountId,
        username: account.username,
      });
      return;
    }
    const result = await sessionHealthService.checkAccount(accountId);
    res.json({
      accountId: account.id,
      username: account.username,
      platform: account.platform,
      previousHealth: account.sessionHealth ?? 'UNKNOWN',
      health: result.health,
      reason: result.reason,
      checkedAt: result.checkedAt,
    });
  } catch (error) {
    console.error('[HermesAgent] session verify error:', error);
    res.status(500).json({ error: 'Failed to verify session', details: (error as Error).message });
  }
});

// ── POST /internal/hermes/posts — submit posts (idempotent) ───────────────
router.post('/posts', automationGuard, async (req: Request, res: Response) => {
  try {
    const input = buildAgentSubmitInput((req.body ?? {}) as Record<string, unknown>);
    const idempotencyKey = req.header('Idempotency-Key')?.trim();
    let acquired = false;

    if (idempotencyKey) {
      const begun = await durableIdempotency.beginOperation({
        scope: HERMES_AGENT_SUBMIT_SCOPE,
        key: idempotencyKey,
        requestHash: canonicalRequestHash(agentSubmitRequestHash(input)),
        metadata: { source: 'hermes-agent' },
      });
      if (!begun.acquired) {
        res.status(200).json({
          idempotent: true,
          message: 'This submission already exists; no new jobs were queued.',
          operation: begun.operation,
        });
        return;
      }
      acquired = true;
    }

    try {
      const result = await submitAgentPosts(input, { queue: agentQueue, idempotencySeed: idempotencyKey });
      if (idempotencyKey && acquired) {
        await durableIdempotency.markCompleted(HERMES_AGENT_SUBMIT_SCOPE, idempotencyKey, {
          resourceType: 'post-submission',
          ...(result.submissions[0]?.postId ? { resourceId: result.submissions[0].postId } : {}),
          resultReference: {
            postIds: result.submissions.map((submission) => submission.postId),
            skippedCount: result.skippedCount,
            duplicateSkippedCount: result.duplicateSkippedCount,
          },
        });
      }
      res.status(202).json({
        idempotent: false,
        message: result.redisAvailable
          ? `Queued ${result.submissions.length} posts.`
          : `Persisted ${result.submissions.length} posts without a queue (Redis unavailable) — execution not started.`,
        ...result,
        limits: { maxAccountsPerSubmit: HERMES_AGENT_MAX_ACCOUNTS_PER_SUBMIT },
      });
    } catch (error) {
      if (idempotencyKey && acquired) {
        await durableIdempotency
          .markUnknown(HERMES_AGENT_SUBMIT_SCOPE, idempotencyKey, 'SUBMISSION_OUTCOME_UNCERTAIN')
          .catch(() => {});
      }
      throw error;
    }
  } catch (error) {
    if (validationResponse(res, error)) return;
    console.error('[HermesAgent] submit error:', error);
    res.status(500).json({ error: 'Failed to queue posts', details: (error as Error).message });
  }
});

export default router;
