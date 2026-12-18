/**
 * Daily phone posting planner: fills each phone's queue on its own, so a batch no longer has to be
 * built by hand every time the queue drains (measured 18 Dec: the fleet worked 30%/19% of the time
 * and every long idle window had an empty queue, not a pacing delay).
 *
 * One run = one batch (`auto-<YYYYMMDD>-<n>`) built from the accounts that still have a free Share
 * for the WIB day, each with its own content from the catalog. Publishing stays gated by
 * ANDROID_PUBLISH_APPROVED; a run only queues work.
 *
 * Guard rails kept: one Share per account per day, a draft held for a person counts like a Share,
 * retries per account are capped, batches stop outside 08:00–22:00 WIB, and a run never re-queues an
 * account that already has work in flight.
 */
import { PrismaClient } from '@prisma/client';
import { promises as fsp } from 'fs';
import * as path from 'path';
import { createHash } from 'crypto';
import { BatchPost, createPhoneBatch, captionProblem } from './PhoneBatchService';
import { wibDayStart } from './PhonePostPacing';
import { resolveActiveWindow } from '../config/pacing';
import { heldForManualPost } from './instagram/PublishReconcile';
import { phoneMediaKind } from './AndroidMediaService';
import { reelPublishMode } from './instagram/ReelPublish';

export type Platform = 'Instagram' | 'TikTok';

export interface CatalogEntry {
  material: string;
  /** `/uploads/<file>` reference, exactly like the agent batch API. */
  media: string;
  caption: string;
  platforms: Platform[];
}

export const PLATFORM_RANK: Record<string, number> = { Instagram: 0, TikTok: 1 };

const MIN = 60_000;

export function autoBatchEnabled(): boolean {
  return process.env.PHONE_AUTO_BATCH === '1';
}

export function autoCatalogFile(): string {
  return process.env.PHONE_AUTO_CATALOG
    ? path.resolve(process.env.PHONE_AUTO_CATALOG)
    : path.resolve(process.cwd(), 'content', 'phone-auto-catalog.json');
}

/** Retries per account per day (the first attempt is not a retry). */
export function autoJobsPerAccount(): number {
  const value = Number(process.env.PHONE_AUTO_MAX_JOBS_PER_ACCOUNT);
  return Number.isSafeInteger(value) && value > 0 ? value : 2;
}

/** Parse + validate the operator catalog. Invalid entries are dropped with a reason, never guessed. */
export function parseCatalog(raw: string, opts: { reelsAllowed: boolean }): { entries: CatalogEntry[]; rejected: string[] } {
  const rejected: string[] = [];
  let data: unknown;
  try { data = JSON.parse(raw); } catch (error) { return { entries: [], rejected: [`catalog is not JSON: ${(error as Error).message}`] }; }
  const list = Array.isArray(data) ? data : (data as { entries?: unknown })?.entries;
  if (!Array.isArray(list)) return { entries: [], rejected: ['catalog must be an array or { entries: [...] }'] };
  const entries: CatalogEntry[] = [];
  for (const [index, item] of list.entries()) {
    const entry = item as Partial<CatalogEntry> | null;
    if (!entry || typeof entry.media !== 'string' || !/^\/uploads\/[A-Za-z0-9._-]+\.(png|jpe?g|mp4|mov|m4v)$/i.test(entry.media)) {
      rejected.push(`#${index}: media must be an /uploads/<file> reference`); continue;
    }
    const captionIssue = captionProblem(entry.caption);
    if (captionIssue) { rejected.push(`#${index} (${entry.media}): ${captionIssue}`); continue; }
    const kind = phoneMediaKind(entry.media);
    if (kind === 'REEL' && !opts.reelsAllowed) { rejected.push(`#${index} (${entry.media}): Reel publication is off on this PC`); continue; }
    // Photos go to Instagram only (the TikTok flow needs a video); Reels may go to both.
    const platforms = (Array.isArray(entry.platforms) ? entry.platforms : kind === 'REEL' ? ['Instagram', 'TikTok'] : ['Instagram'])
      .filter((p): p is Platform => p === 'Instagram' || p === 'TikTok');
    if (!platforms.length) { rejected.push(`#${index} (${entry.media}): platforms must name Instagram and/or TikTok`); continue; }
    entries.push({ material: typeof entry.material === 'string' && entry.material.trim() ? entry.material.trim() : path.basename(entry.media),
      media: entry.media, caption: entry.caption as string, platforms: [...new Set(platforms)] });
  }
  return { entries, rejected };
}

/** Everything the planner needs to know about one account for today. */
export interface AccountFacts {
  accountId: string;
  username: string;
  platform: Platform;
  androidUserId: number;
  deviceId: string;
  deviceName: string;
  deviceEnabled: boolean;
  deviceStatus: string;
  androidHealth: string;
  hasInventory: boolean;
  missingSince: Date | null;
  /** Jobs created for this account today (any batch). */
  jobsToday: number;
  /** Job rows created today, used for the Share / hold / in-flight checks. */
  jobs: { status: string; verificationResult: string | null; result: unknown; publishBoundaryAt: Date | null }[];
}

export function sharesToday(facts: AccountFacts, dayStart: Date): number {
  return facts.jobs.filter((j) => j.publishBoundaryAt && j.publishBoundaryAt >= dayStart).length;
}

export function heldToday(facts: AccountFacts): boolean {
  return facts.jobs.some((j) => heldForManualPost(j));
}

export function inFlightToday(facts: AccountFacts): boolean {
  return facts.jobs.some((j) => ['QUEUED', 'RUNNING', 'READY_TO_PUBLISH', 'PUBLISHING'].includes(j.status));
}

/** Reason the account may not be queued right now, or null when it may. */
export function ineligibleReason(facts: AccountFacts, dayStart: Date, maxJobs: number): string | null {
  if (!facts.deviceEnabled) return 'phone disabled';
  if (!['READY', 'BUSY', 'BOOTING'].includes(facts.deviceStatus)) return `phone ${facts.deviceStatus}`;
  if (facts.androidHealth !== 'HEALTHY') return `account ${facts.androidHealth}`;
  if (!facts.hasInventory) return 'no scan for this account and slot';
  if (facts.missingSince) return 'account missing on the phone';
  if (facts.jobsToday >= maxJobs) return `retry cap ${maxJobs} reached`;
  if (sharesToday(facts, dayStart) > 0) return 'Share already attempted today';
  if (heldToday(facts)) return 'draft may be waiting for a person';
  if (inFlightToday(facts)) return 'work already queued';
  return null;
}

export function eligibleAccounts(facts: AccountFacts[], dayStart: Date, maxJobs: number): AccountFacts[] {
  return facts.filter((f) => ineligibleReason(f, dayStart, maxJobs) === null);
}

/** Stable per-account offset so the same account does not always get the first slab of the catalog. */
export function contentOffset(accountId: string, dayKey: string, length: number): number {
  if (!length) return 0;
  return createHash('sha256').update(`${dayKey}:${accountId}`).digest().readUInt32BE(0) % length;
}

export interface Assigned { account: AccountFacts; entry: CatalogEntry }

/**
 * One entry per account, preferring media that no other account on the same phone gets. Slot order is
 * kept (Instagram main → Instagram dual → TikTok) so the queue groups by app.
 */
export function assignContent(accounts: AccountFacts[], entries: CatalogEntry[], dayKey: string): { assigned: Assigned[]; skipped: { account: AccountFacts; reason: string }[] } {
  const assigned: Assigned[] = [];
  const skipped: { account: AccountFacts; reason: string }[] = [];
  const usedByDevice = new Map<string, Set<number>>();
  const rank = (a: AccountFacts) => (a.platform === 'Instagram' ? 0 : a.platform === 'TikTok' ? 10_000 : 20_000) + a.androidUserId;
  const ordered = [...accounts].sort((a, b) => a.deviceId.localeCompare(b.deviceId) || rank(a) - rank(b) || a.username.localeCompare(b.username));
  for (const account of ordered) {
    const pool = entries.map((entry, index) => ({ entry, index })).filter((e) => e.entry.platforms.includes(account.platform));
    if (!pool.length) { skipped.push({ account, reason: `no catalog entry for ${account.platform}` }); continue; }
    const used = usedByDevice.get(account.deviceId) ?? new Set<number>();
    usedByDevice.set(account.deviceId, used);
    const start = contentOffset(account.accountId, dayKey, pool.length);
    const pick = [...pool.slice(start), ...pool.slice(0, start)].find((e) => !used.has(e.index)) ?? pool[start];
    used.add(pick.index);
    assigned.push({ account, entry: pick.entry });
  }
  return { assigned, skipped };
}

export function autoBatchKey(dayKey: string, index: number): string {
  return `auto-${dayKey}-${index}`;
}

export function dayKeyWib(now: Date): string {
  return new Date(now.getTime() + 7 * 3600_000).toISOString().slice(0, 10).replace(/-/g, '');
}

export interface AutoBatchSummary {
  ranAt: string;
  dayKey: string;
  catalog: { entries: number; rejected: string[] };
  considered: number;
  queued: { batchKey: string; accounts: number; phones: string[] }[];
  skipped: { username: string; platform: string; reason: string }[];
  message: string;
}

async function loadFacts(prisma: PrismaClient, dayStart: Date): Promise<AccountFacts[]> {
  const accounts = await prisma.socialAccount.findMany({
    where: { executionEngine: 'android', homeDeviceId: { not: null } },
    select: { id: true, username: true, platform: true, androidUserId: true, homeDeviceId: true, androidHealth: true, homeDevice: { select: { name: true, enabled: true, status: true } } },
  });
  const ids = accounts.map((a) => a.id);
  const jobs = await prisma.androidJob.findMany({ where: { accountId: { in: ids }, createdAt: { gte: dayStart } },
    select: { accountId: true, status: true, verificationResult: true, result: true, publishBoundaryAt: true } });
  const inventory = await prisma.androidAppAccount.findMany({ where: { deviceId: { in: accounts.map((a) => a.homeDeviceId!).filter(Boolean) } },
    select: { deviceId: true, androidUserId: true, platform: true, username: true, missingSince: true } });
  const byAccount = new Map<string, typeof jobs>();
  for (const job of jobs) { const list = byAccount.get(job.accountId) ?? []; list.push(job); byAccount.set(job.accountId, list); }
  return accounts.filter((a) => a.platform === 'Instagram' || a.platform === 'TikTok').map((a): AccountFacts => {
    const row = inventory.find((i) => i.deviceId === a.homeDeviceId && i.androidUserId === (a.androidUserId ?? 0)
      && i.platform === a.platform && i.username === a.username.toLowerCase());
    const mine = byAccount.get(a.id) ?? [];
    return {
      accountId: a.id, username: a.username, platform: a.platform as Platform, androidUserId: a.androidUserId ?? 0,
      deviceId: a.homeDeviceId!, deviceName: a.homeDevice?.name ?? a.homeDeviceId!, deviceEnabled: a.homeDevice?.enabled ?? false,
      deviceStatus: a.homeDevice?.status ?? 'UNKNOWN', androidHealth: a.androidHealth, hasInventory: Boolean(row), missingSince: row?.missingSince ?? null,
      jobsToday: mine.length, jobs: mine,
    };
  });
}

export interface AutoBatchOptions {
  /** Only report what would be queued (no jobs, no batch). */
  dryRun?: boolean;
  now?: Date;
}

/**
 * Build and queue today's automatic batch. Reads the catalog, keeps only accounts that may still post
 * today, assigns one item per account and hands the list to the normal batch path.
 */
export async function runAutoBatch(prisma: PrismaClient, options: AutoBatchOptions = {}): Promise<AutoBatchSummary> {
  const now = options.now ?? new Date();
  const dayKey = dayKeyWib(now);
  const dayStart = wibDayStart(now);
  const summary: AutoBatchSummary = { ranAt: now.toISOString(), dayKey, catalog: { entries: 0, rejected: [] }, considered: 0, queued: [], skipped: [], message: '' };
  let raw: string;
  try { raw = await fsp.readFile(autoCatalogFile(), 'utf8'); } catch (error) {
    summary.message = `catalog unreadable: ${(error as Error).message}`;
    return summary;
  }
  const catalog = parseCatalog(raw, { reelsAllowed: reelPublishMode() === 'allow_meta_ai' });
  summary.catalog = { entries: catalog.entries.length, rejected: catalog.rejected };
  if (!catalog.entries.length) { summary.message = 'catalog has no usable entry'; return summary; }

  const facts = await loadFacts(prisma, dayStart);
  summary.considered = facts.length;
  const eligible = eligibleAccounts(facts, dayStart, autoJobsPerAccount());
  const blocked = facts.filter((f) => !eligible.includes(f));
  summary.skipped = blocked.map((f) => ({ username: f.username, platform: f.platform, reason: ineligibleReason(f, dayStart, autoJobsPerAccount()) ?? 'not eligible' }));

  const { assigned, skipped } = assignContent(eligible, catalog.entries, dayKey);
  summary.skipped.push(...skipped.map((s) => ({ username: s.account.username, platform: s.account.platform, reason: s.reason })));
  if (!assigned.length) { summary.message = 'nothing to queue'; return summary; }
  if (options.dryRun) {
    summary.message = `dry run: ${assigned.length} post(s) would be queued`;
    summary.queued = [{ batchKey: 'dry-run', accounts: assigned.length, phones: [...new Set(assigned.map((a) => a.account.deviceName))] }];
    return summary;
  }

  // At most 50 posts per batch: chunk the plan, keeping each account in exactly one chunk.
  for (let index = 0, chunkNo = 1; index < assigned.length; index += 50, chunkNo += 1) {
    const chunk = assigned.slice(index, index + 50);
    const posts: BatchPost[] = chunk.map(({ account, entry }) => ({
      accountId: account.accountId, caption: entry.caption, media: entry.media,
      ...(phoneMediaKind(entry.media) === 'REEL' ? { reelPublish: reelPublishMode() } : {}),
    }));
    const batchKey = autoBatchKey(dayKey, chunkNo);
    const result = await createPhoneBatch(prisma, { batchKey, posts, pace: process.env.PHONE_AUTO_PACE ?? 'cepat', order: 'slot' });
    if (result.code !== 200 && result.code !== 202) {
      summary.skipped.push(...(result.body.errors ?? []).map((e) => ({ username: e.accountId ?? '?', platform: '-', reason: e.error })));
      if (result.body.error) summary.message = `${summary.message} ${result.body.error}`.trim();
      continue;
    }
    const plan = (result.body.plan ?? []) as { status: string; phone: string }[];
    summary.queued.push({ batchKey, accounts: plan.filter((p) => p.status === 'QUEUED').length, phones: [...new Set(plan.map((p) => p.phone))] });
  }
  summary.message = `${summary.queued.reduce((n, q) => n + q.accounts, 0)} post(s) queued in ${summary.queued.length} batch(es)`;
  return summary;
}

let lastAttemptAt = 0;

/** Planner tick for the scheduler sweep: at most one attempt per interval, inside active hours only. */
export async function autoBatchTick(prisma: PrismaClient, now = new Date(), intervalMs = 5 * MIN): Promise<AutoBatchSummary | null> {
  if (!autoBatchEnabled()) return null;
  if (now.getTime() - lastAttemptAt < intervalMs) return null;
  const window = resolveActiveWindow(now);
  if (!window.within) return null;
  lastAttemptAt = now.getTime();
  return runAutoBatch(prisma, { now });
}
