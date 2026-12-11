/**
 * Account onboarding — the path from "handle typed in" to "verified session".
 *
 * Login itself stays human-controlled (the platform connectors never submit
 * passwords). What this service scales is everything around it:
 *   - one bulk cookie-bundle import with real preflight validation
 *   - an honest derived onboarding state per account
 *   - a non-blocking verification batch so 200 accounts do not run inside one
 *     HTTP request
 */
import { PrismaClient } from '@prisma/client';
import { encrypt } from '../utils/encryption';
import {
  accountPublicPayload,
  accountPublicSelect,
  normalizeAccountInput,
  normalizeImportedCookies,
} from '../utils/accountPayload';
import { logActivity } from './ActivityLogService';
import {
  createVerificationBatch,
  type BatchStore,
  type CreatedBatch,
  type VerificationQueueLike,
} from './VerificationBatchService';

const prisma = new PrismaClient();

export const DEFAULT_WORKSPACE_ID = 'workspace-default';
export const MAX_COOKIE_BUNDLE_ENTRIES = Math.max(
  1,
  Number(process.env.MAX_COOKIE_BUNDLE_ENTRIES || 200),
);
export const MAX_VERIFY_BATCH_ACCOUNTS = Math.max(
  1,
  Number(process.env.MAX_VERIFY_BATCH_ACCOUNTS || 200),
);

/** Cookies without which a browser session cannot work at all. */
const REQUIRED_COOKIES: Record<string, string[]> = {
  Instagram: ['sessionid', 'csrftoken', 'ds_user_id', 'mid'],
  TikTok: ['sessionid', 'sessionid_ss', 'ttwid'],
};

const SUPPORTED_PLATFORMS = new Set(['Instagram', 'TikTok']);

export type OnboardingState =
  | 'NO_SESSION'
  | 'UNVERIFIED'
  | 'VERIFIED'
  | 'NEEDS_RELOGIN'
  | 'CHECKPOINT'
  | 'EXPIRED'
  | 'PAUSED';

export const ONBOARDING_STATES: OnboardingState[] = [
  'NO_SESSION',
  'UNVERIFIED',
  'VERIFIED',
  'NEEDS_RELOGIN',
  'CHECKPOINT',
  'EXPIRED',
  'PAUSED',
];

export type OnboardingCounts = Record<OnboardingState, number>;

function emptyCounts(): OnboardingCounts {
  return {
    NO_SESSION: 0,
    UNVERIFIED: 0,
    VERIFIED: 0,
    NEEDS_RELOGIN: 0,
    CHECKPOINT: 0,
    EXPIRED: 0,
    PAUSED: 0,
  };
}

export function onboardingStateOf(account: {
  status?: string | null;
  cookies?: string | null;
  sessionHealth?: string | null;
}): OnboardingState {
  if (account.status === 'idle') return 'PAUSED';
  if (!account.cookies) return 'NO_SESSION';
  switch (account.sessionHealth) {
    case 'HEALTHY':
      return 'VERIFIED';
    case 'NEEDS_RELOGIN':
      return 'NEEDS_RELOGIN';
    case 'CHECKPOINT':
      return 'CHECKPOINT';
    case 'EXPIRED':
      return 'EXPIRED';
    default:
      return 'UNVERIFIED';
  }
}

export function requiredCookiesFor(platform: string): string[] {
  return REQUIRED_COOKIES[platform] ?? [];
}

export function missingRequiredCookies(platform: string, cookieNames: string[]): string[] {
  const present = new Set(cookieNames);
  return requiredCookiesFor(platform).filter((name) => !present.has(name));
}

function onboardingPlatformKey(platform: string): string {
  return platform === 'Tiktok' ? 'TikTok' : platform;
}

export interface OnboardingSummary {
  workspaceId: string;
  generatedAt: string;
  total: number;
  byPlatform: Record<string, OnboardingCounts>;
  totals: OnboardingCounts;
  needsAction: number;
}

export async function getOnboardingSummary(workspaceId = DEFAULT_WORKSPACE_ID): Promise<OnboardingSummary> {
  const rows = await prisma.socialAccount.findMany({
    where: { workspaceId },
    select: { platform: true, status: true, cookies: true, sessionHealth: true },
  });

  const byPlatform: Record<string, OnboardingCounts> = {};
  const totals = emptyCounts();
  for (const row of rows) {
    const platform = onboardingPlatformKey(row.platform);
    if (!byPlatform[platform]) byPlatform[platform] = emptyCounts();
    const state = onboardingStateOf(row);
    byPlatform[platform][state] += 1;
    totals[state] += 1;
  }

  const needsAction =
    totals.NO_SESSION + totals.NEEDS_RELOGIN + totals.CHECKPOINT + totals.EXPIRED;

  return {
    workspaceId,
    generatedAt: new Date().toISOString(),
    total: rows.length,
    byPlatform,
    totals,
    needsAction,
  };
}

export interface OnboardingListQuery {
  platform?: 'Instagram' | 'TikTok';
  state?: OnboardingState;
  search?: string;
  limit: number;
  offset: number;
}

export function parseOnboardingListQuery(query: Record<string, unknown>): OnboardingListQuery {
  const rawPlatform = typeof query.platform === 'string' ? query.platform.trim().toLowerCase() : '';
  let platform: 'Instagram' | 'TikTok' | undefined;
  if (rawPlatform === 'instagram') platform = 'Instagram';
  else if (rawPlatform === 'tiktok') platform = 'TikTok';
  else if (rawPlatform) throw new Error('platform must be Instagram or TikTok');

  const rawState = typeof query.state === 'string' ? query.state.trim().toUpperCase() : '';
  let state: OnboardingState | undefined;
  if (rawState) {
    if (!ONBOARDING_STATES.includes(rawState as OnboardingState)) {
      throw new Error(`state must be one of ${ONBOARDING_STATES.join(', ')}`);
    }
    state = rawState as OnboardingState;
  }

  const rawLimit = query.limit === undefined ? 25 : Number(query.limit);
  if (!Number.isFinite(rawLimit) || rawLimit < 1) throw new Error('limit must be a positive number');
  const rawOffset = query.offset === undefined ? 0 : Number(query.offset);
  if (!Number.isFinite(rawOffset) || rawOffset < 0) throw new Error('offset must be zero or a positive number');

  const search = typeof query.search === 'string' ? query.search.trim().replace(/^@+/, '') : '';

  return {
    platform,
    state,
    search: search || undefined,
    limit: Math.min(Math.floor(rawLimit), 100),
    offset: Math.floor(rawOffset),
  };
}

export async function listOnboarding(
  query: OnboardingListQuery,
  workspaceId = DEFAULT_WORKSPACE_ID,
): Promise<{ accounts: Array<Record<string, unknown> & { onboardingState: OnboardingState }>; total: number }> {
  const where: Record<string, unknown> = { workspaceId };
  if (query.platform === 'Instagram') where.platform = 'Instagram';
  if (query.platform === 'TikTok') where.platform = { in: ['TikTok', 'Tiktok'] };
  if (query.search) where.username = { contains: query.search };

  const rows = await prisma.socialAccount.findMany({
    where,
    // cookies is selected only to derive the onboarding state; accountPublicPayload
    // strips it before anything is returned.
    select: { ...accountPublicSelect, cookies: true } as any,
    orderBy: { createdAt: 'desc' },
  });

  const withState = rows.map((row: any) => ({
    ...accountPublicPayload(row),
    onboardingState: onboardingStateOf(row as any),
  }));

  const filtered = query.state
    ? withState.filter((row) => row.onboardingState === query.state)
    : withState;

  return {
    accounts: filtered.slice(query.offset, query.offset + query.limit),
    total: filtered.length,
  };
}

// ── Cookie bundle import ─────────────────────────────────────────────────

export interface BundleImportDeps {
  autoVerify?: boolean;
  queue?: VerificationQueueLike | null;
  store?: BatchStore;
  now?: () => Date;
  workspaceId?: string;
}

export interface BundleEntryResult {
  index: number;
  username: string;
  platform: string;
  action: 'created' | 'updated' | 'skipped';
  accountId?: string;
  cookieCount?: number;
  error?: string;
}

export interface BundleImportReport {
  created: number;
  updated: number;
  skipped: number;
  errors: Array<{ index: number; username: string; error: string }>;
  results: BundleEntryResult[];
  verification: (CreatedBatch & { skippedReason?: string }) | null;
}

interface ParsedBundleEntry {
  index: number;
  username: string;
  platform: string;
  encryptedCookies: string;
  cookieCount: number;
  brandTag?: string;
  email?: string;
  notes?: string;
}

function parseBundleEntries(entries: unknown): { parsed: ParsedBundleEntry[]; errors: Array<{ index: number; username: string; platform: string; error: string }> } {
  if (!Array.isArray(entries) || entries.length === 0) {
    throw new Error('bundle must be a non-empty array');
  }
  if (entries.length > MAX_COOKIE_BUNDLE_ENTRIES) {
    throw new Error(`bundle is limited to ${MAX_COOKIE_BUNDLE_ENTRIES} entries`);
  }

  const parsed: ParsedBundleEntry[] = [];
  const errors: Array<{ index: number; username: string; platform: string; error: string }> = [];
  const seen = new Map<string, number>();

  entries.forEach((raw, index) => {
    const entry = (raw ?? {}) as Record<string, unknown>;
    const usernameRaw = typeof entry.username === 'string' ? entry.username : '';
    const platformRaw = typeof entry.platform === 'string' ? entry.platform : '';
    try {
      const normalized = normalizeAccountInput({ username: entry.username, platform: entry.platform });
      if (!SUPPORTED_PLATFORMS.has(normalized.platform)) {
        throw new Error('Unsupported platform. Use Instagram or TikTok');
      }
      const normalizedCookies = normalizeImportedCookies(entry.cookies);
      const names = (JSON.parse(normalizedCookies.serialized) as Array<{ name: string }>).map((cookie) => cookie.name);
      const missing = missingRequiredCookies(normalized.platform, names);
      if (missing.length > 0) {
        throw new Error(`missing required ${normalized.platform} cookies: ${missing.join(', ')}`);
      }

      const dedupeKey = `${normalized.platform.toLowerCase()}:${normalized.username.toLowerCase()}`;
      if (seen.has(dedupeKey)) {
        throw new Error(`duplicate entry in bundle (already provided at index ${seen.get(dedupeKey)})`);
      }
      seen.set(dedupeKey, index);

      parsed.push({
        index,
        username: normalized.username,
        platform: normalized.platform,
        encryptedCookies: encrypt(normalizedCookies.serialized),
        cookieCount: normalizedCookies.cookieCount,
        brandTag: typeof entry.brandTag === 'string' && entry.brandTag.trim() ? entry.brandTag.trim() : undefined,
        email: typeof entry.email === 'string' && entry.email.trim() ? entry.email.trim() : undefined,
        notes: typeof entry.notes === 'string' && entry.notes.trim() ? entry.notes.trim() : undefined,
      });
    } catch (error) {
      errors.push({
        index,
        username: usernameRaw || `entry ${index + 1}`,
        platform: platformRaw,
        error: (error as Error).message,
      });
    }
  });

  return { parsed, errors };
}

export async function importCookieBundle(
  entries: unknown,
  deps: BundleImportDeps = {},
): Promise<BundleImportReport> {
  const workspaceId = deps.workspaceId || DEFAULT_WORKSPACE_ID;
  const now = deps.now ? deps.now() : new Date();
  const { parsed, errors } = parseBundleEntries(entries);

  const existingRows = await prisma.socialAccount.findMany({
    where: { workspaceId },
    select: { id: true, username: true, platform: true },
  });
  const existingByKey = new Map(
    existingRows.map((row) => [`${row.platform.toLowerCase() === 'tiktok' ? 'tiktok' : row.platform.toLowerCase()}:${row.username.toLowerCase()}`, row.id]),
  );

  const results: BundleEntryResult[] = [];
  const importedAccountIds: string[] = [];
  let created = 0;
  let updated = 0;

  for (const entry of parsed) {
    const key = `${entry.platform.toLowerCase()}:${entry.username.toLowerCase()}`;
    const existingId = existingByKey.get(key);
    const baseResult = {
      index: entry.index,
      username: entry.username,
      platform: entry.platform,
      cookieCount: entry.cookieCount,
    };

    try {
      if (existingId) {
        await prisma.socialAccount.update({
          where: { id: existingId },
          data: {
            cookies: entry.encryptedCookies,
            sessionHealth: 'UNKNOWN',
            sessionHealthReason: `Imported ${entry.cookieCount} cookies from bundle; verification required`,
            sessionHealthCheckedAt: null,
            status: 'warming_up',
            ...(entry.brandTag ? { brandTag: entry.brandTag } : {}),
            ...(entry.email ? { email: entry.email } : {}),
            ...(entry.notes ? { notes: entry.notes } : {}),
          },
        });
        updated += 1;
        importedAccountIds.push(existingId);
        results.push({ ...baseResult, action: 'updated', accountId: existingId });
      } else {
        const account = await prisma.socialAccount.create({
          data: {
            workspaceId,
            username: entry.username,
            platform: entry.platform,
            cookies: entry.encryptedCookies,
            sessionHealth: 'UNKNOWN',
            sessionHealthReason: `Imported ${entry.cookieCount} cookies from bundle; verification required`,
            status: 'warming_up',
            warmingDay: 0,
            warmingStartDate: now,
            ...(entry.brandTag ? { brandTag: entry.brandTag } : {}),
            ...(entry.email ? { email: entry.email } : {}),
            ...(entry.notes ? { notes: entry.notes } : {}),
          },
          select: { id: true },
        });
        existingByKey.set(key, account.id);
        created += 1;
        importedAccountIds.push(account.id);
        results.push({ ...baseResult, action: 'created', accountId: account.id });
      }
    } catch (error) {
      errors.push({ index: entry.index, username: entry.username, platform: entry.platform, error: (error as Error).message });
    }
  }

  for (const error of errors) {
    results.push({
      index: error.index,
      username: error.username,
      platform: error.platform,
      action: 'skipped',
      error: error.error,
    });
  }

  logActivity({
    workspaceId,
    type: 'session',
    entityType: 'workspace',
    entityId: workspaceId,
    action: 'cookie_bundle_imported',
    status: errors.length === 0 ? 'success' : 'warning',
    message: `Cookie bundle import: ${created} created, ${updated} updated, ${errors.length} rejected.`,
    metadata: {
      created,
      updated,
      rejected: errors.length,
      rejectedReasons: errors.slice(0, 20).map((error) => error.error),
    },
  });

  let verification: BundleImportReport['verification'] = null;
  const autoVerify = deps.autoVerify !== false;
  if (autoVerify && importedAccountIds.length > 0) {
    const batch = await createVerificationBatch(importedAccountIds, `bundle-import:${now.toISOString()}`, {
      queue: deps.queue,
      store: deps.store,
      now: () => now,
    });
    verification = batch.queued
      ? batch
      : { ...batch, skippedReason: 'REDIS_UNAVAILABLE' };
  }

  return {
    created,
    updated,
    skipped: errors.length,
    errors,
    results,
    verification,
  };
}

// ── Verification batches ─────────────────────────────────────────────────

export async function selectVerificationCandidates(params: {
  accountIds?: string[];
  platform?: string;
  limit?: number;
  workspaceId?: string;
}): Promise<{ accountIds: string[]; skipped: number }> {
  const workspaceId = params.workspaceId || DEFAULT_WORKSPACE_ID;

  if (params.accountIds && params.accountIds.length > 0) {
    const uniqueIds = [...new Set(params.accountIds.map(String).filter(Boolean))];
    const rows = await prisma.socialAccount.findMany({
      where: {
        id: { in: uniqueIds },
        workspaceId,
        cookies: { not: null },
        status: { not: 'idle' },
        platform: { in: ['Instagram', 'TikTok', 'Tiktok'] },
      },
      select: { id: true },
    });
    const eligible = new Set(rows.map((row) => row.id));
    const accountIds = uniqueIds.filter((id) => eligible.has(id));
    return { accountIds: accountIds.slice(0, MAX_VERIFY_BATCH_ACCOUNTS), skipped: uniqueIds.length - accountIds.length };
  }

  const where: Record<string, unknown> = {
    workspaceId,
    cookies: { not: null },
    status: { not: 'idle' },
    platform: { in: ['Instagram', 'TikTok', 'Tiktok'] },
  };
  if (params.platform) {
    const key = params.platform.toLowerCase();
    if (key !== 'instagram' && key !== 'tiktok') {
      throw new Error('platform must be Instagram or TikTok');
    }
    where.platform = key === 'instagram' ? 'Instagram' : { in: ['TikTok', 'Tiktok'] };
  }

  const rows = await prisma.socialAccount.findMany({
    where,
    select: { id: true },
    orderBy: { createdAt: 'asc' },
  });
  const limit = Math.min(params.limit && params.limit > 0 ? params.limit : MAX_VERIFY_BATCH_ACCOUNTS, MAX_VERIFY_BATCH_ACCOUNTS);
  return {
    accountIds: rows.slice(0, limit).map((row) => row.id),
    skipped: Math.max(0, rows.length - limit),
  };
}
