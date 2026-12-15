import { PrismaClient } from '@prisma/client';
import { logActivity } from './ActivityLogService';
import { AccountScanService, slotLabel } from './AccountScanService';

/**
 * Map Instagram accounts found by a phone scan onto RockBase accounts.
 *
 * Mapping = "this account posts through this phone, in this app slot". An existing RockBase account
 * switches its execution engine to android (its browser cookies are kept, so unmapping restores the
 * browser path). An account RockBase does not know yet is created. The phone scan is the identity
 * evidence (the username was logged in on that slot); every post re-checks the active account on
 * the phone before doing anything.
 */
export interface MapOutcome {
  username: string;
  result: 'mapped' | 'created' | 'moved' | 'already' | 'skipped';
  accountId?: string;
  reason?: string;
}

export class AccountMappingService {
  constructor(private readonly prisma: PrismaClient) {}

  /**
   * Accounts roam between phones: log the account in on another phone, scan it, map it. An account
   * that the old phone's last scan no longer shows moves automatically; one still logged in on the
   * old phone moves only with `move: true` (an explicit operator/agent choice).
   */
  async map(deviceId: string, usernames: string[] | 'all', actor: string, options: { move?: boolean } = {}): Promise<MapOutcome[]> {
    const device = await this.prisma.androidDevice.findUnique({ where: { id: deviceId } });
    if (!device || !device.enabled) throw new Error('Registered, enabled phone required');
    const scan = AccountScanService.shared(this.prisma).status(deviceId);
    if (scan?.state === 'running' || (usernames === 'all' && scan?.state === 'failed')) {
      throw new Error('Complete a fresh scan before mapping this inventory');
    }
    const inventory = await this.prisma.androidAppAccount.findMany({ where: { deviceId, missingSince: null } });
    const wanted = usernames === 'all' ? inventory.map((r) => r.username) : [...new Set(usernames.map((u) => String(u).trim().toLowerCase().replace(/^@/, '')))];
    const outcomes: MapOutcome[] = [];
    for (const username of wanted) {
      const seen = inventory.filter((r) => r.username === username);
      if (!seen.length) { outcomes.push({ username, result: 'skipped', reason: 'Not seen on this phone in the last scan; scan again' }); continue; }
      if (seen.length > 1) { outcomes.push({ username, result: 'skipped', reason: 'Logged in on more than one app slot of this phone; log it out of one slot' }); continue; }
      const slot = seen[0];
      const evidence = { androidHealth: 'HEALTHY', androidHealthReason: null, androidVerifiedUsername: username, androidLastVerifiedAt: slot.lastSeenAt };
      const existing = (await this.prisma.socialAccount.findMany({ where: { platform: 'Instagram' } }))
        .filter((a) => a.username.toLowerCase() === username);
      if (existing.length > 1) { outcomes.push({ username, result: 'skipped', reason: 'More than one RockBase account has this username; resolve the duplicate first' }); continue; }
      const account = existing[0];
      if (!account) {
        const created = await this.prisma.socialAccount.create({ data: {
          username, platform: 'Instagram', workspaceId: 'workspace-default', status: 'active',
          executionEngine: 'android', homeDeviceId: deviceId, androidUserId: slot.androidUserId, ...evidence,
          notes: `Added from phone scan (${device.name}, ${slotLabel(slot.androidUserId)})`,
        } });
        outcomes.push({ username, result: 'created', accountId: created.id });
        continue;
      }
      if (account.executionEngine === 'android' && account.homeDeviceId === deviceId && account.androidUserId === slot.androidUserId) {
        outcomes.push({ username, result: 'already', accountId: account.id }); continue;
      }
      let movedFrom: string | null = null;
      if (account.executionEngine === 'android' && account.homeDeviceId && account.homeDeviceId !== deviceId) {
        const oldPhone = await this.prisma.androidDevice.findUnique({ where: { id: account.homeDeviceId }, select: { name: true } });
        const stillThere = await this.prisma.androidAppAccount.count({ where: { deviceId: account.homeDeviceId, username, missingSince: null } });
        if (stillThere && !options.move) {
          outcomes.push({ username, result: 'skipped', accountId: account.id, reason: `Still logged in on ${oldPhone?.name || 'another phone'}; move it explicitly` }); continue;
        }
        movedFrom = oldPhone?.name || 'another phone';
      }
      const busyAndroid = await this.prisma.androidJob.count({ where: { accountId: account.id, status: { in: ['QUEUED', 'PAUSED', 'RUNNING', 'PUBLISHING', 'READY_TO_PUBLISH', 'READY_FOR_REAL_POST'] } } });
      if (busyAndroid) { outcomes.push({ username, result: 'skipped', accountId: account.id, reason: 'Android job in progress for this account' }); continue; }
      // Browser posts already queued for this account would be refused by the Chromium worker once the
      // engine changes. Keep them working instead of failing them silently.
      const pendingBrowser = await this.prisma.post.count({ where: { accountIds: { contains: account.id },
        status: { in: ['pending', 'queued', 'scheduled', 'processing', 'pending_verify'] } } });
      if (pendingBrowser) { outcomes.push({ username, result: 'skipped', accountId: account.id, reason: `${pendingBrowser} browser post(s) still queued; map after they finish` }); continue; }
      await this.prisma.socialAccount.update({ where: { id: account.id }, data: {
        executionEngine: 'android', homeDeviceId: deviceId, androidUserId: slot.androidUserId,
        ...(account.androidHealth === 'LOGIN_REQUIRED' ? { androidLastVerifiedAt: null, androidVerifiedUsername: null } : evidence) } });
      outcomes.push(movedFrom ? { username, result: 'moved', accountId: account.id, reason: `from ${movedFrom}` } : { username, result: 'mapped', accountId: account.id });
    }
    logActivity({ type: 'android', entityType: 'android_device', entityId: deviceId, action: 'accounts-mapped', status: 'updated',
      message: `Mapped ${outcomes.filter((o) => ['mapped', 'created', 'moved'].includes(o.result)).length} account(s) to ${device.name}`,
      metadata: { actor, outcomes } });
    return outcomes;
  }

  /** Back to the browser path. Cookies were never removed, so the Chromium session is as it was. */
  async unmap(deviceId: string, usernames: string[], actor: string): Promise<MapOutcome[]> {
    const outcomes: MapOutcome[] = [];
    for (const raw of usernames) {
      const username = String(raw).trim().toLowerCase().replace(/^@/, '');
      const account = (await this.prisma.socialAccount.findMany({ where: { platform: 'Instagram', homeDeviceId: deviceId } }))
        .find((a) => a.username.toLowerCase() === username);
      if (!account) { outcomes.push({ username, result: 'skipped', reason: 'Not mapped to this phone' }); continue; }
      const busy = await this.prisma.androidJob.count({ where: { accountId: account.id, status: { in: ['QUEUED', 'PAUSED', 'RUNNING', 'PUBLISHING', 'READY_TO_PUBLISH', 'READY_FOR_REAL_POST'] } } });
      if (busy) { outcomes.push({ username, result: 'skipped', accountId: account.id, reason: 'Android job in progress for this account' }); continue; }
      await this.prisma.socialAccount.update({ where: { id: account.id }, data: { executionEngine: 'chromium', homeDeviceId: null, androidUserId: null } });
      outcomes.push({ username, result: 'mapped', accountId: account.id });
    }
    logActivity({ type: 'android', entityType: 'android_device', entityId: deviceId, action: 'accounts-unmapped', status: 'updated',
      message: `Unmapped ${outcomes.filter((o) => o.result === 'mapped').length} account(s)`, metadata: { actor, outcomes } });
    return outcomes;
  }
}
