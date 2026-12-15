/**
 * Operator tool: leave whatever Instagram creation screen a phone is on WITHOUT posting ("Mulai dari
 * awal" on the discard dialog), then print the own-profile post counter.
 *
 * Usage: ts-node --transpile-only src/scripts/android-phone-discard-draft.ts <serial> [androidUserId]
 */
import { AdbInstagramUiAdapter } from '../services/instagram/AdbInstagramUiAdapter';

async function main() {
  const [serial, user = '0'] = process.argv.slice(2);
  if (!serial) throw new Error('usage: <serial> [androidUserId]');
  const adapter = new AdbInstagramUiAdapter(serial, undefined, Number(user));
  await adapter.beginSession();
  try {
    console.log(JSON.stringify({ discarded: await adapter.discardDraft() }));
    console.log(JSON.stringify({ postCount: await adapter.readPostCount() }));
  } finally {
    await adapter.endSession();
  }
}

main().catch((error) => { console.error(JSON.stringify({ error: error?.message || String(error) })); process.exitCode = 1; });
