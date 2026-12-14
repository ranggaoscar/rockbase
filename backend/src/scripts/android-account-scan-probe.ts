/**
 * Real-device debug probe for the account scanner (read-only). Saves every UI dump it reads.
 *   npx ts-node --transpile-only src/scripts/android-account-scan-probe.ts <serial> <androidUserId> <outDir>
 */
import { mkdirSync, writeFileSync } from 'fs';
import * as path from 'path';
import { AdbScanTransport, InstagramAccountScanner, parseSwitcher, classifyScreen } from '../services/instagram/InstagramAccountScanner';

async function main() {
  const [serial, user = '0', out = '.'] = process.argv.slice(2);
  mkdirSync(out, { recursive: true });
  const real = new AdbScanTransport(serial);
  let n = 0;
  const transport = Object.assign(Object.create(Object.getPrototypeOf(real)), real, {
    async dump() {
      const nodes = await real.dump();
      const file = path.join(out, `dump-${String(++n).padStart(2, '0')}.json`);
      writeFileSync(file, JSON.stringify(nodes));
      const screen = classifyScreen(nodes);
      console.log(n, screen, screen === 'SWITCHER' ? JSON.stringify(parseSwitcher(nodes)) : '');
      return nodes;
    },
  });
  const result = await new InstagramAccountScanner(transport, 1500, (s) => console.log('  step:', s)).scanSlot(Number(user));
  console.log(JSON.stringify(result, null, 1));
}
main().catch((e) => { console.error(e); process.exit(1); });
