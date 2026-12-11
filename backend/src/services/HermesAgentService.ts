/**
 * HermesAgentService — the agent-facing control surface for social operations.
 *
 * Contract rules (see docs/AGENT_API.md):
 *   - no social cookie, password, email, or proxy credential is ever returned
 *     through this surface; agents work with account ids + health, not secrets
 *   - every queued post goes through the same Postability gate, the same
 *     per-post idempotency key, and the same BullMQ job payload as the dashboard
 *   - nothing here opens a browser directly; publishing stays in the worker
 */
import { PrismaClient } from '@prisma/client';
import * as crypto from 'crypto';
import * as fs from 'fs';
import * as path from 'path';
import { spinCaptions } from './CaptionSpinnerService';
import {
  filterPostableAccounts,
  isAutomatedPlatform,
  logSkippedUnhealthyAccounts,
  type SkippedAccount,
} from './PostabilityService';
import { logActivity } from './ActivityLogService';
import { HUMAN_ACTIVE_WINDOW, HUMAN_CONFIG, POSTING_DAILY_CAP_PER_MACHINE, POSTING_WORKER_CONCURRENCY } from '../config/pacing';

const prisma = new PrismaClient();

export const HERMES_AGENT_SUBMIT_SCOPE = 'hermes.agent.post-submit';

const DEFAULT_PAGE_SIZE = 25;
const MAX_PAGE_SIZE = 100;
const DEFAULT_DELAY_MINUTES = 15;
const DEFAULT_DELAY_MAX_MINUTES = 45;
const MAX_DELAY_MINUTES = 24 * 60;
const MAX_CAPTION_LENGTH = 2200;
const MAX_HASHTAGS = 30;
const MAX_FUTURE_SCHEDULE_DAYS = 30;

function positiveIntEnv(name: string, fallback: number): number {
  const parsed = Number(process.env[name]);
  return Number.isFinite(parsed) && parsed > 0 ? Math.floor(parsed) : fallback;
}

export const HERMES_AGENT_MAX_ACCOUNTS_PER_SUBMIT = positiveIntEnv('HERMES_AGENT_MAX_ACCOUNTS_PER_SUBMIT', 20);

const VIDEO_EXTENSIONS = new Set(['.mp4', '.mov', '.avi', '.webm', '.mkv']);
const ALLOWED_MEDIA_EXTENSIONS = new Set([
  ...VIDEO_EXTENSIONS,
  '.jpg',
  '.jpeg',
  '.png',
  '.webp',
  '.gif',
]);

const HEALTH_VALUES = new Set(['HEALTHY', 'UNKNOWN', 'NEEDS_RELOGIN', 'CHECKPOINT', 'EXPIRED', 'PAUSED']);

export class HermesAgentValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'HermesAgentValidationError';
  }
}

function fail(message: string): never {
  throw new HermesAgentValidationError(message);
}

// ── Safe account views ─────────────────────────────────────────────────────

export interface HermesAgentAccountView {
  id: string;
  username: string;
  platform: string;
  status: string;
  brandTag: string | null;
  warmingDay: number;
  lastActive: string | null;
  sessionHealth: string;
  sessionHealthReason: string | null;
  sessionHealthCheckedAt: string | null;
  hasSession: boolean;
  createdAt: string;
}

export function hermesAgentAccountView(account: {
  id: string;
  username: string;
  platform: string;
  status?: string | null;
  brandTag?: string | null;
  warmingDay?: number | null;
  lastActive?: Date | null;
  sessionHealth?: string | null;
  sessionHealthReason?: string | null;
  sessionHealthCheckedAt?: Date | null;
  cookies?: string | null;
  createdAt?: Date | null;
}): HermesAgentAccountView {
  return {
    id: account.id,
    username: account.username,
    platform: account.platform,
    status: account.status ?? 'unknown',
    brandTag: account.brandTag ?? null,
    warmingDay: account.warmingDay ?? 0,
    lastActive: account.lastActive ? account.lastActive.toISOString() : null,
    sessionHealth: account.sessionHealth ?? 'UNKNOWN',
    sessionHealthReason: account.sessionHealthReason ?? null,
    sessionHealthCheckedAt: account.sessionHealthCheckedAt
      ? account.sessionHealthCheckedAt.toISOString()
      : null,
    hasSession: Boolean(account.cookies),
    createdAt: account.createdAt ? account.createdAt.toISOString() : new Date(0).toISOString(),
  };
}

export interface AccountsQuery {
  platform?: 'Instagram' | 'TikTok';
  health: string[];
  status?: string;
  search?: string;
  limit: number;
  offset: number;
}

export function parseAccountsQuery(query: Record<string, unknown>): AccountsQuery {
  const rawPlatform = typeof query.platform === 'string' ? query.platform.trim() : '';
  let platform: 'Instagram' | 'TikTok' | undefined;
  if (rawPlatform) {
    const key = rawPlatform.toLowerCase();
    if (key === 'instagram') platform = 'Instagram';
    else if (key === 'tiktok') platform = 'TikTok';
    else fail('platform must be Instagram or TikTok');
  }

  const rawHealth = typeof query.health === 'string' ? query.health : '';
  const health = rawHealth
    .split(',')
    .map((value) => value.trim().toUpperCase())
    .filter(Boolean);
  for (const value of health) {
    if (!HEALTH_VALUES.has(value)) fail(`health contains an unsupported value: ${value}`);
  }

  const rawLimit = query.limit === undefined ? DEFAULT_PAGE_SIZE : Number(query.limit);
  if (!Number.isFinite(rawLimit) || rawLimit < 1) fail('limit must be a positive number');
  const limit = Math.min(Math.floor(rawLimit), MAX_PAGE_SIZE);

  const rawOffset = query.offset === undefined ? 0 : Number(query.offset);
  if (!Number.isFinite(rawOffset) || rawOffset < 0) fail('offset must be zero or a positive number');

  const rawStatus = typeof query.status === 'string' ? query.status.trim() : '';
  const rawSearch = typeof query.search === 'string' ? query.search.trim().replace(/^@+/, '') : '';

  return {
    platform,
    health,
    status: rawStatus || undefined,
    search: rawSearch || undefined,
    limit,
    offset: Math.floor(rawOffset),
  };
}

export function accountQueryWhere(query: AccountsQuery) {
  const where: Record<string, unknown> = {};
  if (query.platform === 'Instagram') where.platform = 'Instagram';
  if (query.platform === 'TikTok') where.platform = { in: ['TikTok', 'Tiktok'] };
  if (query.health.length > 0) where.sessionHealth = { in: query.health };
  if (query.status) where.status = query.status;
  if (query.search) where.username = { contains: query.search };
  return where;
}

// ── Media references ───────────────────────────────────────────────────────

export interface NormalizedMedia {
  /** Value handed to the worker in mediaUrls[0]: an https URL or /uploads/<file>. */
  reference: string;
  filename: string;
  kind: 'remote' | 'uploads';
  /** Absolute path for local uploads so the worker never has to guess. */
  absolutePath?: string;
  extension: string;
}

function sanitizeFilename(candidate: string): string {
  const decoded = path.basename(decodeURIComponent(candidate)).replace(/[^a-zA-Z0-9._-]/g, '_');
  return decoded || '';
}

export function normalizeAgentMedia(raw: unknown): NormalizedMedia {
  const value = typeof raw === 'string' ? raw.trim() : '';
  if (!value) fail('mediaUrl is required (https media URL or /uploads/<filename>)');
  if (value.length > 2000) fail('mediaUrl is too long');

  if (/^https?:\/\//i.test(value)) {
    let parsed: URL;
    try {
      parsed = new URL(value);
    } catch {
      fail('mediaUrl is not a valid URL');
    }
    const candidate = parsed.searchParams.get('filename') || parsed.pathname.split('/').pop() || '';
    const filename = sanitizeFilename(candidate);
    if (!filename) fail('mediaUrl does not contain a usable filename');
    const extension = path.extname(filename).toLowerCase();
    if (!ALLOWED_MEDIA_EXTENSIONS.has(extension)) {
      fail(`Unsupported media type "${extension || 'unknown'}" — use jpg, jpeg, png, webp, gif, mp4, mov, avi, webm or mkv`);
    }
    return { reference: value, filename, kind: 'remote', extension };
  }

  const normalized = value.replace(/\\/g, '/');
  if (normalized.includes('..')) fail('mediaUrl must not contain ".."');
  const filename = normalized.startsWith('/uploads/')
    ? normalized.slice('/uploads/'.length)
    : normalized;
  if (filename.includes('/')) {
    fail('mediaUrl must be a media URL or a bare filename inside uploads/, not a filesystem path');
  }
  const safe = sanitizeFilename(filename);
  if (!safe) fail('mediaUrl does not contain a usable filename');
  const extension = path.extname(safe).toLowerCase();
  if (!ALLOWED_MEDIA_EXTENSIONS.has(extension)) {
    fail(`Unsupported media type "${extension || 'unknown'}" — use jpg, jpeg, png, webp, gif, mp4, mov, avi, webm or mkv`);
  }
  const absolutePath = path.join(process.cwd(), 'uploads', safe);
  if (!fs.existsSync(absolutePath)) {
    fail(`Upload not found: ${safe}. Upload it first (POST /api/posts/bulk or /api/rock-social/upload) or pass an https mediaUrl.`);
  }
  return {
    reference: `/uploads/${safe}`,
    filename: safe,
    kind: 'uploads',
    absolutePath,
    extension,
  };
}

export function isVideoExtension(extension: string): boolean {
  return VIDEO_EXTENSIONS.has(extension.toLowerCase());
}

// ── Submit input ──────────────────────────────────────────────────────────

export interface AgentSubmitInput {
  workspaceId: string;
  accountIds: string[];
  caption: string;
  hashtags: string[];
  media: NormalizedMedia;
  scheduleAt: Date | null;
  delayMinMinutes: number;
  delayMaxMinutes: number;
  spinCaptions: boolean;
  allowUnhealthy: boolean;
  campaignId: string | null;
}

function parseDelayMinutes(value: unknown, fallback: number, label: string): number {
  if (value === undefined || value === null || value === '') return fallback;
  const parsed = Number(value);
  if (!Number.isFinite(parsed) || parsed < 0 || parsed > MAX_DELAY_MINUTES) {
    fail(`${label} must be between 0 and ${MAX_DELAY_MINUTES} minutes`);
  }
  return parsed;
}

export function buildAgentSubmitInput(body: Record<string, unknown>, now = new Date()): AgentSubmitInput {
  const rawAccountIds = body.accountIds;
  if (!Array.isArray(rawAccountIds) || rawAccountIds.length === 0) fail('accountIds must be a non-empty array');
  const accountIds = [...new Set(rawAccountIds.map((value) => String(value).trim()).filter(Boolean))];
  if (accountIds.length === 0) fail('accountIds must contain at least one account id');
  if (accountIds.length > HERMES_AGENT_MAX_ACCOUNTS_PER_SUBMIT) {
    fail(`accountIds is limited to ${HERMES_AGENT_MAX_ACCOUNTS_PER_SUBMIT} accounts per submit`);
  }

  const caption = typeof body.caption === 'string' ? body.caption.trim() : '';
  if (!caption) fail('caption is required');
  if (caption.length > MAX_CAPTION_LENGTH) fail(`caption is limited to ${MAX_CAPTION_LENGTH} characters`);

  const rawHashtags = body.hashtags;
  let hashtags: string[] = [];
  if (rawHashtags !== undefined && rawHashtags !== null) {
    if (!Array.isArray(rawHashtags)) fail('hashtags must be an array of strings');
    hashtags = rawHashtags
      .map((value) => String(value).trim().replace(/^#+/, ''))
      .filter(Boolean)
      .map((tag) => `#${tag.replace(/\s+/g, '')}`);
    if (hashtags.length > MAX_HASHTAGS) fail(`hashtags is limited to ${MAX_HASHTAGS} entries`);
    hashtags = [...new Set(hashtags)];
  }

  const media = normalizeAgentMedia(body.mediaUrl);

  let scheduleAt: Date | null = null;
  if (body.scheduleAt !== undefined && body.scheduleAt !== null && body.scheduleAt !== '') {
    const parsed = new Date(String(body.scheduleAt));
    if (Number.isNaN(parsed.getTime())) fail('scheduleAt must be an ISO date-time');
    if (parsed.getTime() < now.getTime() - 60_000) fail('scheduleAt must be in the future');
    if (parsed.getTime() > now.getTime() + MAX_FUTURE_SCHEDULE_DAYS * 24 * 60 * 60 * 1000) {
      fail(`scheduleAt may be at most ${MAX_FUTURE_SCHEDULE_DAYS} days ahead`);
    }
    scheduleAt = parsed;
  }

  const delayMinMinutes = parseDelayMinutes(body.delayMinMinutes, DEFAULT_DELAY_MINUTES, 'delayMinMinutes');
  const delayMaxMinutes = parseDelayMinutes(body.delayMaxMinutes, DEFAULT_DELAY_MAX_MINUTES, 'delayMaxMinutes');
  if (delayMaxMinutes < delayMinMinutes) fail('delayMaxMinutes must be greater than or equal to delayMinMinutes');

  const workspaceId = typeof body.workspaceId === 'string' && body.workspaceId.trim()
    ? body.workspaceId.trim()
    : 'workspace-default';

  const campaignId = typeof body.campaignId === 'string' && body.campaignId.trim()
    ? body.campaignId.trim()
    : null;

  return {
    workspaceId,
    accountIds,
    caption,
    hashtags,
    media,
    scheduleAt,
    delayMinMinutes,
    delayMaxMinutes,
    spinCaptions: body.spinCaptions === true || body.spinCaptions === 'true',
    allowUnhealthy: body.allowUnhealthy === true || body.allowUnhealthy === 'true',
    campaignId,
  };
}

/** Stable identity for durable idempotency of one submit request. */
export function agentSubmitRequestHash(input: AgentSubmitInput): Record<string, unknown> {
  return {
    workspaceId: input.workspaceId,
    accountIds: input.accountIds,
    caption: input.caption,
    hashtags: input.hashtags,
    media: { filename: input.media.filename, reference: input.media.reference },
    scheduleAt: input.scheduleAt ? input.scheduleAt.toISOString() : null,
    delayMinMinutes: input.delayMinMinutes,
    delayMaxMinutes: input.delayMaxMinutes,
    spinCaptions: input.spinCaptions,
    allowUnhealthy: input.allowUnhealthy,
    campaignId: input.campaignId,
  };
}

// ── Submit ────────────────────────────────────────────────────────────────

export interface AgentQueueLike {
  add(name: string, data: Record<string, unknown>, options?: Record<string, unknown>): Promise<unknown>;
}

export interface AgentSubmissionView {
  postId: string;
  accountId: string;
  username: string;
  platform: string;
  status: string;
  scheduleAt: string | null;
  scheduledDelayMinutes: number;
  contentPreview: string;
}

export interface AgentSubmitResult {
  submissions: AgentSubmissionView[];
  skippedAccounts: SkippedAccount[];
  skippedCount: number;
  duplicateSkippedCount: number;
  redisAvailable: boolean;
  delaySettings: { minMinutes: number; maxMinutes: number };
  media: { filename: string; kind: 'remote' | 'uploads' };
}

function randomDelayMs(minMinutes: number, maxMinutes: number): number {
  const minMs = Math.round(minMinutes * 60 * 1000);
  const maxMs = Math.round(maxMinutes * 60 * 1000);
  if (maxMs <= minMs) return Math.max(0, minMs);
  return Math.floor(Math.random() * (maxMs - minMs + 1)) + minMs;
}

function minutesFromMs(ms: number): number {
  return Math.round((ms / 60 / 1000) * 100) / 100;
}

/**
 * Stable identity for one logical submission.
 *
 * The random stagger delay must NEVER feed the idempotency key: a replay of the
 * same request would then draw a different delay and slip past the unique
 * constraint as a duplicate post. Identity is the request's own Idempotency-Key
 * when present, otherwise the explicit schedule, otherwise the submission minute.
 */
function submissionSeed(input: AgentSubmitInput, now: Date, explicitSeed?: string): string {
  if (explicitSeed) return `request:${explicitSeed}`;
  if (input.scheduleAt) return `scheduled:${input.scheduleAt.toISOString()}`;
  const minuteFloor = Math.floor(now.getTime() / 60_000) * 60_000;
  return `immediate:${new Date(minuteFloor).toISOString()}`;
}

function agentPostIdentityKey(input: AgentSubmitInput, accountId: string, content: string, seed: string): string {
  return crypto
    .createHash('sha256')
    .update([accountId.trim(), input.media.filename.trim(), content.replace(/\r\n/g, '\n').trim(), (input.campaignId ?? 'direct').trim(), seed].join('|'))
    .digest('hex');
}

export async function submitAgentPosts(
  input: AgentSubmitInput,
  deps: { queue?: AgentQueueLike | null; now?: () => Date; idempotencySeed?: string } = {},
): Promise<AgentSubmitResult> {
  const queue = deps.queue ?? null;
  const now = deps.now ? deps.now() : new Date();
  const seed = submissionSeed(input, now, deps.idempotencySeed);

  const healthFilter = await filterPostableAccounts(input.accountIds, input.allowUnhealthy);
  let postableIds = healthFilter.postableAccountIds;
  const skippedAccounts: SkippedAccount[] = [...healthFilter.skippedAccounts];
  logSkippedUnhealthyAccounts(input.workspaceId, healthFilter.skippedAccounts, 'hermes-agent');

  // Platform/media preflight: do not queue jobs that the connector will reject.
  if (postableIds.length > 0) {
    const rows = await prisma.socialAccount.findMany({
      where: { id: { in: postableIds } },
      select: { id: true, username: true, platform: true, sessionHealth: true, sessionHealthCheckedAt: true },
    });
    const byId = new Map(rows.map((row) => [row.id, row]));
    const video = isVideoExtension(input.media.extension);
    const accepted: string[] = [];
    for (const accountId of postableIds) {
      const row = byId.get(accountId);
      if (!row) {
        skippedAccounts.push({
          accountId,
          username: accountId,
          platform: 'unknown',
          health: 'UNKNOWN',
          reason: 'Account not found in this workspace',
          checkedAt: null,
        });
        continue;
      }
      if (!isAutomatedPlatform(row.platform)) {
        skippedAccounts.push({
          accountId,
          username: row.username,
          platform: row.platform,
          health: row.sessionHealth ?? 'UNKNOWN',
          reason: `Platform "${row.platform}" posting automation is not implemented`,
          checkedAt: row.sessionHealthCheckedAt ?? null,
        });
        continue;
      }
      if (!video && (row.platform === 'TikTok' || row.platform === 'Tiktok')) {
        skippedAccounts.push({
          accountId,
          username: row.username,
          platform: row.platform,
          health: row.sessionHealth ?? 'UNKNOWN',
          reason: 'TikTok requires a video file (mp4/mov/webm/mkv), not an image',
          checkedAt: row.sessionHealthCheckedAt ?? null,
        });
        continue;
      }
      accepted.push(accountId);
    }
    postableIds = accepted;
  }

  if (postableIds.length === 0) {
    return {
      submissions: [],
      skippedAccounts,
      skippedCount: skippedAccounts.length,
      duplicateSkippedCount: 0,
      redisAvailable: Boolean(queue),
      delaySettings: { minMinutes: input.delayMinMinutes, maxMinutes: input.delayMaxMinutes },
      media: { filename: input.media.filename, kind: input.media.kind },
    };
  }

  const usernameRows = await prisma.socialAccount.findMany({
    where: { id: { in: postableIds } },
    select: { id: true, username: true, platform: true },
  });
  const accountById = new Map(usernameRows.map((row) => [row.id, row]));

  const captions = input.spinCaptions
    ? await spinCaptions(input.caption, input.hashtags, postableIds.length)
    : postableIds.map(() => ({ caption: input.caption, hashtags: input.hashtags.join(' ') }));

  const submissions: AgentSubmissionView[] = [];
  let duplicateSkippedCount = 0;
  let cumulativeDelay = 0;

  if (input.scheduleAt) {
    const targetTime = input.scheduleAt.getTime();
    cumulativeDelay = Math.max(0, targetTime - now.getTime());
  }

  for (let index = 0; index < postableIds.length; index += 1) {
    const accountId = postableIds[index];
    const account = accountById.get(accountId);
    const username = account?.username || accountId;
    const platform = account?.platform || 'unknown';
    const spin = captions[index] ?? { caption: input.caption, hashtags: input.hashtags.join(' ') };
    const finalContent = [spin.caption, spin.hashtags].filter(Boolean).join('\n\n');
    const scheduledTime = cumulativeDelay > 0 ? new Date(now.getTime() + cumulativeDelay) : null;
    const delayMs = Math.max(0, scheduledTime ? scheduledTime.getTime() - now.getTime() : 0);

    const idempotencyKey = agentPostIdentityKey(input, accountId, finalContent, seed);

    let post: { id: string; status: string };
    try {
      post = await prisma.post.create({
        data: {
          workspaceId: input.workspaceId,
          content: finalContent,
          mediaUrls: JSON.stringify([input.media.reference]),
          accountIds: JSON.stringify([accountId]),
          status: cumulativeDelay > 0 ? 'scheduled' : 'pending',
          scheduleAt: scheduledTime,
          idempotencyKey,
        },
        select: { id: true, status: true },
      });
    } catch (error: any) {
      if (error?.code === 'P2002') {
        duplicateSkippedCount += 1;
        logActivity({
          workspaceId: input.workspaceId,
          type: 'posting',
          entityType: 'post',
          entityId: 'duplicate-skipped',
          accountId,
          action: 'duplicate_job_skipped',
          status: 'skipped',
          message: `Duplicate job skipped for @${username} (idempotency key conflict)`,
          metadata: { idempotencyKey, username, source: 'hermes-agent' },
        });
        const gap = randomDelayMs(input.delayMinMinutes, input.delayMaxMinutes);
        cumulativeDelay += gap;
        continue;
      }
      throw error;
    }

    logActivity({
      workspaceId: input.workspaceId,
      type: 'posting',
      entityType: 'post',
      entityId: post.id,
      accountId,
      action: 'posting_job_created',
      status: 'created',
      message: `Posting job created for @${username} via Hermes agent boundary`,
      metadata: { jobId: post.id, idempotencyKey, username, source: 'hermes-agent' },
    });

    if (queue) {
      const jobData: Record<string, unknown> = {
        postId: post.id,
        accountId,
        content: finalContent,
        mediaUrls: [input.media.reference],
        spinIndex: index,
      };
      if (input.media.absolutePath) jobData.mediaLocalPath = input.media.absolutePath;
      await queue.add('postJob', jobData, {
        attempts: 3,
        backoff: { type: 'exponential', delay: 30000 },
        delay: delayMs,
      });
      logActivity({
        workspaceId: input.workspaceId,
        type: 'queue',
        entityType: 'post',
        entityId: post.id,
        accountId,
        action: 'job_queued',
        status: 'queued',
        message: `Posting job queued for @${username} via Hermes agent boundary`,
        metadata: { source: 'hermes-agent', delayMs, spinIndex: index },
      });
    } else {
      // Same rule as the dashboard path: never bypass account locks or budgets
      // when Redis is unavailable — persist the intent for reconciliation.
      await prisma.post.update({
        where: { id: post.id },
        data: {
          status: 'pending',
          results: JSON.stringify({
            [accountId]: { status: 'QUEUE_UNAVAILABLE', error: 'EXECUTION_NOT_STARTED' },
          }),
        },
      });
      logActivity({
        workspaceId: input.workspaceId,
        type: 'queue',
        entityType: 'post',
        entityId: post.id,
        accountId,
        action: 'queue_unavailable_execution_not_started',
        status: 'warning',
        message: `Publishing was not started for @${username} because the safe queue is unavailable.`,
        metadata: { source: 'hermes-agent' },
      });
    }

    submissions.push({
      postId: post.id,
      accountId,
      username,
      platform,
      status: post.status,
      scheduleAt: scheduledTime ? scheduledTime.toISOString() : null,
      scheduledDelayMinutes: 0,
      contentPreview: finalContent.length > 120 ? `${finalContent.slice(0, 120)}…` : finalContent,
    });

    const gap = randomDelayMs(input.delayMinMinutes, input.delayMaxMinutes);
    submissions[submissions.length - 1].scheduledDelayMinutes = minutesFromMs(gap);
    cumulativeDelay += gap;
  }

  return {
    submissions,
    skippedAccounts,
    skippedCount: skippedAccounts.length,
    duplicateSkippedCount,
    redisAvailable: Boolean(queue),
    delaySettings: { minMinutes: input.delayMinMinutes, maxMinutes: input.delayMaxMinutes },
    media: { filename: input.media.filename, kind: input.media.kind },
  };
}

// ── Post / queue read models ─────────────────────────────────────────────

export interface AgentPostView {
  id: string;
  status: string;
  scheduleAt: string | null;
  postedAt: string | null;
  createdAt: string;
  updatedAt: string;
  accountIds: string[];
  mediaFiles: string[];
  contentPreview: string;
  results: Record<string, unknown>;
}

export function hermesAgentPostView(post: {
  id: string;
  status: string;
  scheduleAt: Date | null;
  postedAt: Date | null;
  createdAt: Date;
  updatedAt: Date;
  accountIds: string | null;
  mediaUrls: string | null;
  content: string;
  results: string | null;
}): AgentPostView {
  const parse = <T>(raw: string | null, fallback: T): T => {
    if (!raw) return fallback;
    try {
      return JSON.parse(raw) as T;
    } catch {
      return fallback;
    }
  };
  return {
    id: post.id,
    status: post.status,
    scheduleAt: post.scheduleAt ? post.scheduleAt.toISOString() : null,
    postedAt: post.postedAt ? post.postedAt.toISOString() : null,
    createdAt: post.createdAt.toISOString(),
    updatedAt: post.updatedAt.toISOString(),
    accountIds: parse<string[]>(post.accountIds, []),
    mediaFiles: parse<string[]>(post.mediaUrls, []),
    contentPreview: post.content.length > 240 ? `${post.content.slice(0, 240)}…` : post.content,
    results: parse<Record<string, unknown>>(post.results, {}),
  };
}

export async function listAgentPosts(params: {
  status?: string;
  accountId?: string;
  limit: number;
  offset: number;
}): Promise<{ posts: AgentPostView[]; total: number }> {
  const where: Record<string, unknown> = {};
  if (params.status) where.status = params.status;
  if (params.accountId) where.accountIds = { contains: params.accountId };
  const [total, rows] = await Promise.all([
    prisma.post.count({ where }),
    prisma.post.findMany({
      where,
      orderBy: { createdAt: 'desc' },
      skip: params.offset,
      take: params.limit,
    }),
  ]);
  return { posts: rows.map(hermesAgentPostView), total };
}

export async function getAgentPost(id: string): Promise<AgentPostView | null> {
  const post = await prisma.post.findUnique({ where: { id } });
  return post ? hermesAgentPostView(post) : null;
}

// ── Capacity ─────────────────────────────────────────────────────────────

export interface AgentQueueCounts {
  wait: number;
  active: number;
  delayed: number;
  failed: number;
  completed: number;
}

export interface AgentCapacityView {
  generatedAt: string;
  automationEnabled: boolean;
  workerMode: string;
  redis: { reachable: boolean; queue: AgentQueueCounts | null };
  browser: { activeContexts: number; activePages: number };
  inventory: {
    total: number;
    byPlatform: Record<string, number>;
    byHealth: Record<string, number>;
    postable: number;
    withoutSession: number;
  };
  limits: {
    workerConcurrency: number;
    throttleSeconds: { min: number; max: number };
    batchDelaySeconds: number;
    batchSize: number;
    maxPerAccountPerDay: number;
    maxAccountsPerSubmit: number;
    dailyPostingCapPerMachine: number;
  };
  dailyCapacity: {
    cap: number;
    usedToday: number | null;
    remaining: number | null;
  };
  activeHours: {
    timeZone: string;
    window: string;
    enforcedByPostingWorker: boolean;
    withinWindowNow: boolean;
  };
}

function isWithinActiveWindow(now = new Date()): boolean {
  const wibMinutes = (now.getUTCHours() * 60 + now.getUTCMinutes() + 7 * 60) % (24 * 60);
  const wibHour = Math.floor(wibMinutes / 60);
  return wibHour >= HUMAN_ACTIVE_WINDOW.startHour && wibHour < HUMAN_ACTIVE_WINDOW.endHour;
}

/**
 * Redis may be down or unreachable; a capacity read must never hang the HTTP
 * handler, so the queue probe is bounded.
 */
async function withTimeout<T>(promise: Promise<T>, timeoutMs: number): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('QUEUE_PROBE_TIMEOUT')), timeoutMs);
    promise.then(
      (value) => { clearTimeout(timer); resolve(value); },
      (error) => { clearTimeout(timer); reject(error); },
    );
  });
}

export async function buildAgentCapacity(deps: {
  queue?: { getJobCounts(...states: string[]): Promise<Record<string, number>> } | null;
  browserMetrics?: { activeContexts: number; activePages: number };
  usedTodayProbe?: () => Promise<number>;
} = {}): Promise<AgentCapacityView> {
  const [total, byPlatformRows, byHealthRows, withoutSession] = await Promise.all([
    prisma.socialAccount.count({ where: { workspaceId: 'workspace-default' } }),
    prisma.socialAccount.groupBy({ by: ['platform'], _count: { _all: true } }),
    prisma.socialAccount.groupBy({ by: ['sessionHealth'], _count: { _all: true } }),
    prisma.socialAccount.count({ where: { workspaceId: 'workspace-default', cookies: null } }),
  ]);

  let queueCounts: AgentQueueCounts | null = null;
  let redisReachable = false;
  if (deps.queue) {
    try {
      const counts = await withTimeout(deps.queue.getJobCounts('wait', 'active', 'delayed', 'failed', 'completed'), 2500);
      queueCounts = {
        wait: counts.wait ?? 0,
        active: counts.active ?? 0,
        delayed: counts.delayed ?? 0,
        failed: counts.failed ?? 0,
        completed: counts.completed ?? 0,
      };
      redisReachable = true;
    } catch {
      redisReachable = false;
    }
  }

  const byPlatform: Record<string, number> = {};
  for (const row of byPlatformRows) {
    const key = row.platform === 'Tiktok' ? 'TikTok' : row.platform;
    byPlatform[key] = (byPlatform[key] ?? 0) + row._count._all;
  }
  const byHealth: Record<string, number> = {};
  for (const row of byHealthRows) {
    const key = row.sessionHealth || 'UNKNOWN';
    byHealth[key] = (byHealth[key] ?? 0) + row._count._all;
  }

  let usedToday: number | null = null;
  if (deps.usedTodayProbe) {
    try {
      usedToday = await withTimeout(deps.usedTodayProbe(), 2500);
    } catch {
      usedToday = null;
    }
  }

  return {
    generatedAt: new Date().toISOString(),
    automationEnabled: process.env.AUTOMATION_ENABLED === 'true',
    workerMode: process.env.RUN_WORKERS_SEPARATELY === 'true' ? 'separate' : 'in-process',
    redis: { reachable: redisReachable, queue: queueCounts },
    browser: deps.browserMetrics ?? { activeContexts: 0, activePages: 0 },
    inventory: {
      total,
      byPlatform,
      byHealth,
      postable: (byHealth.HEALTHY ?? 0) + (byHealth.UNKNOWN ?? 0),
      withoutSession,
    },
    limits: {
      workerConcurrency: POSTING_WORKER_CONCURRENCY,
      throttleSeconds: { min: HUMAN_CONFIG.throttle.min, max: HUMAN_CONFIG.throttle.max },
      batchDelaySeconds: HUMAN_CONFIG.batchDelay,
      batchSize: HUMAN_CONFIG.maxBatchSize,
      maxPerAccountPerDay: HUMAN_CONFIG.maxPerAccountPerDay,
      maxAccountsPerSubmit: HERMES_AGENT_MAX_ACCOUNTS_PER_SUBMIT,
      dailyPostingCapPerMachine: POSTING_DAILY_CAP_PER_MACHINE,
    },
    dailyCapacity: {
      cap: POSTING_DAILY_CAP_PER_MACHINE,
      usedToday,
      remaining: usedToday === null ? null : Math.max(0, POSTING_DAILY_CAP_PER_MACHINE - usedToday),
    },
    activeHours: {
      timeZone: HUMAN_ACTIVE_WINDOW.timeZone,
      window: `${String(HUMAN_ACTIVE_WINDOW.startHour).padStart(2, '0')}:00-${String(HUMAN_ACTIVE_WINDOW.endHour).padStart(2, '0')}:00`,
      enforcedByPostingWorker: true,
      withinWindowNow: isWithinActiveWindow(),
    },
  };
}
