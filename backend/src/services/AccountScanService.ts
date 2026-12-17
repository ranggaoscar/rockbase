import { PrismaClient } from '@prisma/client';
import { androidRuntime } from './AndroidRuntimeService';
import { AndroidDeviceLeaseService } from './AndroidDeviceLeaseService';
import { INSTAGRAM_PACKAGE } from './AndroidIdentityService';
import { ensureGalleryAccess } from './androidGallery';
import { parseUsers } from './PhysicalDeviceService';
import { AdbInstagramUiAdapter } from './instagram/AdbInstagramUiAdapter';
import { AdbScanTransport, InstagramAccountScanner, SlotScanResult } from './instagram/InstagramAccountScanner';
import { AdbTikTokScanTransport, TIKTOK_PACKAGES, TikTokAccountScanner } from './tiktok/TikTokAccountScanner';
import { loadTodayStatuses, TodayStatus } from './PhoneTodayStatus';
import { logActivity } from './ActivityLogService';
import { logger } from './logger';

/**
 * "Which accounts are on this phone?" — a read-only scan of every app slot (main + dual-app users)
 * for Instagram and TikTok. Runs under the normal device lease, so it never overlaps an agent job or
 * operator control, and it is visible live on the mirror.
 *
 * The result is an inventory (AndroidAppAccount, one row per platform + slot + username). It never
 * edits SocialAccount rows: binding an account to the phone is a separate, explicit decision.
 * New accounts added on the phone appear on the next scan; accounts that vanish are kept as missing.
 */

export type PhonePlatform = 'Instagram' | 'TikTok';
export const PHONE_PLATFORMS: PhonePlatform[] = ['Instagram', 'TikTok'];
/** SocialAccount rows use "TikTok" and the legacy "Tiktok"; inventory rows use the canonical name. */
export function phonePlatform(value: string | null | undefined): PhonePlatform | null {
  const v = String(value ?? '').trim().toLowerCase();
  return v === 'instagram' ? 'Instagram' : v === 'tiktok' ? 'TikTok' : null;
}
export const socialPlatforms = (platform: PhonePlatform) => (platform === 'TikTok' ? ['TikTok', 'Tiktok', 'tiktok'] : ['Instagram', 'instagram']);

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
  /** Posting status for the current WIB day; null when the account does not post through this phone. */
  today: TodayStatus | null;
}
type SessionTarget = { id: string; username: string; userId: number; platform: PhonePlatform };
export interface InventorySlot { platform: PhonePlatform; userId: number; label: string; accounts: InventoryAccount[] }
export interface PlatformSummary { detected: number; connected: number; postedToday: number; lastScanAt: string | null }

let sharedScanService: AccountScanService | null = null;

export const slotLabel = (userId: number) => (userId === 0 ? 'Utama' : userId === 999 ? 'Dual app' : `User ${userId}`);
const scanLabel = (slot: SlotScanResult) => `${slot.platform ?? 'Instagram'} ${slotLabel(slot.userId)}`;

/**
 * Instagram accounts Android records per user (`dumpsys account`, type www.instagram.com; the names
 * are numeric Instagram ids). Read-only and independent of the app's screens, so it exposes a scan
 * that read far fewer accounts than the phone has. TikTok keeps one record per app, so it is not used.
 */
export function instagramSystemAccounts(dump: string): Map<number, number> {
  const ids = new Map<number, Set<string>>();
  let user: number | null = null;
  for (const line of dump.split(/\r?\n/)) {
    const u = /^\s*User UserInfo\{(\d+):/.exec(line);
    if (u) { user = Number(u[1]); continue; }
    const a = /Account \{name=([^,]*), type=www\.instagram\.com\}/.exec(line);
    if (a && user !== null) { if (!ids.has(user)) ids.set(user, new Set()); ids.get(user)!.add(a[1]); }
  }
  return new Map([...ids].map(([k, v]) => [k, v.size]));
}

/** Plain-language reason for an incomplete slot, with Android's own count when it shows the gap. */
export function slotIssue(slot: SlotScanResult): string {
  const reason = slot.reason || 'Gagal dibaca';
  const known = slot.systemAccounts ?? 0;
  if ((slot.platform ?? 'Instagram') === 'Instagram' && known > slot.usernames.length)
    return `baru ${slot.usernames.length} akun terbaca, Android mencatat hingga ${known} akun Instagram di slot ini (${reason})`;
  return reason;
}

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
        const igSlots: number[] = [];
        const tiktokSlots: { userId: number; pkg: string }[] = [];
        for (const user of users) {
          try {
            if (await androidRuntime.packageInstalled(serial, INSTAGRAM_PACKAGE, user.userId)) igSlots.push(user.userId);
            for (const pkg of TIKTOK_PACKAGES) {
              if (await androidRuntime.packageInstalled(serial, pkg, user.userId)) { tiktokSlots.push({ userId: user.userId, pkg }); break; }
            }
          } catch {
            progress.slots.push({ userId: user.userId, ok: false, activeUsername: null, usernames: [], reason: 'Gagal memeriksa aplikasi', steps: [] });
          }
        }
        if (!igSlots.length && !tiktokSlots.length && !progress.slots.length) throw new Error('Instagram or TikTok is not installed on this phone');
        const onStep = (step: string) => { progress.step = step; };
        const ig = new InstagramAccountScanner(new AdbScanTransport(serial), 1500, onStep);
        const system = igSlots.length
          ? await androidRuntime.shell(serial, ['dumpsys', 'account']).then(instagramSystemAccounts).catch(() => new Map<number, number>())
          : new Map<number, number>();
        // Posting picks photos from the gallery: allow it now, well before the first post (Instagram's
        // first launch right after a grant can show a blank picker preview).
        const allowGallery = (userId: number, pkg: string) =>
          ensureGalleryAccess((args) => androidRuntime.shell(serial, args.slice(1), 20000), userId, pkg)
            .then((granted) => { if (granted.length) console.log(`[AccountScan] ${serial} user ${userId} ${pkg}: gallery access granted (${granted.join(', ')})`); })
            .catch((error: unknown) => console.warn(`[AccountScan] ${serial} user ${userId} ${pkg}: ${(error as Error).message}`));
        for (const userId of igSlots) {
          await lease.assertOwner();
          progress.step = `Scan Instagram ${slotLabel(userId)}`;
          await allowGallery(userId, INSTAGRAM_PACKAGE);
          const result: SlotScanResult = { ...(await ig.scanSlot(userId).catch((error: any): SlotScanResult =>
            ({ userId, ok: false, activeUsername: null, usernames: [], reason: error?.message || String(error), steps: [] }))), platform: 'Instagram',
            systemAccounts: system.get(userId) ?? null };
          await lease.assertOwner();
          progress.slots.push(result);
          if (result.ok) await this.persist(deviceId, 'Instagram', result);
        }
        for (const { userId, pkg } of tiktokSlots) {
          await lease.assertOwner();
          progress.step = `Scan TikTok ${slotLabel(userId)}`;
          await allowGallery(userId, pkg);
          const scanner = new TikTokAccountScanner(new AdbTikTokScanTransport(serial, pkg), 1500, onStep);
          const result: SlotScanResult = await scanner.scanSlot(userId).catch((error: any): SlotScanResult =>
            ({ platform: 'TikTok', userId, ok: false, activeUsername: null, usernames: [], reason: error?.message || String(error), steps: [] }));
          await lease.assertOwner();
          progress.slots.push(result);
          if (result.ok) await this.persist(deviceId, 'TikTok', result);
        }
        const issues = progress.slots.filter(slot => !slot.ok || slot.reason);
        if (issues.length) progress.error = issues.map(slot => `${scanLabel(slot)}: ${slotIssue(slot)}`).join('; ');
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
        const count = (p: PhonePlatform) => progress.slots.filter((s) => (s.platform ?? 'Instagram') === p).reduce((n, s) => n + s.usernames.length, 0);
        logActivity({ type: 'android', entityType: 'android_device', entityId: deviceId, action: 'account-scan', status: progress.state === 'done' ? 'completed' : 'failed',
          message: progress.state === 'done' ? `Found ${count('Instagram')} Instagram and ${count('TikTok')} TikTok accounts in ${progress.slots.length} app slots` : `Account scan failed: ${progress.error}`,
          metadata: { slots: progress.slots.map((s) => ({ platform: s.platform ?? 'Instagram', userId: s.userId, ok: s.ok, accounts: s.usernames.length, reason: s.reason })) } });
        logger.info('Android account scan finished', { deviceId, state: progress.state, instagram: count('Instagram'), tiktok: count('TikTok') });
      }
    })();
    return progress;
  }

  /** Upsert what this slot shows now; accounts that disappeared are kept but marked missing. */
  async persist(deviceId: string, platform: PhonePlatform, result: SlotScanResult) {
    const now = new Date();
    const seen = result.usernames.map((u) => u.toLowerCase());
    const active = result.activeUsername?.toLowerCase();
    await this.prisma.$transaction(async (tx) => {
      for (const username of seen) {
        await tx.androidAppAccount.upsert({
          where: { deviceId_androidUserId_platform_username: { deviceId, androidUserId: result.userId, platform, username } },
          create: { deviceId, androidUserId: result.userId, platform, username, active: username === active, firstSeenAt: now, lastSeenAt: now },
          update: { active: username === active, lastSeenAt: now, missingSince: null },
        });
      }
      // An incomplete list (reason set) cannot prove an account is gone: only clear "active" then.
      await tx.androidAppAccount.updateMany({ where: { deviceId, androidUserId: result.userId, platform, username: { notIn: seen }, missingSince: null },
        data: result.reason ? { active: false } : { missingSince: now, active: false } });
    });
  }

  async inventory(deviceId: string, now = new Date()): Promise<{ slots: InventorySlot[]; loginRequired: SessionTarget[]; checkSession: SessionTarget[];
    lastScanAt: string | null; total: number; inRockBase: number; platforms: Record<PhonePlatform, PlatformSummary> }> {
    const device = await this.prisma.androidDevice.findUnique({ where: { id: deviceId }, select: { lastAccountScanAt: true } });
    const rows = await this.prisma.androidAppAccount.findMany({ where: { deviceId }, orderBy: [{ platform: 'asc' }, { androidUserId: 'asc' }, { active: 'desc' }, { firstSeenAt: 'asc' }] });
    const social = await this.prisma.socialAccount.findMany({
      where: { platform: { in: [...socialPlatforms('Instagram'), ...socialPlatforms('TikTok')] } },
      select: { id: true, platform: true, username: true, executionEngine: true, sessionHealth: true, androidHealth: true, androidUserId: true, homeDeviceId: true, homeDevice: { select: { name: true } } },
    });
    const key = (platform: string, username: string) => `${phonePlatform(platform)}:${username.toLowerCase()}`;
    // A signed-out user can disappear entirely from the latest inventory.
    const loginRequired: SessionTarget[] = [];
    const checkSession: SessionTarget[] = [];
    for (const account of social) {
      const platform = phonePlatform(account.platform);
      if (!platform || account.executionEngine !== 'android' || account.homeDeviceId !== deviceId) continue;
      const target = { id: account.id, username: account.username, userId: account.androidUserId ?? 0, platform };
      if (account.androidHealth === 'LOGIN_REQUIRED') loginRequired.push(target);
      else if (account.androidHealth === 'HEALTHY' && rows.some(row => row.missingSince && phonePlatform(row.platform) === platform &&
        row.androidUserId === target.userId && row.username === target.username.toLowerCase())) checkSession.push(target);
    }
    const byKey = new Map<string, (typeof social)[number]>();
    for (const s of social) if (phonePlatform(s.platform) && !byKey.has(key(s.platform, s.username))) byKey.set(key(s.platform, s.username), s);
    const here = social.filter((s) => s.executionEngine === 'android' && s.homeDeviceId === deviceId);
    const today = await loadTodayStatuses(this.prisma, here, now);

    const slots = new Map<string, InventorySlot>();
    const summary = Object.fromEntries(PHONE_PLATFORMS.map((p) => [p, { detected: 0, connected: 0, postedToday: 0, lastScanAt: null }])) as Record<PhonePlatform, PlatformSummary>;
    for (const row of rows) {
      const platform = phonePlatform(row.platform) ?? 'Instagram';
      const slotKey = `${platform}:${row.androidUserId}`;
      const slot = slots.get(slotKey) ?? { platform, userId: row.androidUserId, label: slotLabel(row.androidUserId), accounts: [] };
      const match = byKey.get(key(platform, row.username));
      const mapped = Boolean(match && match.executionEngine === 'android' && match.homeDeviceId === deviceId);
      const status = mapped ? today.get(match!.id) ?? null : null;
      slot.accounts.push({ username: row.username, active: row.active, lastSeenAt: row.lastSeenAt.toISOString(), missing: Boolean(row.missingSince),
        rockbase: match ? { id: match.id, engine: match.executionEngine, health: match.executionEngine === 'android' ? match.androidHealth : match.sessionHealth, homeDeviceId: match.homeDeviceId, homeDeviceName: match.homeDevice?.name ?? null } : null,
        today: status });
      slots.set(slotKey, slot);
      const sum = summary[platform];
      if (!sum.lastScanAt || row.lastSeenAt.toISOString() > sum.lastScanAt) sum.lastScanAt = row.lastSeenAt.toISOString();
      if (row.missingSince) continue;
      sum.detected++;
      if (mapped) sum.connected++;
      if (status?.state === 'posted') sum.postedToday++;
    }
    const present = rows.filter((r) => !r.missingSince);
    return { slots: [...slots.values()], loginRequired, checkSession, lastScanAt: device?.lastAccountScanAt?.toISOString() ?? null,
      total: present.length, inRockBase: present.filter((r) => byKey.has(key(r.platform, r.username))).length, platforms: summary };
  }
}
