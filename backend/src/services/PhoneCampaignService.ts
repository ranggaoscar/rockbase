import { createHash } from 'crypto';
import { PrismaClient } from '@prisma/client';
import { reelPublishMode, savedReelPublish } from './instagram/ReelPublish';
import { reconcileView } from './instagram/PublishReconcile';
import { slotLabel } from './AccountScanService';
import { phoneMediaKind } from './AndroidMediaService';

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
      select: { id: true, updatedAt: true, status: true, approvedAt: true, publishBoundaryAt: true, verificationResult: true,
        mediaPath: true, result: true, notBefore: true, reason: true, deviceId: true,
        device: { select: { name: true, status: true, enabled: true } },
        account: { select: { username: true, androidUserId: true, homeDeviceId: true, androidHealth: true } } } }),
    db.idempotencyRecord.findUnique({ where: { scope_key: { scope: 'android-phone-batch', key: batchId } }, select: { resultReference: true } }),
  ]);
  if (!jobs.length) return { batches, selected: null };
  const resumable = jobs.filter(j => j.status === 'PAUSED' && j.approvedAt && !j.publishBoundaryAt);
  return { batches, selected: { key: target, reelPublishMode: reelPublishMode(), publishApproved: process.env.ANDROID_PUBLISH_APPROVED === 'true',
    rejectedCount: Array.isArray(admission?.resultReference) ? admission.resultReference.length : 0,
    resumable: resumable.length, revision: revision(resumable),
    plan: jobs.map(j => ({ jobId: j.id, username: j.account.username, phone: j.device.name, phoneId: j.deviceId,
      phoneStatus: j.device.enabled ? j.device.status : 'DISABLED',
      slot: j.account.homeDeviceId === j.deviceId ? slotLabel(j.account.androidUserId ?? 0) : 'Pemetaan berubah',
      loginRequired: j.account.androidHealth === 'LOGIN_REQUIRED', status: j.status, verificationResult: j.verificationResult,
      mediaKind: phoneMediaKind(j.mediaPath), reelPublish: savedReelPublish(j.result), reconcile: reconcileView(j.status, j.result),
      draft: (j.result as any)?.draftDiscarded === true ? 'discarded' : (j.result as any)?.draftSaved === true ? 'saved' : null, notBefore: j.notBefore, crossed: Boolean(j.publishBoundaryAt),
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