import { PrismaClient } from '@prisma/client';
import { logActivity } from './ActivityLogService';
import { AccountScanService, PhonePlatform, phonePlatform, slotLabel, socialPlatforms } from './AccountScanService';

/**
 * Map accounts found by a phone scan (Instagram or TikTok) onto RockBase accounts.
 *
 * Mapping = "this account posts through this phone, in this app slot". An existing RockBase account
 * of the same platform switches its execution engine to android (its browser cookies are kept, so
 * unmapping restores the browser path). An account RockBase does not know yet is created. The phone
 * scan is the identity evidence (the username was logged in on that slot); every post re-checks the
 * active account on the phone before doing anything. The same username on Instagram and on TikTok
 * are two different RockBase accounts.
 */
export interface MapOutcome {
  username: string;
  platform?: PhonePlatform;
  result: 'mapped' | 'created' | 'moved' | 'already' | 'skipped';
  accountId?: string;
  reason?: string;
}

const ACTIVE_JOB = ['QUEUED', 'PAUSED', 'RUNNING', 'PUBLISHING', 'READY_TO_PUBLISH', 'READY_FOR_REAL_POST'];
const clean = (u: unknown) => String(u).trim().toLowerCase().replace(/^@/, '');

export class AccountMappingService {
  constructor(private readonly prisma: PrismaClient) {}

  /**
   * Accounts roam between phones: log the account in on another phone, scan it, map it. An account
   * that the old phone's last scan no longer shows moves automatically; one still logged in on the
   * old phone moves only with `move: true` (an explicit operator/agent choice).
   * `platform` limits the mapping to one platform; without it a username maps on every platform the
   * last scan saw it on.
   */
  async map(deviceId: string, usernames: string[] | 'all', actor: string, options: { move?: boolean; platform?: string } = {}): Promise<MapOutcome[]> {
    const device = await this.prisma.androidDevice.findUnique({ where: { id: deviceId } });
    if (!device || !device.enabled) throw new Error('Registered, enabled phone required');
    const only = options.platform === undefined ? null : phonePlatform(options.platform);
    if (options.platform !== undefined && !only) throw new Error('platform must be Instagram or TikTok');
    const scan = AccountScanService.shared(this.prisma).status(deviceId);
    if (scan?.state === 'running' || (usernames === 'all' && scan?.state === 'failed')) {
      throw new Error('Complete a fresh scan before mapping this inventory');
    }
    const inventory = (await this.prisma.androidAppAccount.findMany({ where: { deviceId, missingSince: null } }))
      .filter((r) => !only || phonePlatform(r.platform) === only);
    const pairs: { platform: PhonePlatform; username: string }[] = [];
    const outcomes: MapOutcome[] = [];
    if (usernames === 'all') {
      for (const r of inventory) {
        const platform = phonePlatform(r.platform) ?? 'Instagram';
        if (!pairs.some((p) => p.platform === platform && p.username === r.username)) pairs.push({ platform, username: r.username });
      }
    } else {
      for (const username of [...new Set(usernames.map(clean))]) {
        const platforms = [...new Set(inventory.filter((r) => r.username === username).map((r) => phonePlatform(r.platform) ?? 'Instagram'))];
        if (!platforms.length) { outcomes.push({ username, ...(only ? { platform: only } : {}), result: 'skipped', reason: 'Not seen on this phone in the last scan; scan again' }); continue; }
        for (const platform of platforms) pairs.push({ platform, username });
      }
    }
    for (const { platform, username } of pairs) {
      const done = (o: Omit<MapOutcome, 'username' | 'platform'>) => outcomes.push({ username, platform, ...o });
      const seen = inventory.filter((r) => r.username === username && (phonePlatform(r.platform) ?? 'Instagram') === platform);
      if (seen.length > 1) { done({ result: 'skipped', reason: `Logged in on more than one app slot of this phone (${platform}); log it out of one slot` }); continue; }
      const slot = seen[0];
      const evidence = { androidHealth: 'HEALTHY', androidHealthReason: null, androidVerifiedUsername: username, androidLastVerifiedAt: slot.lastSeenAt };
      const existing = (await this.prisma.socialAccount.findMany({ where: { platform: { in: socialPlatforms(platform) } } }))
        .filter((a) => a.username.toLowerCase() === username);
      if (existing.length > 1) { done({ result: 'skipped', reason: `More than one RockBase ${platform} account has this username; resolve the duplicate first` }); continue; }
      const account = existing[0];
      if (!account) {
        const created = await this.prisma.socialAccount.create({ data: {
          username, platform, workspaceId: 'workspace-default', status: 'active',
          executionEngine: 'android', homeDeviceId: deviceId, androidUserId: slot.androidUserId, ...evidence,
          notes: `Added from phone scan (${device.name}, ${platform} ${slotLabel(slot.androidUserId)})`,
        } });
        done({ result: 'created', accountId: created.id });
        continue;
      }
      if (account.executionEngine === 'android' && account.homeDeviceId === deviceId && account.androidUserId === slot.androidUserId) {
        done({ result: 'already', accountId: account.id }); continue;
      }
      let movedFrom: string | null = null;
      if (account.executionEngine === 'android' && account.homeDeviceId && account.homeDeviceId !== deviceId) {
        const oldPhone = await this.prisma.androidDevice.findUnique({ where: { id: account.homeDeviceId }, select: { name: true } });
        const stillThere = (await this.prisma.androidAppAccount.findMany({ where: { deviceId: account.homeDeviceId, username, missingSince: null } }))
          .filter((r) => phonePlatform(r.platform) === platform).length;
        if (stillThere && !options.move) {
          done({ result: 'skipped', accountId: account.id, reason: `Still logged in on ${oldPhone?.name || 'another phone'}; move it explicitly` }); continue;
        }
        movedFrom = oldPhone?.name || 'another phone';
      }
      const busyAndroid = await this.prisma.androidJob.count({ where: { accountId: account.id, status: { in: ACTIVE_JOB } } });
      if (busyAndroid) { done({ result: 'skipped', accountId: account.id, reason: 'Android job in progress for this account' }); continue; }
      // Browser posts already queued for this account would be refused by the Chromium worker once the
      // engine changes. Keep them working instead of failing them silently.
      const pendingBrowser = await this.prisma.post.count({ where: { accountIds: { contains: account.id },
        status: { in: ['pending', 'queued', 'scheduled', 'processing', 'pending_verify'] } } });
      if (pendingBrowser) { done({ result: 'skipped', accountId: account.id, reason: `${pendingBrowser} browser post(s) still queued; map after they finish` }); continue; }
      await this.prisma.socialAccount.update({ where: { id: account.id }, data: {
        executionEngine: 'android', homeDeviceId: deviceId, androidUserId: slot.androidUserId,
        ...(account.androidHealth === 'LOGIN_REQUIRED' ? { androidLastVerifiedAt: null, androidVerifiedUsername: null } : evidence) } });
      done(movedFrom ? { result: 'moved', accountId: account.id, reason: `from ${movedFrom}` } : { result: 'mapped', accountId: account.id });
    }
    logActivity({ type: 'android', entityType: 'android_device', entityId: deviceId, action: 'accounts-mapped', status: 'updated',
      message: `Mapped ${outcomes.filter((o) => ['mapped', 'created', 'moved'].includes(o.result)).length} account(s) to ${device.name}`,
      metadata: { actor, outcomes } });
    return outcomes;
  }

  /** Back to the browser path. Cookies were never removed, so the Chromium session is as it was. */
  async unmap(deviceId: string, usernames: string[], actor: string, options: { platform?: string } = {}): Promise<MapOutcome[]> {
    const only = options.platform === undefined ? null : phonePlatform(options.platform);
    if (options.platform !== undefined && !only) throw new Error('platform must be Instagram or TikTok');
    const outcomes: MapOutcome[] = [];
    const onPhone = (await this.prisma.socialAccount.findMany({ where: { homeDeviceId: deviceId } }))
      .filter((a) => phonePlatform(a.platform) && (!only || phonePlatform(a.platform) === only));
    for (const raw of usernames) {
      const username = clean(raw);
      const accounts = onPhone.filter((a) => a.username.toLowerCase() === username);
      if (!accounts.length) { outcomes.push({ username, ...(only ? { platform: only } : {}), result: 'skipped', reason: 'Not mapped to this phone' }); continue; }
      for (const account of accounts) {
        const platform = phonePlatform(account.platform)!;
        const busy = await this.prisma.androidJob.count({ where: { accountId: account.id, status: { in: ACTIVE_JOB } } });
        if (busy) { outcomes.push({ username, platform, result: 'skipped', accountId: account.id, reason: 'Android job in progress for this account' }); continue; }
        await this.prisma.socialAccount.update({ where: { id: account.id }, data: { executionEngine: 'chromium', homeDeviceId: null, androidUserId: null } });
        outcomes.push({ username, platform, result: 'mapped', accountId: account.id });
      }
    }
    logActivity({ type: 'android', entityType: 'android_device', entityId: deviceId, action: 'accounts-unmapped', status: 'updated',
      message: `Unmapped ${outcomes.filter((o) => o.result === 'mapped').length} account(s)`, metadata: { actor, outcomes } });
    return outcomes;
  }
}
