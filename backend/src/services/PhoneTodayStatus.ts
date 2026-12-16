import { PrismaClient } from '@prisma/client';
import { wibDayStart } from './PhonePostPacing';
import { heldForManualPost } from './instagram/PublishReconcile';

/**
 * "Has this account posted today (WIB)?" for the Phones & Accounts board. Read-only, derived from
 * the account's phone posting jobs; nothing is stored. "posted" needs a verified publication
 * (COMPLETED after the Share boundary of today, or a manual post RockBase confirmed read-only).
 */
export type TodayState = 'posted' | 'posting' | 'checking' | 'manual' | 'login' | 'scheduled' | 'failed' | 'idle';
export interface TodayStatus { state: TodayState; at: string | null; detail: string | null }

export interface TodayJob {
  status: string;
  verificationResult: string | null;
  result: unknown;
  notBefore: Date | null;
  createdAt: Date;
  startedAt: Date | null;
  finishedAt: Date | null;
  publishBoundaryAt: Date | null;
}

const iso = (d: Date | null | undefined) => (d ? d.toISOString() : null);
const latest = (jobs: TodayJob[], key: (j: TodayJob) => Date | null) =>
  [...jobs].sort((a, b) => (key(b)?.getTime() ?? b.createdAt.getTime()) - (key(a)?.getTime() ?? a.createdAt.getTime()))[0];

export function todayStatus(jobs: TodayJob[], androidHealth: string | null, now = new Date()): TodayStatus {
  const start = wibDayStart(now).getTime();
  const today = (d: Date | null) => Boolean(d && d.getTime() >= start);

  const posted = jobs.filter((j) => j.status === 'COMPLETED'
    && (today(j.publishBoundaryAt) || (j.verificationResult === 'MANUAL_CONFIRMED' && (today(j.finishedAt) || today(j.startedAt)))));
  if (posted.length) {
    const j = latest(posted, (x) => x.finishedAt ?? x.publishBoundaryAt);
    return { state: 'posted', at: iso(j.finishedAt ?? j.publishBoundaryAt), detail: j.verificationResult };
  }
  const running = jobs.filter((j) => ['RUNNING', 'PUBLISHING', 'READY_TO_PUBLISH'].includes(j.status));
  if (running.length) return { state: 'posting', at: iso(latest(running, (x) => x.startedAt).startedAt), detail: null };
  const ambiguous = jobs.filter((j) => j.status === 'AMBIGUOUS');
  if (ambiguous.length) {
    const j = latest(ambiguous, (x) => x.publishBoundaryAt);
    return { state: 'checking', at: iso(j.publishBoundaryAt), detail: j.verificationResult };
  }
  const manual = jobs.filter((j) => heldForManualPost(j) && j.status !== 'COMPLETED');
  if (manual.length) return { state: 'manual', at: iso(latest(manual, (x) => x.finishedAt).finishedAt), detail: manual[0].verificationResult };
  if (androidHealth === 'LOGIN_REQUIRED') return { state: 'login', at: null, detail: null };
  const waiting = jobs.filter((j) => ['QUEUED', 'WAITING', 'PAUSED', 'READY_FOR_REAL_POST'].includes(j.status));
  if (waiting.length) {
    const j = [...waiting].sort((a, b) => (a.notBefore?.getTime() ?? 0) - (b.notBefore?.getTime() ?? 0))[0];
    return { state: 'scheduled', at: iso(j.notBefore), detail: j.status === 'PAUSED' ? 'PAUSED' : j.status === 'READY_FOR_REAL_POST' ? 'PUBLISH_OFF' : null };
  }
  const failed = jobs.filter((j) => ['FAILED', 'SKIPPED', 'NEEDS_ATTENTION'].includes(j.status));
  if (failed.length) {
    const j = latest(failed, (x) => x.finishedAt);
    return { state: 'failed', at: iso(j.finishedAt), detail: j.verificationResult };
  }
  return { state: 'idle', at: null, detail: null };
}

/** Today's status for each account, from its phone posting jobs that belong to the current WIB day. */
export async function loadTodayStatuses(db: PrismaClient, accounts: { id: string; androidHealth: string | null }[], now = new Date())
  : Promise<Map<string, TodayStatus>> {
  const out = new Map<string, TodayStatus>();
  if (!accounts.length) return out;
  const start = wibDayStart(now);
  const jobs = await db.androidJob.findMany({
    where: { type: 'ANDROID_IMAGE_POST', accountId: { in: accounts.map((a) => a.id) },
      OR: [{ createdAt: { gte: start } }, { notBefore: { gte: start } }, { startedAt: { gte: start } }, { publishBoundaryAt: { gte: start } },
        // Still open from an earlier day (queued, paused or waiting for a re-check).
        { status: { in: ['QUEUED', 'WAITING', 'PAUSED', 'RUNNING', 'PUBLISHING', 'READY_TO_PUBLISH', 'AMBIGUOUS'] } }] },
    select: { accountId: true, status: true, verificationResult: true, result: true, notBefore: true, createdAt: true, startedAt: true, finishedAt: true, publishBoundaryAt: true },
  });
  const byAccount = new Map<string, TodayJob[]>();
  for (const { accountId, ...job } of jobs) byAccount.set(accountId, [...(byAccount.get(accountId) ?? []), job]);
  for (const account of accounts) out.set(account.id, todayStatus(byAccount.get(account.id) ?? [], account.androidHealth, now));
  return out;
}
