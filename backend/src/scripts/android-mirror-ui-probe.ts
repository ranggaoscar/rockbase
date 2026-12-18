/** Read-only against an open local farm. Never click the interactive phone canvas.
 * npx ts-node --transpile-only src/scripts/android-mirror-ui-probe.ts 5174 'HP-01 Redmi'
 */
import assert from 'node:assert/strict';
import { chromium } from 'playwright';

async function main() {
  const [port, phone] = process.argv.slice(2);
  assert(/^\d{1,5}$/.test(port) && phone, 'Expected local frontend port and phone name');
  const browser = await chromium.launch({ channel: 'chrome', headless: true });
  try {
    const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
    page.setDefaultTimeout(12000);
    // Drop only the probe tab's real Socket.IO connection, not the operator's or Vite's.
    await page.addInitScript(() => {
      const sockets = new Set<WebSocket>();
      window.WebSocket = class extends WebSocket {
        constructor(url: string | URL, protocols?: string | string[]) {
          super(url, protocols);
          if (new URL(this.url).pathname === '/socket.io/') {
            sockets.add(this);
            this.addEventListener('close', () => sockets.delete(this));
          }
        }
      };
      window.addEventListener('qa-drop-mirror', () => sockets.forEach(socket => socket.close()));
    });
    const writes: string[] = [];
    await page.route('**/api/**', route => {
      const req = route.request();
      if (req.method() === 'GET') return route.continue();
      writes.push(new URL(req.url()).pathname);
      return route.abort();
    });
    const open = page.getByRole('button', { name: `Lihat layar ${phone}`, exact: true });
    const focus = page.getByRole('dialog', { name: `Layar ${phone}`, exact: true });
    const frame = async () => {
      await focus.waitFor();
      await page.waitForFunction(() => {
        const c = document.querySelector<HTMLCanvasElement>('[role="dialog"] canvas');
        return c && c.width > 0 && c.getContext('2d')?.getImageData(c.width >> 1, c.height >> 1, 1, 1).data[3] === 255;
      });
    };
    await page.goto(`http://127.0.0.1:${port}/android-farm`);
    await open.waitFor();
    assert.equal(await focus.count(), 0);
    await open.click();
    await frame();
    console.log('PASS focus video decoded');
    const reconnect = focus.getByText('Menyambung ulang…');
    await page.evaluate(() => window.dispatchEvent(new Event('qa-drop-mirror')));
    await reconnect.waitFor({ timeout: 3500 });
    await reconnect.waitFor({ state: 'hidden' });
    await frame();
    console.log('PASS interrupted stream marked and reconnected');
    await page.reload();
    await open.waitFor({ state: 'attached' });
    await frame();
    console.log('PASS same phone restored after reload');
    await focus.getByRole('button', { name: 'Tutup' }).click();
    await page.reload();
    await open.waitFor();
    assert.equal(await focus.count(), 0, 'closed mirror was reopened');
    assert.deepEqual(writes, []);
    console.log('PASS intentional close persists; no API writes');
  } finally {
    await browser.close();
  }
}
main().catch(error => { console.error(error.message); process.exitCode = 1; });
