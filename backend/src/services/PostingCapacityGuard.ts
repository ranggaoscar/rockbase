/**
 * Machine-wide daily posting cap (single-IP safety rail).
 *
 * The per-account budget (AccountPostingBudgetService) answers "may this account
 * post again today?". This guard answers "may this MACHINE post again today?" —
 * 200 accounts on one IP must not add up to 200 posts a day.
 *
 * Counter: rockbase:posting-cap:<YYYY-MM-DD WIB>, TTL 2 days.
 * Worker concurrency is 1, so INCR/DECR without a Lua script is already serial.
 */
import IORedis from 'ioredis';
import { POSTING_DAILY_CAP_PER_MACHINE, resolveActiveWindow } from '../config/pacing';

export interface CapacityClient {
  incr(key: string): Promise<number>;
  decr(key: string): Promise<number>;
  expire(key: string, seconds: number): Promise<number>;
  get(key: string): Promise<string | null>;
}

export interface CapacityDecision {
  allowed: boolean;
  used: number;
  cap: number;
  key: string;
}

export function postingCapacityKey(now: Date = new Date()): string {
  // Key by WIB calendar day so the reset lines up with the active window.
  const wib = new Date(now.getTime() + 7 * 60 * 60 * 1000);
  const day = `${wib.getUTCFullYear()}-${String(wib.getUTCMonth() + 1).padStart(2, '0')}-${String(wib.getUTCDate()).padStart(2, '0')}`;
  return `rockbase:posting-cap:${day}`;
}

const COUNTER_TTL_SECONDS = 2 * 24 * 60 * 60;

function defaultClientFactory(): CapacityClient {
  return new IORedis({
    host: process.env.REDIS_HOST || '127.0.0.1',
    port: parseInt(process.env.REDIS_PORT || '6379'),
    maxRetriesPerRequest: 2,
    enableReadyCheck: false,
    lazyConnect: true,
  }) as unknown as CapacityClient;
}

export class PostingCapacityGuard {
  private client: CapacityClient | null = null;

  constructor(
    private clientFactory: () => CapacityClient = defaultClientFactory,
    private cap: number = POSTING_DAILY_CAP_PER_MACHINE,
  ) {}

  private getClient(): CapacityClient {
    if (!this.client) this.client = this.clientFactory();
    return this.client;
  }

  async tryConsume(now: Date = new Date()): Promise<CapacityDecision> {
    const key = postingCapacityKey(now);
    const client = this.getClient();
    const used = await client.incr(key);
    if (used === 1) {
      await client.expire(key, COUNTER_TTL_SECONDS);
    }
    if (used > this.cap) {
      // Do not consume a slot for a post that will be deferred.
      await client.decr(key);
      return { allowed: false, used: this.cap, cap: this.cap, key };
    }
    return { allowed: true, used, cap: this.cap, key };
  }

  async usedToday(now: Date = new Date()): Promise<number> {
    const raw = await this.getClient().get(postingCapacityKey(now));
    const parsed = Number(raw);
    return Number.isFinite(parsed) ? parsed : 0;
  }
}

export const postingCapacityGuard = new PostingCapacityGuard();

/**
 * When the machine cap is already exhausted, the next safe slot is the start of
 * the next active window (08:00 WIB tomorrow).
 */
export function nextSlotAfterCapExhausted(now: Date = new Date()): Date {
  const window = resolveActiveWindow(now);
  if (!window.within) return window.nextStart;
  return new Date(window.windowStart.getTime() + 24 * 60 * 60 * 1000);
}
