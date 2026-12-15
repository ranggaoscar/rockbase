import { createHash, randomInt } from 'node:crypto';
import { execFile, spawn } from 'node:child_process';
import { promisify } from 'node:util';
import { connect, Socket } from 'node:net';
import { ensureServerJar, SCRCPY_VERSION } from './ScrcpyMirrorService';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import type { AndroidDevice } from '@prisma/client';
import { androidAdbPath, androidIdentity } from './AndroidIdentityService';
import { androidRuntime } from './AndroidRuntimeService';
import { isAdbSerial, isEmulatorSerial, physicalSerialOf } from './androidSerial';

const exec = promisify(execFile);
const unsupported = 'HP ini belum mendukung Screen Off. Gunakan layar biasa.';
const restoreWarning = 'Pemulihan layar belum terkonfirmasi. Periksa layar dan pengaturan Tetap aktif di HP.';

async function adb(serial: string, ...args: string[]) {
  const result = await exec(androidAdbPath(), ['-s', serial, ...args], { timeout: 8000, windowsHide: true });
  return result.stdout.trim();
}

// Display Power in dumpsys power is the *logical* state. Only the physical display
// in SurfaceFlinger should change; scrcpy's virtual displays must not count.
async function inspect(serial: string) {
  const text = await adb(serial, 'shell', [
    `dumpsys power | grep -E 'mWakefulness=|mIsPowered=|mStayOn='`,
    `dumpsys window policy | grep -E '(showing|mIsShowing)='`,
    `dumpsys SurfaceFlinger | grep -A1 '^+ DisplayDevice{'`,
    'settings get global stay_on_while_plugged_in',
  ].join('; '));
  const panels = text.split(/\+ DisplayDevice\{/).slice(1).filter(part => !part.startsWith('virtual,'));
  const panel = panels.length === 1 && panels[0].includes('primary,') ? /powerMode=(\d+)/.exec(panels[0])?.[1] : undefined;
  return {
    panel, policy: /(?:^|\n)(\d+)$/.exec(text)?.[1],
    ready: /mWakefulness=Awake\b/.test(text) && /mIsPowered=true\b/.test(text) &&
      /\b(?:showing|mIsShowing)=false\b/.test(text) && !/\b(?:showing|mIsShowing)=true\b/.test(text),
    staying: /mStayOn=true\b/.test(text),
  };
}

function tryControl(port: number): Promise<Socket | null> {
  return new Promise(resolve => {
    const socket = connect({ host: '127.0.0.1', port });
    const timer = setTimeout(() => socket.destroy(), 1200);
    socket.on('error', () => socket.destroy());
    socket.once('close', () => { clearTimeout(timer); resolve(null); });
    socket.once('data', chunk => {
      clearTimeout(timer);
      if (chunk[0] === 0) resolve(socket); // scrcpy tunnel_forward handshake
      else socket.destroy();
    });
  });
}

// Independent control-only scrcpy session. No browser socket, input forwarding,
// clipboard, video encoder, wake or unlock. Android-side CleanUp restores both
// display power and stay_awake when the local connection goes away.
async function displaySession(serial: string) {
  const jar = await ensureServerJar();
  const scid = randomInt(1, 0x7fffffff).toString(16).padStart(8, '0');
  const remote = `/data/local/tmp/rockbase-screen-${scid}.jar`;
  const port = Number(await adb(serial, 'forward', 'tcp:0', `localabstract:scrcpy_${scid}`));
  if (!Number.isSafeInteger(port) || port < 1 || port > 65535) throw Error(unsupported);
  let socket: Socket | null = null;
  let closed = false;
  try {
    await adb(serial, 'push', jar, remote);
    const child = spawn(androidAdbPath(), ['-s', serial, 'shell', `CLASSPATH=${remote}`, 'app_process', '/',
      'com.genymobile.scrcpy.Server', SCRCPY_VERSION, `scid=${scid}`, 'tunnel_forward=true', 'log_level=warn',
      'video=false', 'audio=false', 'control=true', 'send_device_meta=false', 'clipboard_autosync=false',
      'power_on=false', 'cleanup=true', 'stay_awake=true'], { windowsHide: true, stdio: 'ignore' });
    child.once('error', () => { closed = true; });
    child.once('exit', () => { closed = true; });
    const deadline = Date.now() + 8000;
    while (!closed && Date.now() < deadline) {
      socket = await tryControl(port);
      if (socket) return socket;
      await sleep(120);
    }
    if (!closed) child.kill(); // only our own adb shell waiting for a connection
    throw Error(unsupported);
  } finally {
    await adb(serial, 'forward', '--remove', `tcp:${port}`).catch(() => {});
    if (!socket) await adb(serial, 'shell', 'rm', '-f', remote).catch(() => {});
  }
}

// A local opt-in is shared by the API and separate worker, never by a replacement phone.
function flag(device: AndroidDevice) {
  const key = createHash('sha256').update(JSON.stringify([device.id, device.hardwareSerial, device.persistentMarker])).digest('hex');
  return path.resolve(__dirname, '../../../rockbase-data/phones', `${key}.screen-off`);
}

export const phoneScreenOff = {
  async enabled(device: AndroidDevice) {
    if (device.kind !== 'PHYSICAL' || !device.persistentMarker) return false;
    try { await fs.access(flag(device)); return true; }
    catch (e: any) { if (e.code === 'ENOENT') return false; throw e; }
  },

  async configure(device: AndroidDevice, enabled: boolean, assertOwner: () => Promise<void>) {
    const file = flag(device);
    if (!enabled) { await fs.rm(file, { force: true }); return; }
    const serial = await androidRuntime.resolveSerial(device.avdName);
    if (!serial || serial !== physicalSerialOf(device.avdName) || serial !== device.hardwareSerial ||
        !(await androidIdentity.verifyGuest(serial, device.persistentMarker)).ok) {
      throw new Error('Periksa sambungan dan identitas HP.');
    }
    await assertOwner();
    const restore = await this.start(serial);
    try { await sleep(1800); } finally { await restore(); }
    await assertOwner();
    await fs.mkdir(path.dirname(file), { recursive: true });
    await fs.writeFile(file, '');
  },

  async start(serial: string): Promise<() => Promise<void>> {
    if (!isAdbSerial(serial) || isEmulatorSerial(serial)) throw Error(unsupported);
    const before = await inspect(serial).catch(() => null);
    if (!before?.ready) throw Error('Hubungkan daya, nyalakan layar dan buka kunci HP dulu.');
    if (before.panel !== '2' || !before.policy) throw Error(unsupported);
    let socket: Socket | undefined;
    const restore = async () => {
      // Closing the channel triggers scrcpy's own restoration even on process exit.
      socket?.destroy();
      for (let i = 0; i < 12; i++) {
        await sleep(250);
        const state = await inspect(serial).catch(() => null);
        if (!state) break;
        if (state.panel === before.panel && state.policy === before.policy) return;
      }
      throw Error(restoreWarning);
    };
    try {
      socket = await displaySession(serial);
      // v5.1 SC_CONTROL_MSG_TYPE_SET_DISPLAY_POWER (10), on=false.
      socket.write(Buffer.from([10, 0]));
      for (let i = 0; i < 6; i++) {
        await sleep(250);
        const state = await inspect(serial);
        if (!state.ready || socket.destroyed) break;
        if (state.panel === '0' && state.staying) return restore;
      }
    } catch { /* always restore before returning a safe error */ }
    await restore();
    throw Error(unsupported);
  },
};
