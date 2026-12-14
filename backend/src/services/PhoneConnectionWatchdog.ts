import { execFile } from 'child_process';
import { promisify } from 'util';
import { PrismaClient } from '@prisma/client';
import { androidRuntime } from './AndroidRuntimeService';
import { physicalSerialOf } from './androidSerial';
import { logActivity } from './ActivityLogService';
import { logger } from './logger';

const runFile = promisify(execFile);

/**
 * Observed on Windows: after a USB transport reset the ADB server can lose a phone for good, while
 * Windows still lists its "ADB Interface". `adb devices` stays empty until the server restarts.
 *
 * The watchdog restarts the ADB server only when all of these hold:
 *   - a registered, enabled phone has been missing from `adb devices` for >= MISSING_MS,
 *   - Windows reports more present ADB interfaces than ADB currently sees as USB phones,
 *   - no Android device lease is active (a restart would cut a running job),
 *   - the cooldown passed and the hourly budget is not used up.
 * It never touches the phone itself.
 */
const CHECK_MS = 10_000;
const MISSING_MS = 30_000;
const COOLDOWN_MS = 60_000;
const MAX_PER_HOUR = 8;
/** One recovery = up to this many restarts, each followed by a short look for the lost phones. */
const ATTEMPTS = 3;
const LOOK_MS = 12_000;

export async function windowsAdbInterfaces(): Promise<number | null> {
  if (process.platform !== 'win32') return null;
  try {
    const { stdout } = await runFile('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command',
      "@(Get-PnpDevice -PresentOnly -ErrorAction SilentlyContinue | Where-Object { $_.Status -eq 'OK' -and $_.FriendlyName -match 'ADB' }).Count"],
    { timeout: 15000, windowsHide: true });
    const count = Number(String(stdout).trim());
    return Number.isFinite(count) ? count : null;
  } catch { return null; }
}

export interface WatchdogDeps {
  attachedUsb(): Promise<string[]>;
  adbInterfaces(): Promise<number | null>;
  /** Restart the ADB server until the lost serials are back (bounded); true when they are. */
  restartAdb(lost: string[]): Promise<boolean>;
  now(): number;
}

export class PhoneConnectionWatchdog {
  private missingSince = new Map<string, number>();
  private restarts: number[] = [];
  private timer: NodeJS.Timeout | null = null;
  private running = false;

  constructor(private readonly prisma: PrismaClient, private readonly deps: WatchdogDeps = {
    attachedUsb: async () => (await androidRuntime.attached()).filter((d) => !d.emulator).map((d) => d.serial),
    adbInterfaces: windowsAdbInterfaces,
    restartAdb: async (lost) => {
      // Observed: the first fresh server sometimes misses the phone and the next one finds it.
      for (let attempt = 0; attempt < ATTEMPTS; attempt++) {
        await androidRuntime.restartServer();
        const until = Date.now() + LOOK_MS;
        while (Date.now() < until) {
          const seen = (await androidRuntime.attached().catch(() => [])).map((d) => d.serial);
          if (lost.every((serial) => seen.includes(serial))) return true;
          await new Promise((resolve) => setTimeout(resolve, 1500));
        }
      }
      return false;
    },
    now: () => Date.now(),
  }) {}

  start(): void {
    if (this.timer) return;
    this.timer = setInterval(() => { void this.tick().catch((error) => logger.warn('Phone watchdog tick failed', { error: String(error) })); }, CHECK_MS);
    this.timer.unref?.();
  }

  stop(): void { if (this.timer) clearInterval(this.timer); this.timer = null; }

  /** One check. Returns what it did (for tests and logs). */
  async tick(): Promise<'idle' | 'waiting' | 'blocked-lease' | 'blocked-budget' | 'no-evidence' | 'restarted' | 'restarted-not-back'> {
    if (this.running) return 'idle';
    this.running = true;
    try {
      const now = this.deps.now();
      const phones = await this.prisma.androidDevice.findMany({ where: { kind: 'PHYSICAL', enabled: true }, select: { avdName: true } });
      const serials = phones.map((p) => physicalSerialOf(p.avdName)).filter((s): s is string => Boolean(s));
      let seen: string[];
      try { seen = await this.deps.attachedUsb(); } catch { seen = []; }
      for (const serial of serials) {
        if (seen.includes(serial)) this.missingSince.delete(serial);
        else if (!this.missingSince.has(serial)) this.missingSince.set(serial, now);
      }
      for (const serial of [...this.missingSince.keys()]) if (!serials.includes(serial)) this.missingSince.delete(serial);
      const lost = [...this.missingSince.entries()].filter(([, since]) => now - since >= MISSING_MS).map(([serial]) => serial);
      if (!this.missingSince.size) return 'idle';
      if (!lost.length) return 'waiting';

      // Unplugged phones are normal. Act only when Windows still sees an ADB interface ADB does not.
      const interfaces = await this.deps.adbInterfaces();
      if (interfaces === null || interfaces <= seen.length) return 'no-evidence';

      // Idle-shutdown leases (`idle:<id>`) are housekeeping, not work in progress.
      const leased = await this.prisma.androidDevice.count({ where: { leaseOwner: { not: null }, NOT: { leaseOwner: { startsWith: 'idle:' } }, leaseExpiresAt: { gt: new Date(now) } } });
      if (leased) return 'blocked-lease';
      this.restarts = this.restarts.filter((t) => now - t < 3_600_000);
      const last = this.restarts[this.restarts.length - 1] ?? 0;
      if (now - last < COOLDOWN_MS || this.restarts.length >= MAX_PER_HOUR) return 'blocked-budget';

      this.restarts.push(now);
      const back = await this.deps.restartAdb(lost);
      logger.info('ADB server restarted to recover lost phones', { lost, interfaces, seen: seen.length, back });
      logActivity({ type: 'android', entityType: 'android_device', entityId: lost[0], action: 'adb-server-restarted', status: back ? 'updated' : 'attention',
        message: back ? `ADB lost ${lost.length} plugged-in phone(s); recovered by restarting the ADB server`
          : `ADB lost ${lost.length} plugged-in phone(s); ADB server restarts did not bring them back (replug the cable)`,
        metadata: { lost, windowsAdbInterfaces: interfaces, adbUsbDevices: seen.length, back } });
      if (back) for (const serial of lost) this.missingSince.delete(serial);
      else for (const serial of lost) this.missingSince.set(serial, this.deps.now());
      return back ? 'restarted' : 'restarted-not-back';
    } finally { this.running = false; }
  }
}
