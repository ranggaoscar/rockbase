import { execFile, spawn, ChildProcess } from 'child_process';
import { existsSync } from 'fs';
import * as path from 'path';
import { promisify } from 'util';
import { resolveAvdIdentity } from './AndroidIdentityService';

const runFile = promisify(execFile);
const executable = (name: string) => process.platform === 'win32' ? `${name}.exe` : name;
const delay = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

import { isAdbSerial, isEmulatorSerial, physicalSerialOf } from './androidSerial';
import { swipeArgs, tapArgs } from './androidTouch';
export { PHYSICAL_PREFIX, isAdbSerial, isEmulatorSerial, physicalAvdName, physicalSerialOf } from './androidSerial';
const assertSerial = (serial: string) => { if (!isAdbSerial(serial)) throw new Error('Invalid ADB device serial'); };
const assertUser = (userId: number) => { if (!Number.isSafeInteger(userId) || userId < 0 || userId > 9999) throw new Error('Invalid Android user id'); };

export interface AttachedDevice {
  serial: string;
  state: string;
  model: string | null;
  product: string | null;
  emulator: boolean;
}

export class AndroidRuntimeService {
  private processes = new Map<string, ChildProcess>();

  private sdkPath(tool: 'adb' | 'emulator'): string {
    const relative = tool === 'adb' ? 'platform-tools' : 'emulator';
    const candidates = [process.env.ANDROID_SDK_ROOT, process.env.ANDROID_HOME,
      process.platform === 'win32' && process.env.LOCALAPPDATA ? path.join(process.env.LOCALAPPDATA, 'Android', 'Sdk') : undefined];
    for (const sdk of candidates.filter((value): value is string => Boolean(value))) {
      const candidate = path.join(sdk, relative, executable(tool));
      if (existsSync(candidate)) return candidate;
    }
    return executable(tool);
  }

  private async run(tool: 'adb' | 'emulator', args: string[], timeout = 12000): Promise<string> {
    try {
      const { stdout } = await runFile(this.sdkPath(tool), args, { timeout, windowsHide: true, maxBuffer: 1024 * 1024 });
      return String(stdout).trim();
    } catch (error: any) {
      throw new Error(`${tool} ${args[0]} failed: ${error?.message || String(error)}. Install Android SDK platform-tools/emulator and set ANDROID_SDK_ROOT.`);
    }
  }

  async tooling() {
    const result: { adb: boolean; emulator: boolean; error?: string } = { adb: false, emulator: false };
    try { await this.run('adb', ['version']); result.adb = true; } catch (error: any) { result.error = error.message; }
    try { await this.run('emulator', ['-version']); result.emulator = true; } catch (error: any) { result.error = [result.error, error.message].filter(Boolean).join('; '); }
    return result;
  }

  /** Restart the local ADB server (recovers USB phones the server lost track of). */
  async restartServer(): Promise<void> {
    await this.run('adb', ['kill-server']).catch(() => undefined);
    // Give Windows a moment to release the old server's USB handles; a server that starts while they
    // are still held can come up without the phone (observed on the Redmi test rig).
    await new Promise((resolve) => setTimeout(resolve, 3000));
    await this.run('adb', ['start-server'], 30000);
  }

  async listAvds(): Promise<string[]> {
    return (await this.run('emulator', ['-list-avds'])).split(/\r?\n/).map((item) => item.trim()).filter(Boolean);
  }

  async connected(): Promise<string[]> {
    const output = await this.run('adb', ['devices']);
    return output.split(/\r?\n/).slice(1).filter((line) => /\tdevice$/.test(line)).map((line) => line.split('\t')[0]);
  }

  /** Every ADB transport, including unauthorized/offline phones, so the UI can explain them. */
  async attached(): Promise<AttachedDevice[]> {
    const output = await this.run('adb', ['devices', '-l']);
    return output.split(/\r?\n/).slice(1).map((line) => line.trim()).filter(Boolean).map((line) => {
      const [serial, state] = line.split(/\s+/);
      const field = (key: string) => (line.match(new RegExp(`\\b${key}:(\\S+)`)) || [])[1] ?? null;
      return { serial, state, model: field('model'), product: field('product'), emulator: isEmulatorSerial(serial) };
    }).filter((device) => isAdbSerial(device.serial));
  }

  async shell(serial: string, args: string[], timeout = 12000): Promise<string> {
    assertSerial(serial);
    return this.run('adb', ['-s', serial, 'shell', ...args], timeout);
  }

  async resolveSerial(avdName: string): Promise<string | null> {
    const physical = physicalSerialOf(avdName);
    if (physical) return (await this.connected()).includes(physical) ? physical : null;
    for (const serial of await this.connected()) {
      if (!isEmulatorSerial(serial)) continue;
      try {
        if ((await this.run('adb', ['-s', serial, 'emu', 'avd', 'name']))
          .split(/\r?\n/)[0].trim() === avdName) return serial;
      } catch { /* unrelated or not yet ready */ }
    }
    return null;
  }

  async health(serial: string): Promise<boolean> {
    assertSerial(serial);
    try {
      const state = await this.run('adb', ['-s', serial, 'get-state']);
      const boot = await this.run('adb', ['-s', serial, 'shell', 'getprop', 'sys.boot_completed']);
      return state === 'device' && boot === '1';
    } catch { return false; }
  }

  async start(avdName: string, ramMb: number, cpuCores: number): Promise<string> {
    if (!(await this.listAvds()).includes(avdName)) throw new Error(`AVD ${avdName} not found in Android SDK`);
    if (await this.resolveSerial(avdName)) throw new Error(`AVD ${avdName} is already running`);
    // Identity containers boot from writable userdata, never a Quick Boot rollback.
    // Resolve and validate the registered directory without changing emulator overlay semantics.
    // Explicit -data/-datadir changed the visible disk state in the live persistence experiment.
    resolveAvdIdentity(avdName);
    const args = ['-avd', avdName,
      '-memory', String(ramMb), '-cores', String(cpuCores),
      '-no-snapshot-load', '-no-snapshot-save'];
    const gpu = process.env.ANDROID_EMULATOR_GPU;
    if (gpu) {
      if (!['auto', 'auto-no-window', 'host', 'swiftshader_indirect', 'angle_indirect'].includes(gpu)) throw new Error('Unsupported ANDROID_EMULATOR_GPU renderer');
      args.push('-gpu', gpu);
    }
    if (process.platform === 'win32' || process.env.DISPLAY === undefined) args.push('-no-window');
    const child = spawn(this.sdkPath('emulator'), args, { stdio: 'ignore', windowsHide: true });
    child.unref();
    this.processes.set(avdName, child);
    child.on('error', () => this.processes.delete(avdName));
    child.on('exit', () => this.processes.delete(avdName));
    const deadline = Date.now() + 180000;
    while (Date.now() < deadline) {
      if (child.exitCode !== null) throw new Error(`Emulator ${avdName} exited during boot (code ${child.exitCode})`);
      try {
        const serial = await this.resolveSerial(avdName);
        if (serial && await this.health(serial)) return serial;
      } catch { /* adb can be unavailable during boot */ }
      await delay(2000);
    }
    const serial = await this.resolveSerial(avdName).catch(() => null);
    if (serial) await this.stop(serial).catch(() => undefined);
    throw new Error(`AVD ${avdName} did not finish booting within 180 seconds`);
  }

  async stop(serial: string): Promise<void> {
    if (!isEmulatorSerial(serial)) throw new Error('Only local emulator serials can be stopped; physical phones are never powered off by RockBase');
    // Quick Boot can preserve RAM-only filesystem writes. Commit guest disk writes before exit.
    await this.run('adb', ['-s', serial, 'shell', 'sync'], 30000);
    await this.run('adb', ['-s', serial, 'emu', 'kill']);
    for (let i = 0; i < 30; i++) {
      if (!(await this.connected()).includes(serial)) return;
      await delay(1000);
    }
    throw new Error(`Emulator ${serial} did not stop within 30 seconds`);
  }

  async screenshot(serial: string): Promise<Buffer> {
    assertSerial(serial);
    const { stdout } = await runFile(this.sdkPath('adb'), ['-s', serial, 'exec-out', 'screencap', '-p'],
      { timeout: 15000, encoding: 'buffer', windowsHide: true, maxBuffer: 12 * 1024 * 1024 });
    return stdout as Buffer;
  }

  async control(serial: string, command: { action: string; x?: number; y?: number; x2?: number; y2?: number; durationMs?: number; text?: string }): Promise<void> {
    assertSerial(serial);
    const adb = async (...args: string[]) => { await this.run('adb', ['-s', serial, 'shell', ...args]); };
    if (command.action === 'open-instagram') return this.launchApp(serial, 'com.instagram.android');
    if (command.action === 'back' || command.action === 'home' || command.action === 'wake') {
      await adb('input', 'keyevent', command.action === 'back' ? 'KEYCODE_BACK' : command.action === 'home' ? 'KEYCODE_HOME' : 'KEYCODE_WAKEUP');
      return;
    }
    if (command.action === 'text') {
      // adb input text has shell metacharacter and Unicode limitations; reject rather than corrupting input.
      if (!command.text || command.text.length > 250 || !/^[a-zA-Z0-9 @._-]+$/.test(command.text)) throw new Error('ADB text input supports up to 250 ASCII letters, numbers, spaces, @ . _ -; use device keyboard for other characters');
      await adb('input', 'text', command.text.replace(/ /g, '%s'));
      return;
    }
    if (command.action === 'tap' || command.action === 'swipe' || command.action === 'tap-ratio') {
      const image = await this.screenshot(serial);
      if (image.subarray(1, 4).toString('ascii') !== 'PNG') throw new Error('Cannot determine Android display bounds');
      const width = image.readUInt32BE(16), height = image.readUInt32BE(20);
      if (command.action === 'tap-ratio') {
        // Click on a scaled live mirror: x/y are 0..1 of the visible screen.
        const rx = Number(command.x), ry = Number(command.y);
        if (!(rx >= 0 && rx < 1 && ry >= 0 && ry < 1)) throw new Error('Tap position is outside Android display');
        await adb(...tapArgs(Math.floor(rx * width), Math.floor(ry * height)));
        return;
      }
      const valid = (x: unknown, max: number) => Number.isSafeInteger(x) && (x as number) >= 0 && (x as number) < max;
      if (!valid(command.x, width) || !valid(command.y, height)) throw new Error('Tap position is outside Android display');
      if (command.action === 'tap') { await adb(...tapArgs(command.x as number, command.y as number)); return; }
      if (!valid(command.x2, width) || !valid(command.y2, height) || !Number.isSafeInteger(command.durationMs) || (command.durationMs as number) < 100 || (command.durationMs as number) > 2000) throw new Error('Invalid swipe coordinates or duration');
      await adb(...swipeArgs(command.x as number, command.y as number, command.x2 as number, command.y2 as number, command.durationMs as number));
      return;
    }
    throw new Error('Unsupported Android control action');
  }

  async launchApp(serial: string, packageName: string, userId = 0): Promise<void> {
    if (!isAdbSerial(serial) || !/^[a-zA-Z][a-zA-Z0-9_.]{1,200}$/.test(packageName)) {
      throw new Error('Invalid ADB serial or package name');
    }
    assertUser(userId);
    if (userId !== 0) {
      // monkey cannot target another Android user (e.g. MIUI XSpace 999): resolve the launcher activity.
      if (!await this.packageInstalled(serial, packageName, userId)) throw new Error(`Android app ${packageName} is not installed for Android user ${userId}`);
      const component = (await this.shell(serial, ['cmd', 'package', 'resolve-activity', '--brief', '--user', String(userId), packageName]))
        .split(/\r?\n/).map((line) => line.trim()).filter((line) => line.startsWith(`${packageName}/`)).pop();
      if (!component) throw new Error(`No launcher activity for ${packageName} (user ${userId})`);
      const out = await this.shell(serial, ['am', 'start', '--user', String(userId), '-n', component], 20000);
      if (/Error|Exception/.test(out)) throw new Error(`Could not launch ${packageName} for user ${userId}: ${out.slice(0, 200)}`);
      return;
    }
    if (!await this.packageInstalled(serial, packageName)) throw new Error(`Android app ${packageName} is not installed on this device; install it through the official store with the operator`);
    const result = await this.run('adb', ['-s', serial, 'shell', 'monkey', '-p', packageName, '-c', 'android.intent.category.LAUNCHER', '1']);
    if (!/Events injected:\s*1/.test(result)) throw new Error(`Could not launch ${packageName}; review device screen`);
  }

  async packageInstalled(serial: string, packageName: string, userId?: number): Promise<boolean> {
    if (!isAdbSerial(serial) || !/^[a-zA-Z][a-zA-Z0-9_.]{1,200}$/.test(packageName)) throw new Error('Invalid ADB serial or package name');
    if (userId !== undefined) {
      assertUser(userId);
      const listed = await this.shell(serial, ['pm', 'list', 'packages', '--user', String(userId), packageName]);
      if (/SecurityException|^Error:|Exception occurred/i.test(listed)) throw new Error('Cannot inspect packages for this Android user');
      return listed.split(/\r?\n/).some((line) => line.trim() === `package:${packageName}`);
    }
    try {
      const { stdout } = await runFile(this.sdkPath('adb'), ['-s', serial, 'shell', 'pm', 'path', packageName], { timeout: 12000, windowsHide: true });
      return String(stdout).includes('package:');
    } catch (error: any) {
      if (Number(error?.code) === 1 && !String(error?.stderr || '').trim()) return false;
      throw error;
    }
  }
}

export const androidRuntime = new AndroidRuntimeService();
