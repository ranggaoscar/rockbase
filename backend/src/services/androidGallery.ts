/**
 * Gallery access for the app RockBase posts with, per Android user (app slot).
 *
 * Posting picks the staged photo/video from the gallery, so the app needs read access to images and
 * video. A slot that was never opened by hand (e.g. MIUI Dual app on a new phone) has none: Android
 * then shows "Allow Instagram to access photos and videos?" in the middle of Create and the job stops.
 *
 * RockBase grants exactly the gallery permissions with `pm grant`, the same choice an operator makes
 * by tapping "Allow all", and nothing else: camera, contacts, microphone and location are never
 * touched. Android 13+ (API 33) splits the old storage permission into images and video.
 */
export type ShellRun = (args: string[]) => Promise<string>;

export function galleryPermissions(sdk: number): string[] {
  return sdk >= 33
    ? ['android.permission.READ_MEDIA_IMAGES', 'android.permission.READ_MEDIA_VIDEO']
    : ['android.permission.READ_EXTERNAL_STORAGE'];
}

/** Runtime permissions granted to `userId` in `dumpsys package <pkg>` output. */
export function grantedFor(dumpsys: string, userId: number): Set<string> {
  const granted = new Set<string>();
  let inUser = false;
  for (const line of dumpsys.split(/\r?\n/)) {
    const user = /^\s+User (\d+):/.exec(line);
    if (user) { inUser = Number(user[1]) === userId; continue; }
    if (!inUser) continue;
    const perm = /^\s+(android\.permission\.[A-Z_]+): granted=(true|false)/.exec(line);
    if (perm && perm[2] === 'true') granted.add(perm[1]);
  }
  return granted;
}

/**
 * Make sure `pkg` in `userId` can read the gallery. Returns the permissions it had to grant
 * (empty when everything was already allowed). Throws when a grant did not stick.
 */
export async function ensureGalleryAccess(run: ShellRun, userId: number, pkg: string): Promise<string[]> {
  const sdk = Number((await run(['shell', 'getprop', 'ro.build.version.sdk'])).trim());
  if (!Number.isFinite(sdk) || sdk < 23) return []; // before runtime permissions: install-time grant
  const wanted = galleryPermissions(sdk);
  const read = async () => grantedFor(await run(['shell', 'dumpsys', 'package', pkg]), userId);
  const before = await read();
  const missing = wanted.filter((p) => !before.has(p));
  if (!missing.length) return [];
  for (const perm of missing) await run(['shell', 'pm', 'grant', '--user', String(userId), pkg, perm]);
  const after = await read();
  const still = wanted.filter((p) => !after.has(p));
  if (still.length) throw new Error(`gallery access for ${pkg} (user ${userId}) could not be granted: ${still.join(', ')}`);
  return missing;
}
