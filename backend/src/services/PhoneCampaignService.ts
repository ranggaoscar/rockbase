import { createHash } from 'crypto';
import { PrismaClient } from '@prisma/client';
import * as path from 'path';
import { reelPublishMode, savedReelPublish } from './instagram/ReelPublish';
import { reconcileView, heldForManualPost } from './instagram/PublishReconcile';
import { slotLabel } from './AccountScanService';
import { phoneMediaKind } from './AndroidMediaService';
import { wibDayStart } from './PhonePostPacing';
import { createPhoneBatch } from './PhoneBatchService';

const prefix = 'agent-batch:';
const type = 'ANDROID_IMAGE_POST';
export function validCampaignKey(key: unknown): key is string {
  return typeof key === 'string' && /^[a-zA-Z0-9_:-]{8,100}$/.test(key);
}

// A confirmation applies only to the exact paused set and publication mode shown to the operator.
function revision(rows: { id: string; updatedAt: Date }[]) {
  return createHash('sha256').update(JSON.stringify([process.env.ANDROID_PUBLISH_APPROVED === 'true', reelPublishMode(),
    rows.map(j => `${j.id}:${j.updatedAt.toISOString()}`).sort()])).digest('hex');
}

export async function campaignMonitor(db: PrismaClient, key?: string) {
  // Keep the selector complete even if a paused campaign predates many completed ones.
  const groups = await db.androidJob.groupBy({ by: ['batchId'], where: { type, batchId: { startsWith: prefix } },
    _max: { createdAt: true }, _count: { id: true }, orderBy: [{ _max: { createdAt: 'desc' } }, { batchId: 'asc' }] });
  const batches = groups.map(g => ({ key: g.batchId!.slice(prefix.length), total: g._count.id, createdAt: g._max.createdAt }));
  const target = key ?? batches[0]?.key;
  if (!target) return { batches, selected: null };
  const batchId = prefix + target;
  const [jobs, admission] = await db.$transaction([
    db.androidJob.findMany({ where: { batchId, type }, orderBy: [{ device: { name: 'asc' } }, { notBefore: 'asc' }, { id: 'asc' }],
      select: { id: true, accountId: true, updatedAt: true, status: true, approvedAt: true, publishBoundaryAt: true, verificationResult: true,
        mediaPath: true, result: true, notBefore: true, reason: true, deviceId: true,
        device: { select: { name: true, status: true, enabled: true } },
        account: { select: { username: true, androidUserId: true, homeDeviceId: true, androidHealth: true } } } }),
    db.idempotencyRecord.findUnique({ where: { scope_key: { scope: 'android-phone-batch', key: batchId } }, select: { resultReference: true } }),
  ]);
  if (!jobs.length) return { batches, selected: null };
  const resumable = jobs.filter(j => j.status === 'PAUSED' && j.approvedAt && !j.publishBoundaryAt);
  const accountIds = [...new Set(jobs.map(j => j.accountId))];
  const factsByAccount = new Map(await Promise.all(accountIds.map(async id => [id, await retryFacts(db, id)] as const)));
  return { batches, selected: { key: target, reelPublishMode: reelPublishMode(), publishApproved: process.env.ANDROID_PUBLISH_APPROVED === 'true',
    rejectedCount: Array.isArray(admission?.resultReference) ? admission.resultReference.length : 0,
    resumable: resumable.length, revision: revision(resumable),
    plan: jobs.map(j => ({ jobId: j.id, username: j.account.username, phone: j.device.name, phoneId: j.deviceId,
      phoneStatus: j.device.enabled ? j.device.status : 'DISABLED',
      slot: j.account.homeDeviceId === j.deviceId ? slotLabel(j.account.androidUserId ?? 0) : 'Pemetaan berubah',
      loginRequired: j.account.androidHealth === 'LOGIN_REQUIRED', status: j.status, verificationResult: j.verificationResult,
      mediaKind: phoneMediaKind(j.mediaPath), reelPublish: savedReelPublish(j.result), reconcile: reconcileView(j.status, j.result),
      draft: (j.result as any)?.draftDiscarded === true ? 'discarded' : (j.result as any)?.draftSaved === true ? 'saved' : null, notBefore: j.notBefore, crossed: Boolean(j.publishBoundaryAt),
      // The monitor shows a "Kirim ulang" button only when the server says the post may be queued again.
      retryBlock: retryBlock(j, factsByAccount.get(j.accountId)!),
      // Do not send raw exception text (may contain host paths) to the monitor.
      waiting: j.status === 'QUEUED' && Boolean(j.reason),
    })) } };
}

// Both the internal agent and the local monitor use the same durable transitions.
// A UI resume additionally requires the exact paused set seen at confirmation.
export async function controlCampaign(db: PrismaClient, batchId: string, action: 'pause' | 'resume', expected?: string) {
  const eligible = { batchId, type, publishBoundaryAt: null };
  return db.$transaction(async tx => {
    if (action === 'pause') {
      await tx.androidJob.updateMany({ where: { ...eligible, status: 'QUEUED' },
        data: { status: 'PAUSED', reason: 'Batch paused' } });
      await tx.androidJob.updateMany({ where: { ...eligible, status: { in: ['RUNNING', 'READY_TO_PUBLISH'] } },
        data: { status: 'NEEDS_ATTENTION', verificationResult: 'BATCH_PAUSED', finishedAt: new Date(),
          reason: 'Paused during preparation; inspect the phone draft before scheduling another post' } });
    } else {
      const where = { ...eligible, status: 'PAUSED', approvedAt: { not: null } };
      if (expected !== undefined) {
        const paused = await tx.androidJob.findMany({ where, select: { id: true, updatedAt: true } });
        if (!paused.length || expected !== revision(paused)) return false;
      }
      // The existing delivery or the next queue sweep picks up only these approved rows.
      await tx.androidJob.updateMany({ where, data: { status: 'QUEUED', reason: null } });
    }
    return true;
  });
}

/** Retries per account per day (operator clicks; keeps a broken post from looping). */
export function retryMaxPerDay(): number {
  const value = Number(process.env.PHONE_RETRY_MAX_PER_DAY);
  return Number.isSafeInteger(value) && value > 0 ? value : 3;
}

const RETRY_TERMINAL = ['NEEDS_ATTENTION', 'FAILED', 'SKIPPED', 'INTERRUPTED'];

export interface RetryFacts {
  /** Share boundary crossed today on any job of this account. */
  sharesToday: number;
  /** A draft that a person may still publish sits on the phone. */
  held: boolean;
  /** This account already has a post in the queue or in flight. */
  inFlight: boolean;
  /** Jobs created by retry batches today. */
  retriesToday: number;
}

/** Everything the retry decision needs, read from this account's jobs since 00:00 WIB. */
export async function retryFacts(db: PrismaClient, accountId: string, now = new Date()): Promise<RetryFacts> {
  const today = await db.androidJob.findMany({ where: { accountId, createdAt: { gte: wibDayStart(now) } },
    select: { status: true, verificationResult: true, result: true, publishBoundaryAt: true, batchId: true } });
  return {
    sharesToday: today.filter(j => j.publishBoundaryAt).length,
    held: today.some(j => heldForManualPost(j)),
    inFlight: today.some(j => ['QUEUED', 'RUNNING', 'READY_TO_PUBLISH', 'PUBLISHING'].includes(j.status)),
    retriesToday: today.filter(j => (j.batchId ?? '').startsWith(`${prefix}retry-`)).length,
  };
}

/**
 * Why this post may NOT be queued again, or null when the operator may retry it. A retry is a new
 * attempt for the same account with the same caption and media; Share stays once per account per day,
 * so a post that already crossed Share (or whose draft may still be finished by hand) is never retried.
 */
export function retryBlock(job: { status: string; publishBoundaryAt: Date | null; verificationResult?: string | null },
  facts: RetryFacts, max = retryMaxPerDay()): string | null {
  if (!RETRY_TERMINAL.includes(job.status)) return 'Post ini belum berhenti; periksa hasilnya dulu';
  if (job.publishBoundaryAt) return 'Tombol Bagikan pernah ditekan; cek Instagram dulu, jangan kirim ulang';
  if (job.verificationResult === 'BATCH_PAUSED') return 'Dijeda saat diproses; periksa draf di HP dulu';
  if (facts.held) return 'Masih ada draf di HP; selesaikan manual atau biarkan dicek otomatis';
  if (facts.sharesToday > 0) return 'Akun ini sudah memakai jatah Share hari ini';
  if (facts.inFlight) return 'Akun ini masih punya postingan di antrean';
  if (facts.retriesToday >= max) return `Batas kirim ulang hari ini (${max}) sudah tercapai`;
  return null;
}

export interface RetryResult { code: number; body: Record<string, unknown> }

/**
 * Operator retry: queue a fresh post for the same account, caption and media after a failed or
 * skipped attempt. The new job goes through the normal batch path (admission, Reel policy, pacing,
 * enqueue) under batchKey retry-<YYYYMMDD>-<n>-<job>.
 */
export async function retryPhonePost(db: PrismaClient, jobId: string, now = new Date()): Promise<RetryResult> {
  const job = await db.androidJob.findUnique({ where: { id: jobId }, select: { id: true, batchId: true, accountId: true, type: true,
    status: true, publishBoundaryAt: true, verificationResult: true, caption: true, mediaPath: true, result: true,
    account: { select: { username: true, androidHealth: true } } } });
  if (!job || job.type !== type || !job.batchId?.startsWith(prefix)) return { code: 404, body: { error: 'Post tidak ditemukan' } };
  if (job.account.androidHealth !== 'HEALTHY') {
    return { code: 409, body: { error: `@${job.account.username} perlu login/dipulihkan dulu di HP (${job.account.androidHealth})` } };
  }
  const facts = await retryFacts(db, job.accountId, now);
  const blocked = retryBlock(job, facts);
  if (blocked) return { code: 409, body: { error: blocked } };
  if (!job.mediaPath) return { code: 409, body: { error: 'Media post ini tidak tercatat' } };
  const media = `/uploads/${path.basename(job.mediaPath)}`;
  if (!job.caption) return { code: 409, body: { error: 'Caption post ini tidak tercatat' } };
  const reelPublish = savedReelPublish(job.result);
  const dayKey = new Date(now.getTime() + 7 * 3600_000).toISOString().slice(0, 10).replace(/-/g, '');
  const batchKey = `retry-${dayKey}-${facts.retriesToday + 1}-${job.id.slice(0, 8)}`;
  const result = await createPhoneBatch(db, { batchKey, order: 'slot', pace: 'cepat', posts: [{
    accountId: job.accountId, caption: job.caption, media, ...(reelPublish ? { reelPublish } : {}),
  }] });
  if (result.code === 200 || result.code === 202) {
    return { code: 202, body: { batchKey, jobId: (result.body.plan as { jobId: string }[] | undefined)?.[0]?.jobId ?? null,
      message: `@${job.account.username} masuk antrean lagi (${batchKey}).` } };
  }
  return { code: result.code === 400 ? 409 : result.code, body: { error: result.body.error ?? result.body.errors?.[0]?.error ?? 'Post tidak bisa diantrekan' } };
}