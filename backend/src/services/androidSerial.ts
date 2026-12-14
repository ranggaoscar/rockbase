/**
 * ADB serial helpers shared by the runtime and identity services (kept dependency-free so neither
 * service has to import the other).
 *
 * Physical phones share the device registry with emulators. Their registry key (`avdName`) is the
 * sentinel `usb-<adb serial>`, so every existing resolveSerial(avdName) call site works unchanged.
 */
export const PHYSICAL_PREFIX = 'usb-';
export const isEmulatorSerial = (serial: string) => /^emulator-\d+$/.test(serial);
/** Any local USB ADB serial or emulator serial. Never host:port (network ADB is out of scope). */
export const isAdbSerial = (serial: string) => /^[A-Za-z0-9._-]{4,64}$/.test(serial);
export const physicalAvdName = (serial: string) => `${PHYSICAL_PREFIX}${serial}`;
export const physicalSerialOf = (avdName: string): string | null =>
  avdName.startsWith(PHYSICAL_PREFIX) ? avdName.slice(PHYSICAL_PREFIX.length) : null;
export const isPhysicalAvdName = (avdName: string) => avdName.startsWith(PHYSICAL_PREFIX);
