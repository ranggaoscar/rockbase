/**
 * Verification batch progress, persisted in Redis.
 *
 * A batch is the unit an operator or agent polls after a cookie import:
 * {total, done, healthy, needsRelogin, checkpoint, expired, paused, unknown, failed}.
 * Keys expire after 7 days; the durable record of every check stays in
 * SocialAccount + ActivityLog.
 */
import IORedis from 'ioredis';
import {
  getVerificationQueue,
  verificationConnection,
  verificationJobId,
  type VerificationJobData,
} from '../queue/verificationQueue';

export const BATCH_KEY_PREFIX = 'rockbase:verify-batch:';
export const BATCH_TTL_SECONDS = 7 * 24 * 60 * 60;

export const VERIFICATION_HEALTH_FIELDS = {
  HEALTHY: 'healthy',
  NEEDS_RELOGIN: 'needsRelogin',
  CHECKPOINT: 'checkpoint',
  EXPIRED: 'expired',
  PAUSED: 'paused',
  UNKNOWN: 'unknown',
} as const;

export type VerificationHealth = keyof typeof VERIFICATION_HEALTH_FIELDS;

export interface BatchProgress {
  batchId: string;
  label: string;
  total: number;
  done: number;
  healthy: number;
  needsRelogin: number;
  checkpoint: number;
  expired: number;
  paused: number;
  unknown: number;
  failed: number;
  status: 'queued' | 'running' | 'completed';
  createdAt: string;
  updatedAt: string;
}

export interface BatchStore {
  create(batchId: string, total: number, label: string, createdAt: string): Promise<void>;
  recordResult(batchId: string, health: string, at: string): Promise<void>;
  recordFailure(batchId: string, at: string): Promise<void>;
  read(batchId: string): Promise<BatchProgress | null>;
}

export interface VerificationQueueLike {
  add(
    name: string,
    data: VerificationJobData,
    options?: Record<string, unknown>,
  ): Promise<unknown>;
}

function parseNumber(value: string | undefined): number {
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : 0;
}

function fromHash(batchId: string, hash: Record<string, string>): BatchProgress {
  return {
    batchId,
    label: hash.label || '',
    total: parseNumber(hash.total),
    done: parseNumber(hash.done),
    healthy: parseNumber(hash.healthy),
    needsRelogin: parseNumber(hash.needsRelogin),
    checkpoint: parseNumber(hash.checkpoint),
    expired: parseNumber(hash.expired),
    paused: parseNumber(hash.paused),
    unknown: parseNumber(hash.unknown),
    failed: parseNumber(hash.failed),
    status: (hash.status as BatchProgress['status']) || 'queued',
    createdAt: hash.createdAt || '',
    updatedAt: hash.updatedAt || '',
  };
}

export class RedisBatchStore implements BatchStore {
  private client: IORedis | null = null;

  private getClient(): IORedis {
    if (!this.client) {
      this.client = new IORedis({
        ...verificationConnection,
        // Fail fast: a batch endpoint must never hang the API while Redis is down.
        maxRetriesPerRequest: 1,
        enableReadyCheck: false,
        lazyConnect: true,
      });
      this.client.on('error', () => {
        // Connection errors surface through command rejections; keep the log quiet.
      });
    }
    return this.client;
  }

  async create(batchId: string, total: number, label: string, createdAt: string): Promise<void> {
    const key = `${BATCH_KEY_PREFIX}${batchId}`;
    await this.getClient().hset(key, {
      label,
      total: String(total),
      done: '0',
      healthy: '0',
      needsRelogin: '0',
      checkpoint: '0',
      expired: '0',
      paused: '0',
      unknown: '0',
      failed: '0',
      status: total === 0 ? 'completed' : 'queued',
      createdAt,
      updatedAt: createdAt,
    });
    await this.getClient().expire(key, BATCH_TTL_SECONDS);
  }

  private async record(
    batchId: string,
    field: 'healthy' | 'needsRelogin' | 'checkpoint' | 'expired' | 'paused' | 'unknown' | 'failed',
    at: string,
  ): Promise<void> {
    const key = `${BATCH_KEY_PREFIX}${batchId}`;
    const client = this.getClient();
    const pipeline = client.multi();
    pipeline.hincrby(key, field, 1);
    pipeline.hincrby(key, 'done', 1);
    pipeline.hset(key, { status: 'running', updatedAt: at });
    await pipeline.exec();
    const [doneRaw, totalRaw] = await client.hmget(key, 'done', 'total');
    if (parseNumber(doneRaw ?? undefined) >= parseNumber(totalRaw ?? undefined)) {
      await client.hset(key, { status: 'completed', updatedAt: at });
    }
    await client.expire(key, BATCH_TTL_SECONDS);
  }

  async recordResult(batchId: string, health: string, at: string): Promise<void> {
    const field = VERIFICATION_HEALTH_FIELDS[health as VerificationHealth] ?? 'unknown';
    await this.record(batchId, field, at);
  }

  async recordFailure(batchId: string, at: string): Promise<void> {
    await this.record(batchId, 'failed', at);
  }

  async read(batchId: string): Promise<BatchProgress | null> {
    const hash = await this.getClient().hgetall(`${BATCH_KEY_PREFIX}${batchId}`);
    if (!hash || Object.keys(hash).length === 0) return null;
    return fromHash(batchId, hash);
  }
}

export const redisBatchStore = new RedisBatchStore();

export interface CreateBatchDeps {
  queue?: VerificationQueueLike | null;
  store?: BatchStore;
  now?: () => Date;
}

export interface CreatedBatch {
  batchId: string;
  total: number;
  queued: boolean;
}

export async function createVerificationBatch(
  accountIds: string[],
  label: string,
  deps: CreateBatchDeps = {},
): Promise<CreatedBatch> {
  const store = deps.store ?? redisBatchStore;
  const queue = deps.queue === undefined ? getVerificationQueue() : deps.queue;
  const now = deps.now ? deps.now() : new Date();
  const createdAt = now.toISOString();
  const uniqueIds = [...new Set(accountIds.filter(Boolean))];
  const batchId = `vb_${now.getTime().toString(36)}_${Math.random().toString(36).slice(2, 10)}`;

  if (!queue) {
    return { batchId, total: 0, queued: false };
  }

  await store.create(batchId, uniqueIds.length, label, createdAt);
  for (const accountId of uniqueIds) {
    await queue.add(
      'verifySession',
      { accountId, batchId },
      {
        jobId: verificationJobId(batchId, accountId),
        attempts: 2,
        backoff: { type: 'exponential', delay: 15000 },
        removeOnComplete: 500,
        removeOnFail: 500,
      },
    );
  }
  return { batchId, total: uniqueIds.length, queued: true };
}
