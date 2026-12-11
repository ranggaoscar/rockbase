/**
 * Dedicated queue for session verification.
 *
 * Verification is browser work: one at a time, never inside an HTTP request, so
 * a 200-account onboarding sweep cannot block the API and cannot open parallel
 * browsers against the same IP.
 */
import { Queue, Worker, Job } from 'bullmq';

export const VERIFICATION_QUEUE_NAME = 'verificationQueue';

export const verificationConnection = {
  host: process.env.REDIS_HOST || '127.0.0.1',
  port: parseInt(process.env.REDIS_PORT || '6379'),
};

export interface VerificationJobData {
  accountId: string;
  batchId: string;
}

export function verificationJobId(batchId: string, accountId: string): string {
  // BullMQ custom ids must be stable for dedupe; '__' keeps them readable.
  return `${batchId}__${accountId}`;
}

let queue: Queue<VerificationJobData> | null = null;

export function getVerificationQueue(): Queue<VerificationJobData> | null {
  if (queue) return queue;
  try {
    queue = new Queue<VerificationJobData>(VERIFICATION_QUEUE_NAME, {
      connection: verificationConnection,
    });
    return queue;
  } catch (error) {
    console.warn('[VerificationQueue] Redis unavailable:', (error as Error).message);
    return null;
  }
}

export interface VerificationProcessorDeps {
  checkAccount: (accountId: string) => Promise<{ health: string; reason?: string }>;
  recordResult: (batchId: string, health: string) => Promise<void>;
  recordFailure: (batchId: string) => Promise<void>;
}

/**
 * The single job body. Exported so it can be tested without Redis or a browser.
 */
export async function processVerificationJob(
  data: VerificationJobData,
  deps: VerificationProcessorDeps,
): Promise<{ health: string }> {
  try {
    const result = await deps.checkAccount(data.accountId);
    await deps.recordResult(data.batchId, result.health);
    return { health: result.health };
  } catch (error) {
    await deps.recordFailure(data.batchId).catch(() => {});
    throw error;
  }
}

export function startVerificationWorker(deps: VerificationProcessorDeps): Worker<VerificationJobData> {
  const worker = new Worker<VerificationJobData>(
    VERIFICATION_QUEUE_NAME,
    (job: Job<VerificationJobData>) => processVerificationJob(job.data, deps),
    {
      connection: verificationConnection,
      concurrency: 1,
      // Session checks can take 20-40s (page load + detection); the default 30s
      // lock would expire mid-check and BullMQ would report a false stall.
      lockDuration: 180_000,
      stalledInterval: 60_000,
      maxStalledCount: 1,
    },
  );
  worker.on('ready', () => console.log('[VerificationWorker] ready'));
  worker.on('failed', (job, error) => {
    console.warn(`[VerificationWorker] job ${job?.id ?? 'unknown'} failed: ${error.message}`);
  });
  return worker;
}
