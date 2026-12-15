import { PrismaClient } from '@prisma/client';
import { androidRuntime } from './AndroidRuntimeService';
import { AndroidDeviceLeaseService } from './AndroidDeviceLeaseService';
import { INSTAGRAM_PACKAGE } from './AndroidIdentityService';
import { parseUsers } from './PhysicalDeviceService';
import { AdbInstagramUiAdapter } from './instagram/AdbInstagramUiAdapter';
import { AdbScanTransport, InstagramAccountScanner, SlotScanResult } from './instagram/InstagramAccountScanner';
import { logActivity } from './ActivityLogService';
import { logger } from './logger';

/**
 * "How many Instagram accounts are on this phone?" — a read-only scan of every app slot
 * (main + dual-app users) that holds Instagram. Runs under the normal device lease, so it never
 * overlaps an agent job or operator control, and it is visible live on the mirror.
 *
 * The result is an inventory (AndroidAppAccount). It never edits SocialAccount rows: binding an
 * account to the phone is a separate, explicit decision.
 */

export interface ScanProgress {
  deviceId: string;
  partial: boolean;
  state: 'running' | 'done' | 'failed';
  step: string | null;
  startedAt: string;
  finishedAt: string | null;
  slots: SlotScanResult[];
  error: string | null;
}

export interface InventoryAccount {
  username: string;
  active: boolean;
  lastSeenAt: string;
  missing: boolean;
  rockbase: null | { id: string; engine: string; health: string; homeDeviceId: string | null; homeDeviceName: string | null };
}
type SessionTarget = { id: string; username: string; userId: number };
export interface InventorySlot { userId: number; label: string; accounts: InventoryAccount[] }

let sharedScanService: AccountScanService | null = null;

export const slotLabel = (userId: number) => (userId === 0 ? 'Utama' : userId === 999 ? 'Dual app' : `User ${userId}`);

export class AccountScanService {
  /** Shared instance: scan progress lives in memory, so every route must use the same service. */
  static shared(prisma: PrismaClient): AccountScanService {
    if (!sharedScanService) sharedScanService = new AccountScanService(prisma);
    return sharedScanService;
  }

  private progress = new Map<string, ScanProgress>();
  constructor(private readonly prisma: PrismaClient, private readonly leases = new AndroidDeviceLeaseService(prisma)) {}

  status(deviceId: string): ScanProgress | null { return this.progress.get(deviceId) ?? null; }

  /** Starts a scan in the background. Throws when the phone is not usable or already busy. */
  async start(deviceId: string, requestedBy: string): Promise<ScanProgress> {
    if (this.progress.get(deviceId)?.state === 'running') throw new Error('A scan is already running on this phone');
    const device = await this.prisma.androidDevice.findUnique({ where: { id: deviceId } });
    if (!device) throw new Error('Device not found');
    if (!device.enabled || device.status !== 'READY') throw new Error('Phone must be connected and ready');
    const serial = await androidRuntime.resolveSerial(device.avdName);
    if (!serial) throw new Error('Phone is not connected');
    const lease = await this.leases.acquire(deviceId, `scan:${Date.now()}`);
    if (!lease) throw new Error('Phone is busy with another job or the operator');
    const progress: ScanProgress = { deviceId, partial: false, state: 'running', step: 'Mulai scan', startedAt: new Date().toISOString(), finishedAt: null, slots: [], error: null };
    this.progress.set(deviceId, progress);
    logActivity({ type: 'android', entityType: 'android_device', entityId: deviceId, action: 'account-scan', status: 'started',
      message: `Account scan started on ${device.name}`, metadata: { requestedBy } });

    void (async () => {
      let session: AdbInstagramUiAdapter | undefined;
      try {
        session = new AdbInstagramUiAdapter(serial);
        await session.beginSession();
        const users = parseUsers(await androidRuntime.shell(serial, ['pm', 'list', 'users']));
        const slots: number[] = [];
        for (const user of users) {
          try {
            if (await androidRuntime.packageInstalled(serial, INSTAGRAM_PACKAGE, user.userId)) slots.push(user.userId);
          } catch {
            progress.slots.push({ userId: user.userId, ok: false, activeUsername: null, usernames: [], reason: 'Gagal memeriksa Instagram', steps: [] });
          }
        }
        if (!slots.length && !progress.slots.length) throw new Error('Instagram is not installed on this phone');
        const scanner = new InstagramAccountScanner(new AdbScanTransport(serial), 1500, (step) => { progress.step = step; });
        for (const userId of slots) {
          await lease.assertOwner();
          progress.step = `Scan ${slotLabel(userId)}`;
          const result = await scanner.scanSlot(userId).catch((error: any): SlotScanResult =>
            ({ userId, ok: false, activeUsername: null, usernames: [], reason: error?.message || String(error), steps: [] }));
          await lease.assertOwner();
          progress.slots.push(result);
          if (result.ok) await this.persist(deviceId, result);
        }
        const issues = progress.slots.filter(slot => !slot.ok || slot.reason);
        if (issues.length) progress.error = issues.map(slot => `${slotLabel(slot.userId)}: ${slot.reason || 'Gagal dibaca'}`).join('; ');
        else await this.prisma.androidDevice.update({ where: { id: deviceId }, data: { lastAccountScanAt: new Date() } });
      } catch (error: any) {
        progress.error = error?.message || String(error);
      } finally {
        await session?.endSession().catch(() => { progress.error = 'Periksa pengaturan animasi HP'; });
        await this.prisma.androidDevice.updateMany({ where: { id: deviceId }, data: { idleSince: new Date() } }).catch(() => undefined);
        await lease.release().catch(() => { progress.error = 'Kunci HP belum dilepas'; });
        progress.partial = Boolean(progress.error) && progress.slots.some(slot => slot.ok);
        if (progress.partial) progress.error = `Scan belum lengkap. ${progress.error}`;
        progress.step = null;
        progress.finishedAt = new Date().toISOString();
        progress.state = progress.error ? 'failed' : 'done';
        const total = progress.slots.reduce((n, s) => n + s.usernames.length, 0);
        logActivity({ type: 'android', entityType: 'android_device', entityId: deviceId, action: 'account-scan', status: progress.state === 'done' ? 'completed' : 'failed',
          message: progress.state === 'done' ? `Found ${total} Instagram accounts in ${progress.slots.length} app slots` : `Account scan failed: ${progress.error}`,
          metadata: { slots: progress.slots.map((s) => ({ userId: s.userId, ok: s.ok, accounts: s.usernames.length, reason: s.reason })) } });
        logger.info('Android account scan finished', { deviceId, state: progress.state, total });
      }
    })();
    return progress;
  }

  /** Upsert what this slot shows now; accounts that disappeared are kept but marked missing. */
  private async persist(deviceId: string, result: SlotScanResult) {
    const now = new Date();
    const seen = result.usernames.map((u) => u.toLowerCase());
    await this.prisma.$transaction(async (tx) => {
      for (const username of seen) {
        await tx.androidAppAccount.upsert({
          where: { deviceId_androidUserId_username: { deviceId, androidUserId: result.userId, username } },
          create: { deviceId, androidUserId: result.userId, username, active: username === result.activeUsername?.toLowerCase(), firstSeenAt: now, lastSeenAt: now },
          update: { active: username === result.activeUsername?.toLowerCase(), lastSeenAt: now, missingSince: null },
        });
      }
      await tx.androidAppAccount.updateMany({ where: { deviceId, androidUserId: result.userId, username: { notIn: seen }, missingSince: null },
        data: result.reason ? { active: false } : { missingSince: now, active: false } });
    });
  }

  async inventory(deviceId: string): Promise<{ slots: InventorySlot[]; loginRequired: SessionTarget[]; checkSession: SessionTarget[]; lastScanAt: string | null; total: number; inRockBase: number }> {
    const device = await this.prisma.androidDevice.findUnique({ where: { id: deviceId }, select: { lastAccountScanAt: true } });
    const rows = await this.prisma.androidAppAccount.findMany({ where: { deviceId }, orderBy: [{ androidUserId: 'asc' }, { active: 'desc' }, { firstSeenAt: 'asc' }] });
    const social = await this.prisma.socialAccount.findMany({
      where: { platform: 'Instagram' }, select: { id: true, username: true, executionEngine: true, sessionHealth: true, androidHealth: true, androidUserId: true, homeDeviceId: true, homeDevice: { select: { name: true } } },
    });
    // A signed-out user can disappear entirely from the latest inventory.
    const loginRequired: SessionTarget[] = [];
    const checkSession: SessionTarget[] = [];
    for (const account of social) {
      if (account.executionEngine !== 'android' || account.homeDeviceId !== deviceId) continue;
      const target = { id: account.id, username: account.username, userId: account.androidUserId ?? 0 };
      if (account.androidHealth === 'LOGIN_REQUIRED') loginRequired.push(target);
      else if (account.androidHealth === 'HEALTHY' && rows.some(row => row.missingSince &&
        row.androidUserId === target.userId && row.username === target.username.toLowerCase())) checkSession.push(target);
    }
    const byName = new Map(social.map((s) => [s.username.toLowerCase(), s]));
    const slots = new Map<number, InventorySlot>();
    for (const row of rows) {
      const slot = slots.get(row.androidUserId) ?? { userId: row.androidUserId, label: slotLabel(row.androidUserId), accounts: [] };
      const match = byName.get(row.username);
      slot.accounts.push({ username: row.username, active: row.active, lastSeenAt: row.lastSeenAt.toISOString(), missing: Boolean(row.missingSince),
        rockbase: match ? { id: match.id, engine: match.executionEngine, health: match.executionEngine === 'android' ? match.androidHealth : match.sessionHealth, homeDeviceId: match.homeDeviceId, homeDeviceName: match.homeDevice?.name ?? null } : null });
      slots.set(row.androidUserId, slot);
    }
    const present = rows.filter((r) => !r.missingSince);
    return { slots: [...slots.values()], loginRequired, checkSession, lastScanAt: device?.lastAccountScanAt?.toISOString() ?? null,
      total: present.length, inRockBase: present.filter((r) => byName.has(r.username)).length };
  }
}
