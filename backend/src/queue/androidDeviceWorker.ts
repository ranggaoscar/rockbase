import { DelayedError, Queue, Worker } from 'bullmq';
import { PrismaClient } from '@prisma/client';
import { getRockBaseMode } from '../middleware/runtimeMode';
import { androidScheduler } from '../services/AndroidScheduler';
import { autoBatchTick } from '../services/PhoneAutoBatchService';
import { androidMaxConcurrent } from '../services/AndroidDeviceService';
import { reconcilePending, reconcileState } from '../services/instagram/PublishReconcile';
import { logger } from '../services/logger';

const connection = { host: process.env.REDIS_HOST || '127.0.0.1', port: parseInt(process.env.REDIS_PORT || '6379', 10) };
export const androidQueue = new Queue<{ jobId: string }>('androidDeviceQueue', { connection });
const prisma = new PrismaClient();

export async function enqueueAndroidJob(jobId: string, delay = 0) {
  return androidQueue.add('android-smoke', { jobId }, {
    // Admission and recovery can race. Deduplicate only unfinished deliveries, not retained history.
    deduplication: { id: `android-${jobId}` },
    delay, removeOnComplete: 100, removeOnFail: 100, attempts: 2, backoff: { type: 'fixed', delay: 5000 },
  });
}

let worker: Worker<{ jobId: string }> | null = null;
let sweep: NodeJS.Timeout | null = null;

export async function androidOrchestrationHealth() {
  const redis = await androidQueue.client.then(client => client.ping()).then(value => value === 'PONG').catch(() => false);
  const workerHealthy = Boolean(worker?.isRunning());
  const lastSweepAt = deliveries.successAt && devices.successAt ? Math.min(deliveries.successAt, devices.successAt) : null;
  const lastSweepError = deliveries.error ?? devices.error;
  const schedulerHealthy = Boolean(sweep && lastSweepAt && Date.now() - lastSweepAt < 90_000 && !lastSweepError);
  return { healthy: redis && workerHealthy && schedulerHealthy, redis, workerHealthy, schedulerHealthy, lastSweepAt, lastSweepError,
    publishApprovalEnabled: process.env.ANDROID_PUBLISH_APPROVED === 'true' };
}
export function startAndroidQueueWorker() {
  if (getRockBaseMode() !== 'local' || process.platform !== 'win32' || worker) return;
  worker = new Worker<{ jobId: string }>('androidDeviceQueue', async (job, token) => {
    const outcome = await androidScheduler.run(job.data.jobId);
    if (outcome.status === 'WAITING') {
      // Paced posts can wait hours; sleep until their moment instead of polling every 5 s (capped so
      // an operator change — new phone, cancelled job — is picked up within ten minutes).
      const until = outcome.retryAt ? outcome.retryAt.getTime() - Date.now() : 0;
      await job.moveToDelayed(Date.now() + Math.min(Math.max(until, 5000), 10 * 60_000), token);
      throw new DelayedError();
    }
    return outcome;
  }, { connection, concurrency: Math.max(2, androidMaxConcurrent() + 1), lockDuration: 5 * 60_000, maxStalledCount: 1 });
  worker.on('failed', (job, error) => logger.error('Android queue delivery failed', { jobId: job?.data.jobId, error: error.message }));
  worker.on('error', (error) => logger.error('Android queue error', { error: error.message }));
  // Never overlap the same sweep, but a slow ADB inspection must not block the next
  // delivery repair. Health reports the older of the two successful passes.
  const tick = (startup = false) => {
    runSweep(deliveries, recoverDeliveries);
    runSweep(devices, () => maintainDevices(startup));
  };
  sweep = setInterval(tick, 30_000);
  sweep.unref?.();
  tick(true);
}

type SweepState = { running: Promise<void> | null; successAt: number | null; error: string | null };
const deliveries: SweepState = { running: null, successAt: null, error: null };
const devices: SweepState = { running: null, successAt: null, error: null };

function runSweep(state: SweepState, task: () => Promise<void>) {
  if (state.running) return;
  state.running = task().then(() => {
    state.successAt = Date.now();
    state.error = null;
  }).catch(error => {
    state.error = String(error);
    logger.error('Android scheduler sweep failed', { error: state.error });
  }).finally(() => { state.running = null; });
}

async function maintainDevices(startup: boolean) {
  const recovered = await androidScheduler.reconcile();
  const shutdowns = startup ? 0 : await androidScheduler.sweepIdle();
  // Keep the queues full on its own: without this every gap between hand-made batches was idle
  // phone time (measured 18 Dec: 10.2 phone-hours idle, all of it an empty queue).
  const planned = await autoBatchTick(prisma).catch((error: unknown) => {
    logger.error('Phone auto batch failed', { error: error instanceof Error ? error.message : String(error) });
    return null;
  });
  if (recovered || shutdowns) logger.info('Android scheduler sweep', { recovered, shutdowns });
  if (planned) logger.info('Phone auto batch', { queued: planned.queued, skipped: planned.skipped.length, message: planned.message });
}

async function recoverDeliveries() {
  // Include deliveries created by earlier versions (without deduplication keys). A page full
  // of already scheduled jobs must never hide a later phone's missing delivery.
  const waiting = await androidQueue.getJobs(['waiting', 'delayed', 'active']);
  const known = new Set(waiting.map(item => item.data.jobId));
  const cutoff = new Date();
  let after: string | undefined;
  for (;;) {
    const pending: { id: string; notBefore: Date | null }[] = await prisma.androidJob.findMany({
      where: { status: 'QUEUED', publishBoundaryAt: null, createdAt: { lte: cutoff }, id: { gt: after },
        OR: [{ type: 'ANDROID_SMOKE' }, { type: 'ANDROID_IMAGE_POST', approvedAt: { not: null } }] },
      take: 100, orderBy: { id: 'asc' }, select: { id: true, notBefore: true },
    });
    for (const item of pending) {
      if (!known.has(item.id)) await enqueueAndroidJob(item.id, Math.max(0, (item.notBefore?.getTime() ?? 0) - Date.now()));
    }
    if (pending.length < 100) break;
    after = pending[pending.length - 1].id;
  }
  // Ambiguous publications and Reels left for manual completion get read-only re-checks (never a
  // Share). Bounded to recent days.
  const ambiguous = await prisma.androidJob.findMany({
    where: { status: { in: ['AMBIGUOUS', 'NEEDS_ATTENTION'] }, type: 'ANDROID_IMAGE_POST', startedAt: { gte: new Date(Date.now() - 3 * 86_400_000) } },
    take: 500, orderBy: { startedAt: 'asc' }, select: { id: true, status: true, publishBoundaryAt: true, result: true },
  });
  for (const item of ambiguous) {
    const state = reconcileState(item.result);
    if (!state || known.has(item.id) || !reconcilePending(item.status, item.publishBoundaryAt, item.result)) continue;
    await enqueueAndroidJob(item.id, Math.max(0, Date.parse(state.dueAt) - Date.now()));
  }
}

export async function closeAndroidQueueWorker() {
  if (sweep) clearInterval(sweep);
  sweep = null;
  await Promise.all([deliveries.running, devices.running]);
  if (worker) await worker.close();
  worker = null;
  await androidQueue.close();
}