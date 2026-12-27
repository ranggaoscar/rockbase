import assert from 'node:assert/strict';
import { GscAnalytics } from '../services/gsc/GscAnalytics';
import { GscError } from '../services/gsc/GoogleDesktopOAuth';
import { fetchAtlas } from '../services/gsc/SearchAtlas';
import type { GoogleRequest } from '../services/gsc/types';

const url = 'https://example.test/item';
const current = { startDate: '2026-06-08', endDate: '2026-06-14' };
const previous = { startDate: '2026-06-01', endDate: '2026-06-07' };
const fixture: GoogleRequest = async (path, raw) => {
  const body = raw as { dimensions: string[]; scope?: string; type: string; dataState: string; startDate: string };
  assert.match(path, /example.test/);
  assert.equal(body.type, 'web');
  assert.equal(body.dataState, 'final');
  const keys = body.dimensions.map(
    (k) => ({ query: 'local supplier', page: url, date: body.startDate, device: 'MOBILE', country: 'idn' })[k],
  );
  if (body.scope) {
    assert.equal(body.scope, 'generativeAi');
    assert(body.dimensions.length === 0 || body.dimensions.join() === 'page');
    return { rows: [{ keys, impressions: 25, clicks: 2 }] };
  }
  return { rows: [{ keys, impressions: 80, clicks: 5, position: 7 }] };
};
async function test() {
  let calls = 0;
  const analytics = new GscAnalytics(':memory:', async (path, body) => {
    calls++;
    return fixture(path, body);
  });
  analytics.saveMapping('w', '1', 'sc-domain:example.test', 'a');
  const web = await analytics.sync('w', '1', 7);
  assert.equal(web.atlas, undefined);
  assert.equal(calls, 7);
  const [first, second] = await Promise.all([analytics.syncAtlas('w', '1', 7), analytics.syncAtlas('w', '1', 7)]);
  assert.deepEqual(first, second);
  assert.equal(calls, 13);
  assert.equal(first.totals.current?.impressions, 80);
  assert.equal(first.atlas?.ai?.total?.impressions, 25);
  assert.equal(first.atlas?.ai?.pages[0].keys[0], url);
  assert(!('position' in first.atlas!.ai!.pages[0]));
  assert.deepEqual(first.atlas?.pages[0].keys, ['local supplier', url]);
  assert.deepEqual(first.atlas?.devices[0].keys, ['local supplier', 'MOBILE']);
  assert.deepEqual(first.atlas?.countries[0].keys, ['local supplier', 'idn']);
  assert.equal(first.syncedAt, web.syncedAt);
  assert.deepEqual(await analytics.syncAtlas('w', '1', 7), first);
  assert.equal(calls, 13);
  assert.equal(analytics.report('w', '1', 28), null);
  analytics.saveMapping('w', '1', 'sc-domain:other.test', 'b');
  assert.equal(analytics.report('w', '1', 7), null);
  analytics.close();

  const noData = await fetchAtlas(async () => ({}), current, previous);
  assert.equal(noData.ai?.total, null);
  assert.deepEqual(noData.ai?.pages, []);
  const wrongScope = await fetchAtlas(
    async (body) => (body.scope ? { rows: [{ impressions: 12, clicks: 0, position: 1 }] } : {}),
    current,
    previous,
  );
  assert.equal(wrongScope.ai, null);
  await assert.rejects(
    fetchAtlas(async () => ({ rows: [{ keys: ['query'], clicks: 2, impressions: 10 }] }), current, previous),
    GscError,
  );
  let budget = 0;
  await assert.rejects(
    fetchAtlas(
      async (body) => {
        budget++;
        if (body.scope) throw new GscError('GSC_QUOTA', 'fixture', 429);
        return {};
      },
      current,
      previous,
    ),
    GscError,
  );
  assert.equal(budget, 4);
  const limited = await fetchAtlas(
    async (body) =>
      body.scope && !(body.dimensions as string[]).length
        ? {}
        : {
            rows: Array.from({ length: 5000 }, (_, i) => ({
              keys: (body.dimensions as string[]).map((k) => k + i),
              impressions: 1,
              clicks: 0,
            })),
          },
    current,
    previous,
  );
  assert.equal(limited.limited.length, 5);
  let started!: () => void, release!: () => void;
  const run = new Promise<void>((resolve) => {
    started = resolve;
  });
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const racing = new GscAnalytics(':memory:', async (path, body) => {
    if ((body as any).dimensions.length === 2) {
      started();
      await gate;
    }
    return fixture(path, body);
  });
  racing.saveMapping('w', '1', 'sc-domain:example.test', 'a');
  const stale = racing.syncAtlas('w', '1', 7);
  await run;
  racing.disconnect();
  release();
  await assert.rejects(stale, /discarded/);
  assert.equal(racing.report('w', '1'), null);
  racing.close();
  console.log(
    'Search Atlas: scope, periods, cache, concurrency, missing data, row limit, quota and disconnect passed',
  );
}
test().catch((e) => {
  console.error(e);
  process.exitCode = 1;
});
