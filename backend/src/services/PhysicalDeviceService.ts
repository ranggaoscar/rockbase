import { randomUUID } from 'crypto';
import { PrismaClient } from '@prisma/client';
import { androidRuntime, AttachedDevice } from './AndroidRuntimeService';
import { androidIdentity, INSTAGRAM_PACKAGE } from './AndroidIdentityService';
import { physicalAvdName, physicalSerialOf } from './androidSerial';
import { TIKTOK_PACKAGES } from './tiktok/tiktokPackages';
import { logActivity } from './ActivityLogService';

/**
 * Physical Android phones plugged into this PC over USB.
 *
 * A phone is never booted, rebooted or powered off by RockBase. It is READY while it is plugged in,
 * authorized and booted, OFFLINE otherwise. Its identity is a UUID marker on the phone's own storage
 * (same marker contract as emulators), written once at registration and verified afterwards, so a
 * phone keeps its registry row when it moves to another USB port.
 */

export interface AndroidUserSlot {
  userId: number;
  name: string;
  running: boolean;
  instagramInstalled: boolean;
  tiktokInstalled: boolean;
}

export interface DiscoveredPhone {
  serial: string;
  state: string;
  authorized: boolean;
  model: string | null;
  manufacturer: string | null;
  androidVersion: string | null;
  miuiVersion: string | null;
  network: 'WIFI' | 'CELLULAR' | 'NONE' | null;
  wifiSsid: string | null;
  batteryLevel: number | null;
  batteryTempC: number | null;
  users: AndroidUserSlot[];
  registeredDeviceId: string | null;
  registeredName: string | null;
  hint: string | null;
}

const prop = async (serial: string, key: string) => (await androidRuntime.shell(serial, ['getprop', key]).catch(() => '')).trim() || null;

export function parseUsers(output: string): { userId: number; name: string; running: boolean }[] {
  const users: { userId: number; name: string; running: boolean }[] = [];
  for (const line of output.split(/\r?\n/)) {
    const match = line.match(/UserInfo\{(\d+):([^:}]*):[0-9a-fA-F]+\}(\s+running)?/);
    if (match) users.push({ userId: Number(match[1]), name: match[2].trim(), running: Boolean(match[3]) });
  }
  return users;
}

export function parseNetwork(connectivity: string): { network: DiscoveredPhone['network']; wifiSsid: string | null } {
  const active = connectivity.match(/Active default network:\s*(\d+)/);
  if (!active) return { network: 'NONE', wifiSsid: null };
  const agent = connectivity.split(/\r?\n/).find((line) => line.includes('NetworkAgentInfo') && line.includes(`network{${active[1]}}`)) || '';
  const network = /Transports:\s*CELLULAR|type: MOBILE/.test(agent) ? 'CELLULAR' : /Transports:\s*WIFI|type: WIFI/.test(agent) ? 'WIFI' : null;
  const ssid = network === 'WIFI' ? (agent.match(/SSID: "([^"]*)"/) || [])[1] ?? null : null;
  return { network, wifiSsid: ssid };
}

async function describe(device: AttachedDevice, registered: Map<string, { id: string; name: string }>): Promise<DiscoveredPhone> {
  const reg = registered.get(device.serial) || null;
  const base: DiscoveredPhone = {
    serial: device.serial, state: device.state, authorized: device.state === 'device',
    model: device.model?.replace(/_/g, ' ') ?? null, manufacturer: null, androidVersion: null, miuiVersion: null,
    network: null, wifiSsid: null, batteryLevel: null, batteryTempC: null, users: [],
    registeredDeviceId: reg?.id ?? null, registeredName: reg?.name ?? null, hint: null,
  };
  if (device.state === 'unauthorized') return { ...base, hint: 'Tap "Allow USB debugging" on the phone screen' };
  if (device.state !== 'device') return { ...base, hint: `ADB state "${device.state}"; replug the cable` };
  const serial = device.serial;
  const [model, manufacturer, release, miui] = await Promise.all([
    prop(serial, 'ro.product.model'), prop(serial, 'ro.product.manufacturer'),
    prop(serial, 'ro.build.version.release'), prop(serial, 'ro.miui.ui.version.name'),
  ]);
  const users = parseUsers(await androidRuntime.shell(serial, ['pm', 'list', 'users']).catch(() => ''));
  const slots: AndroidUserSlot[] = [];
  for (const user of users) {
    let tiktokInstalled = false;
    for (const pkg of TIKTOK_PACKAGES) {
      if (await androidRuntime.packageInstalled(serial, pkg, user.userId).catch(() => false)) { tiktokInstalled = true; break; }
    }
    slots.push({ ...user, instagramInstalled: await androidRuntime.packageInstalled(serial, INSTAGRAM_PACKAGE, user.userId).catch(() => false), tiktokInstalled });
  }
  const net = parseNetwork(await androidRuntime.shell(serial, ['dumpsys', 'connectivity'], 15000).catch(() => ''));
  const battery = await androidRuntime.shell(serial, ['dumpsys', 'battery']).catch(() => '');
  const level = battery.match(/\blevel:\s*(\d+)/); const temp = battery.match(/\btemperature:\s*(\d+)/);
  return {
    ...base, model: model ?? base.model, manufacturer, androidVersion: release, miuiVersion: miui,
    network: net.network, wifiSsid: net.wifiSsid,
    batteryLevel: level ? Number(level[1]) : null, batteryTempC: temp ? Number(temp[1]) / 10 : null,
    users: slots,
    hint: net.network === 'WIFI' ? 'On Wi-Fi: shares the PC/office IP. Use mobile data for a separate IP in production.' : null,
  };
}

export class PhysicalDeviceService {
  constructor(private readonly prisma: PrismaClient) {}

  /** Every phone currently on USB (emulators excluded), registered or not. Read-only. */
  async discover(): Promise<DiscoveredPhone[]> {
    const attached = (await androidRuntime.attached()).filter((device) => !device.emulator);
    const rows = await this.prisma.androidDevice.findMany({ where: { kind: 'PHYSICAL' }, select: { id: true, name: true, avdName: true } });
    const registered = new Map(rows.map((row) => [physicalSerialOf(row.avdName) || '', { id: row.id, name: row.name }]));
    const phones: DiscoveredPhone[] = [];
    for (const device of attached) phones.push(await describe(device, registered));
    return phones;
  }

  /**
   * Register a plugged-in, authorized phone. Writes and proves the identity marker on the phone
   * BEFORE the row exists as READY, so a half-registered phone never looks usable.
   */
  async register(input: { serial: string; name?: string }) {
    const serial = String(input.serial ?? '').trim();
    const attached = (await androidRuntime.attached()).find((device) => device.serial === serial && !device.emulator);
    if (!attached) throw new Error('Phone is not connected over USB');
    if (attached.state !== 'device') throw new Error(attached.state === 'unauthorized' ? 'Allow USB debugging on the phone first' : `Phone ADB state is ${attached.state}`);
    if (!await androidRuntime.health(serial)) throw new Error('Phone is not fully booted');
    const model = (await prop(serial, 'ro.product.model')) || attached.model;
    const name = String(input.name ?? '').trim() || `HP-${serial.slice(-4).toUpperCase()}`;
    if (name.length > 80) throw new Error('Name is too long');
    const avdName = physicalAvdName(serial);
    const existing = await this.prisma.androidDevice.findUnique({ where: { avdName } });
    if (existing) throw new Error(`Phone already registered as ${existing.name}`);

    // A phone travels between RockBase PCs. Its marker belongs to the PHONE, not to one PC: when the
    // phone already carries a valid marker (registered on another PC, or a deleted row here), adopt it
    // instead of overwriting it, otherwise the other PC would see a mismatch and lock the phone.
    // Only a phone without a usable marker (new, or factory reset) gets a fresh one.
    const existingMarker = await androidIdentity.readGuestMarker(serial);
    let marker: string;
    if (existingMarker) {
      marker = existingMarker;
    } else {
      const decision = androidIdentity.prepareBoot({ id: 'new', avdName, persistentMarker: null });
      if (!decision.ok || !decision.marker) throw new Error(decision.reason || 'Could not prepare phone identity');
      const guest = await androidIdentity.verifyGuest(serial, decision.marker, { bootstrap: true });
      if (!guest.ok) throw new Error(guest.detail);
      marker = decision.marker;
    }
    const device = await this.prisma.androidDevice.create({ data: {
      name, avdName, kind: 'PHYSICAL', hardwareSerial: serial, model, adbSerial: serial,
      status: 'READY', lastHealthcheckAt: new Date(), idleSince: new Date(),
    } });
    await androidIdentity.commitPhysicalEnrollment(this.prisma, device.id, marker);
    logActivity({ type: 'android', entityType: 'android_device', entityId: device.id, action: 'phone-registered', status: 'created',
      message: `Phone ${name} (${model || serial}) registered${existingMarker ? ' (existing phone identity adopted)' : ''}`,
      metadata: { serial, model, adoptedMarker: Boolean(existingMarker) } });
    return this.prisma.androidDevice.findUniqueOrThrow({ where: { id: device.id } });
  }

  /**
   * Operator recovery for a phone whose identity no longer matches this PC's row (registered on a
   * RockBase that overwrote the marker, or factory reset). Same hardware serial is required. Adopts
   * the phone's own marker when it has a valid one, otherwise re-applies this row's marker.
   */
  async reconnectIdentity(id: string) {
    const device = await this.prisma.androidDevice.findUniqueOrThrow({ where: { id } });
    const serial = physicalSerialOf(device.avdName);
    if (device.kind !== 'PHYSICAL' || !serial) throw new Error('Only physical phones can be reconnected this way');
    if (device.leaseOwner && device.leaseExpiresAt && device.leaseExpiresAt > new Date()) throw new Error('Phone is in use; wait for the job to finish');
    if (!await androidRuntime.health(serial)) throw new Error('Plug the phone in and unlock it first');
    const onPhone = await androidIdentity.readGuestMarker(serial);
    let marker = onPhone;
    if (!marker) {
      marker = String(device.persistentMarker ?? '').trim() || randomUUID();
      const guest = await androidIdentity.verifyGuest(serial, marker, { bootstrap: true });
      if (!guest.ok) throw new Error(guest.detail);
    }
    await androidIdentity.commitPhysicalEnrollment(this.prisma, id, marker);
    await this.prisma.androidDevice.update({ where: { id }, data: { status: 'READY', lastError: null, adbSerial: serial } });
    logActivity({ type: 'android', entityType: 'android_device', entityId: id, action: 'phone-identity-reconnected', status: 'updated',
      message: `${device.name}: identity ${onPhone ? 'adopted from the phone' : 're-applied to the phone'}`, metadata: { serial } });
    return this.prisma.androidDevice.findUniqueOrThrow({ where: { id } });
  }
}
