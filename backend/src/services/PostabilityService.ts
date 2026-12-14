/**
 * Postability gate — one implementation for every posting entry point.
 *
 * Both the dashboard routes (/api/posts/*) and the agent boundary
 * (/internal/hermes/posts) must agree on which accounts are safe to post to.
 * Keep this module dependency-light so importing it never starts a worker.
 */
import { PrismaClient } from '@prisma/client';
import { sessionHealthService } from './SessionHealthService';
import { logActivity } from './ActivityLogService';

const prisma = new PrismaClient();

export function parseBooleanFlag(value: unknown): boolean {
  return value === true || value === 'true' || value === '1';
}

// Only Instagram and TikTok have browser connectors today.
const AUTOMATED_PLATFORMS = new Set(['Instagram', 'TikTok', 'Tiktok']);

export function isAutomatedPlatform(platform: string | null | undefined): boolean {
  return Boolean(platform && AUTOMATED_PLATFORMS.has(platform));
}

export interface SkippedAccount {
  accountId: string;
  username: string;
  platform: string;
  health: string;
  reason: string;
  checkedAt: Date | null;
}

export async function filterPostableAccounts(
  accountIds: string[],
  allowUnhealthy: boolean,
): Promise<{ postableAccountIds: string[]; skippedAccounts: SkippedAccount[] }> {
  const uniqueIds = [...new Set(accountIds.filter(Boolean))];
  if (allowUnhealthy) {
    return { postableAccountIds: uniqueIds, skippedAccounts: [] };
  }

  const accounts = await prisma.socialAccount.findMany({
    where: { id: { in: uniqueIds } },
    select: {
      id: true,
      username: true,
      platform: true,
      executionEngine: true,
      sessionHealth: true,
      sessionHealthReason: true,
      sessionHealthCheckedAt: true,
    },
  });
  const byId = new Map(accounts.map((account) => [account.id, account]));
  const skippedAccounts: SkippedAccount[] = [];
  const postableAccountIds: string[] = [];

  for (const accountId of uniqueIds) {
    const account = byId.get(accountId);

    if (account?.executionEngine === 'android') {
      // Android accounts publish through the Android device queue, never the Chromium worker.
      skippedAccounts.push({
        accountId,
        username: account.username || accountId,
        platform: account.platform,
        health: 'N/A',
        reason: 'Android account: publish through the Android device queue',
        checkedAt: null,
      });
      continue;
    }

    if (account && !isAutomatedPlatform(account.platform)) {
      skippedAccounts.push({
        accountId,
        username: account.username || accountId,
        platform: account.platform,
        health: 'N/A',
        reason: `Platform "${account.platform}" posting automation is not yet implemented`,
        checkedAt: null,
      });
      continue;
    }

    const health = account?.sessionHealth || 'UNKNOWN';
    if (account && sessionHealthService.isPostableHealth(health)) {
      postableAccountIds.push(accountId);
    } else {
      skippedAccounts.push({
        accountId,
        username: account?.username || accountId,
        platform: account?.platform || 'unknown',
        health,
        reason: account?.sessionHealthReason || 'Session has not been checked or is not healthy',
        checkedAt: account?.sessionHealthCheckedAt ?? null,
      });
    }
  }

  return { postableAccountIds, skippedAccounts };
}

export function logSkippedUnhealthyAccounts(
  workspaceId: string,
  skippedAccounts: SkippedAccount[],
  source: string,
): void {
  for (const account of skippedAccounts) {
    logActivity({
      workspaceId,
      type: 'posting',
      entityType: 'account',
      entityId: account.accountId,
      accountId: account.accountId,
      action: 'skipped_unhealthy_account',
      status: 'skipped',
      message: `Skipped @${account.username} because session is ${account.health}`,
      metadata: {
        source,
        health: account.health,
        reason: account.reason,
        checkedAt: account.checkedAt,
      },
    });
  }
}
