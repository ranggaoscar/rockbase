/**
 * Tests for the P3 posting gate: active hours (WIB), machine-wide daily cap,
 * and proxy assignment.
 *
 * Pure logic only — no Redis, no queue and no browser. The capacity guard is
 * exercised against an in-memory fake client that mimics INCR/DECR/EXPIRE/GET.
 *
 * Run: npx ts-node --transpile-only src/scripts/posting-pacing-test.ts
 */
import assert from 'assert';
import { resolveActiveWindow, POSTING_DAILY_CAP_PER_MACHINE } from '../config/pacing';
import {
  PostingCapacityGuard,
  postingCapacityKey,
  nextSlotAfterCapExhausted,
  type CapacityClient,
} from '../services/PostingCapacityGuard';
import { evaluatePostingGate } from '../queue/postingGate';
import {
  parseProxyString,
  resolveProxyAssignment,
  ProxyValidationError,
} from '../services/ProxyAssignmentService';

const WIB = 7 * 60 * 60 * 1000;
function wib(iso: string): Date {
  // Helper: turn "2026-12-11T07:59:00" (WIB wall clock) into a UTC Date.
  return new Date(Date.parse(`${iso}+07:00`));
}
function iso(date: Date): string {
  return date.toISOString();
}

function fakeCapacityClient(): CapacityClient & { store: Map<string, number> } {
  const store = new Map<string, number>();
  return {
    store,
    async incr(key: string) { const next = (store.get(key) ?? 0) + 1; store.set(key, next); return next; },
    async decr(key: string) { const next = (store.get(key) ?? 0) - 1; store.set(key, next); return next; },
    async expire() { return 1; },
    async get(key: string) { const value = store.get(key); return value === undefined ? null : String(value); },
  };
}

interface FakeJob {
  id: string;
  moveToDelayed: (timestamp: number, token?: string) => Promise<unknown>;
  delayedUntil?: number;
}

function fakeJob(): FakeJob {
  return {
    id: 'job-1',
    async moveToDelayed(timestamp: number) { this.delayedUntil = timestamp; },
  };
}

async function main() {
  // ── 1. Active window boundaries (Asia/Jakarta, UTC+7) ──────────────
  const beforeOpen = resolveActiveWindow(wib('2026-12-11T07:59:00'));
  assert.strictEqual(beforeOpen.within, false);
  assert.strictEqual(iso(beforeOpen.nextStart), '2026-12-11T01:00:00.000Z', '07:59 WIB defers to 08:00 WIB today');

  assert.strictEqual(resolveActiveWindow(wib('2026-12-11T08:00:00')).within, true);
  assert.strictEqual(resolveActiveWindow(wib('2026-12-11T21:59:59')).within, true);

  const atClose = resolveActiveWindow(wib('2026-12-11T22:00:00'));
  assert.strictEqual(atClose.within, false);
  assert.strictEqual(iso(atClose.nextStart), '2026-12-12T01:00:00.000Z', '22:00 WIB defers to 08:00 WIB tomorrow');

  const midnight = resolveActiveWindow(wib('2026-12-12T00:30:00'));
  assert.strictEqual(iso(midnight.nextStart), '2026-12-12T01:00:00.000Z');

  // Month boundary must not drift (WIB is a fixed offset, no DST).
  const monthEdge = resolveActiveWindow(wib('2027-01-31T23:10:00'));
  assert.strictEqual(iso(monthEdge.nextStart), '2027-02-01T01:00:00.000Z');

  // ── 2. Machine daily cap ───────────────────────────────────────────
  assert.strictEqual(POSTING_DAILY_CAP_PER_MACHINE, 60, 'default machine cap is 60');
  assert.match(postingCapacityKey(wib('2026-12-11T10:00:00')), /^rockbase:posting-cap:2026-12-11$/);
  assert.match(postingCapacityKey(wib('2026-12-11T00:10:00')), /^rockbase:posting-cap:2026-12-11$/, 'day key follows WIB, not UTC');

  const client = fakeCapacityClient();
  const guard = new PostingCapacityGuard(() => client, 2);
  assert.deepStrictEqual(
    (await guard.tryConsume(wib('2026-12-11T10:00:00'))).allowed,
    true,
  );
  assert.strictEqual((await guard.tryConsume(wib('2026-12-11T10:01:00'))).used, 2);
  const rejected = await guard.tryConsume(wib('2026-12-11T10:02:00'));
  assert.strictEqual(rejected.allowed, false, 'third post must be rejected at cap 2');
  assert.strictEqual(await guard.usedToday(wib('2026-12-11T10:02:00')), 2, 'rejected attempt must not consume a slot');

  const nextDay = await guard.tryConsume(wib('2026-12-12T09:00:00'));
  assert.strictEqual(nextDay.allowed, true, 'counter resets on the next WIB day');
  assert.notStrictEqual(postingCapacityKey(wib('2026-12-12T09:00:00')), postingCapacityKey(wib('2026-12-11T10:00:00')));

  // ── 3. Gate decisions ──────────────────────────────────────────────
  const nightJob = fakeJob();
  const nightGate = await evaluatePostingGate(nightJob, 'token-1', {
    now: wib('2026-12-11T23:15:00'),
    capacity: { tryConsume: async () => { throw new Error('capacity must not be consumed outside hours'); } },
  });
  assert.strictEqual(nightGate.deferred, true);
  assert.strictEqual(nightGate.reason, 'outside_active_hours');
  assert.strictEqual(nightJob.delayedUntil, Date.parse('2026-12-12T01:00:00.000Z'));
  assert.strictEqual(nightJob.id, 'job-1');

  const cappedJob = fakeJob();
  const cappedGate = await evaluatePostingGate(cappedJob, undefined, {
    now: wib('2026-12-11T12:00:00'),
    capacity: { tryConsume: async () => ({ allowed: false, used: 60, cap: 60, key: 'k' }) },
  });
  assert.strictEqual(cappedGate.deferred, true);
  assert.strictEqual(cappedGate.reason, 'machine_daily_cap_reached');
  assert.strictEqual(cappedJob.delayedUntil, Date.parse('2026-12-12T01:00:00.000Z'), 'cap deferral waits for tomorrow 08:00 WIB');

  const okJob = fakeJob();
  const okGate = await evaluatePostingGate(okJob, undefined, {
    now: wib('2026-12-11T12:00:00'),
    capacity: { tryConsume: async () => ({ allowed: true, used: 7, cap: 60, key: 'k' }) },
  });
  assert.strictEqual(okGate.deferred, false);
  assert.strictEqual(okGate.capacityUsed, 7);
  assert.strictEqual(okJob.delayedUntil, undefined, 'allowed jobs must not be delayed');

  assert.strictEqual(
    iso(nextSlotAfterCapExhausted(wib('2026-12-11T12:00:00'))),
    '2026-12-12T01:00:00.000Z',
  );

  // ── 4. Proxy parsing ───────────────────────────────────────────────
  assert.deepStrictEqual(parseProxyString('203.0.113.10:8080'), { host: '203.0.113.10', port: 8080, username: undefined, password: undefined });
  assert.deepStrictEqual(parseProxyString('proxy.example.com:3128:user:p%ss'), { host: 'proxy.example.com', port: 3128, username: 'user', password: 'p%ss' });
  assert.deepStrictEqual(parseProxyString('user:secret@proxy.example.com:3128'), { host: 'proxy.example.com', port: 3128, username: 'user', password: 'secret' });
  assert.deepStrictEqual(parseProxyString('http://user:secret@10.0.0.5:8000'), { host: '10.0.0.5', port: 8000, username: 'user', password: 'secret' });

  for (const bad of ['', 'hostonly', 'host:0', 'host:99999', 'host:abc', 'user@host:8080', 'host:8080:user', 'host:8080/path']) {
    assert.throws(() => parseProxyString(bad), ProxyValidationError, `proxy "${bad}" must be rejected`);
  }

  // ── 5. Proxy assignment (reuse, create, clear) ─────────────────────
  const proxies: Array<{ id: string; host: string; port: number; username: string | null }> = [];
  const store = {
    async findUnique({ where }: { where: { id: string } }) {
      return proxies.find((proxy) => proxy.id === where.id) ? { id: where.id } : null;
    },
    async findFirst({ where }: { where: { host: string; port: number; username?: string | null } }) {
      const found = proxies.find((proxy) => proxy.host === where.host && proxy.port === where.port
        && (where.username === undefined || proxy.username === where.username));
      return found ? { id: found.id } : null;
    },
    async create({ data }: { data: { host: string; port: number; username: string | null } }) {
      const created = { id: `px_${proxies.length + 1}`, host: data.host, port: data.port, username: data.username };
      proxies.push(created);
      return { id: created.id };
    },
  };

  assert.deepStrictEqual(await resolveProxyAssignment(store, {}), { proxyId: undefined }, 'no proxy fields means no change');
  const created = await resolveProxyAssignment(store, { proxy: '203.0.113.10:8080' });
  assert.deepStrictEqual(created, { proxyId: 'px_1' });
  assert.strictEqual(proxies.length, 1);

  const reused = await resolveProxyAssignment(store, { proxy: '203.0.113.10:8080' });
  assert.deepStrictEqual(reused, { proxyId: 'px_1' }, 'same target reuses the Proxy row');
  assert.strictEqual(proxies.length, 1);

  const byId = await resolveProxyAssignment(store, { proxyId: 'px_1' });
  assert.deepStrictEqual(byId, { proxyId: 'px_1' });
  assert.deepStrictEqual(await resolveProxyAssignment(store, { proxyId: null }), { proxyId: null }, 'null detaches');
  await assert.rejects(() => resolveProxyAssignment(store, { proxyId: 'missing' }), ProxyValidationError);
  await assert.rejects(() => resolveProxyAssignment(store, { proxy: 'not-a-proxy' }), ProxyValidationError);

  console.log('Posting pacing tests passed');
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
