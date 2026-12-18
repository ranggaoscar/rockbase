/**
 * Human pacing for phone posts (agent batches on physical phones).
 *
 * A phone does one account at a time anyway; pacing decides WHEN each account's session starts and
 * how long it looks around. Plan time spreads a batch over the active window; run time re-checks the
 * same rules against what really happened on the device (sessions overrun, operators intervene).
 *
 *   cepat  : 20–60 s pause between accounts → roughly one post every 4.5–5.5 min per phone (default)
 *   normal : 3–8 min                         → roughly every 8–13 min
 *   santai : 10–20 min                       → roughly every 15–25 min
 *
 * Measured on 23 successful phone jobs (18 Dec): warm-up averaged 110 s and linger 48 s, almost half of
 * a 5.6 min session. The cepat profile now keeps both short but still present (30–60 s / 10–25 s), and
 * the hard 4-minute floor between two publications from one phone is unchanged.
 *
 * One Share attempt per account per WIB day. Paced jobs additionally run 08:00–22:00 WIB with no
 * two publications from the same phone less than MIN_POST_SPACING_MS apart.
 */
import { resolveActiveWindow } from '../config/pacing';

export type PhonePace = 'cepat' | 'normal' | 'santai';
type Range = readonly [number, number];

export interface PaceProfile {
  /** Pause between the end of one account's session and the start of the next, on one phone. */
  gapMs: Range;
  /** Read-only feed scroll before building the post. */
  warmupMs: Range;
  /** Feed scroll after a confirmed publication. */
  lingerMs: Range;
  /** Planning estimate of one whole session (switch + warm-up + post + linger). */
  sessionEstimateMs: number;
}

const MIN = 60_000;
export const PHONE_PACES: Record<PhonePace, PaceProfile> = {
  cepat: { gapMs: [20_000, 60_000], warmupMs: [30_000, 60_000], lingerMs: [10_000, 25_000], sessionEstimateMs: 4 * MIN },
  normal: { gapMs: [3 * MIN, 8 * MIN], warmupMs: [60_000, 180_000], lingerMs: [30_000, 90_000], sessionEstimateMs: 5 * MIN },
  santai: { gapMs: [10 * MIN, 20 * MIN], warmupMs: [120_000, 240_000], lingerMs: [45_000, 120_000], sessionEstimateMs: 6 * MIN },
};

/** No two publications from one phone closer than this, whatever the pace. */
export const MIN_POST_SPACING_MS = 4 * MIN;
const WIB_OFFSET_MS = 7 * 60 * MIN;
const DAY_MS = 24 * 60 * MIN;

export function parsePace(value: unknown): PhonePace | null {
  return value === 'cepat' || value === 'normal' || value === 'santai' ? value : null;
}

export function defaultPace(): PhonePace {
  return parsePace(process.env.PHONE_POST_PACE) ?? 'cepat';
}

export function paceProfile(value: unknown): PaceProfile | null {
  const pace = parsePace(value);
  return pace ? PHONE_PACES[pace] : null;
}

export const randomIn = (range: Range, random: () => number = Math.random) =>
  Math.round(range[0] + (range[1] - range[0]) * random());

/**
 * Queue order for one phone. 'random' shuffles everything; 'slot' groups accounts by app slot
 * (platform + Instagram slot: main app, Dual app, other slots) so the phone changes app as rarely
 * as possible, and shuffles only inside each group. The app order is fixed: Instagram (slot 0, 999,
 * …), then TikTok.
 */
export type BatchOrder = 'random' | 'slot';
export function parseBatchOrder(value: unknown): BatchOrder | null {
  return value === 'random' || value === 'slot' ? value : null;
}
const slotRank = (item: { platform: string; androidUserId: number | null }) =>
  (item.platform === 'Instagram' ? 0 : item.platform === 'TikTok' ? 10_000 : 20_000) + (item.androidUserId ?? 0);
export function orderPhoneQueue<T extends { platform: string; androidUserId: number | null }>(
  items: T[], order: BatchOrder, random: () => number = Math.random,
): T[] {
  const list = items.slice();
  const shuffle = (group: T[]) => {
    for (let i = group.length - 1; i > 0; i--) {
      const j = Math.floor(random() * (i + 1));
      [group[i], group[j]] = [group[j], group[i]];
    }
  };
  if (order === 'random') { shuffle(list); return list; }
  const groups = new Map<number, T[]>();
  for (const item of list) {
    const key = slotRank(item);
    const group = groups.get(key) ?? [];
    group.push(item); groups.set(key, group);
  }
  return [...groups.keys()].sort((a, b) => a - b).flatMap((key) => { const group = groups.get(key)!; shuffle(group); return group; });
}

/** Stable per-job pause: re-evaluating a waiting job never re-rolls (or shortens) its gap. */
export function gapForJob(jobId: string, pace: PaceProfile): number {
  let hash = 2166136261;
  for (let i = 0; i < jobId.length; i++) hash = Math.imul(hash ^ jobId.charCodeAt(i), 16777619) >>> 0;
  return randomIn(pace.gapMs, () => (hash % 10_000) / 10_000);
}

export function wibDayStart(now: Date): Date {
  return new Date(Math.floor((now.getTime() + WIB_OFFSET_MS) / DAY_MS) * DAY_MS - WIB_OFFSET_MS);
}

/**
 * Planned start time for each post of one phone's queue, in order. Starts inside the active window,
 * adds the session estimate plus a random gap between posts, and rolls into the next morning when
 * the window closes (those posts are reported as tomorrow).
 */
export function planPhoneQueue(count: number, options: { pace: PhonePace; start: Date; random?: () => number }): Date[] {
  const random = options.random ?? Math.random;
  const profile = PHONE_PACES[options.pace];
  const inWindow = (at: Date) => {
    const window = resolveActiveWindow(at);
    return window.within ? at : new Date(window.nextStart.getTime() + randomIn([0, 4 * MIN], random));
  };
  const out: Date[] = [];
  let at = inWindow(new Date(options.start.getTime() + randomIn([0, MIN], random)));
  for (let i = 0; i < count; i++) {
    if (i > 0) at = inWindow(new Date(at.getTime() + profile.sessionEstimateMs + randomIn(profile.gapMs, random)));
    out.push(at);
  }
  return out;
}

export interface PacingFacts {
  now: Date;
  jobId: string;
  pace: PaceProfile;
  notBefore: Date | null;
  /** End of the latest finished social session on this phone (any account). */
  lastSessionEndAt: Date | null;
  /** Latest publish boundary crossed on this phone. */
  lastPublishAt: Date | null;
  /** Publications by this account since 00:00 WIB. */
  accountPostsToday: number;
}

export type PacingDecision =
  | { action: 'run' }
  | { action: 'wait'; until: Date; reason: string }
  | { action: 'skip'; reason: string };

const wib = (at: Date) => new Date(at.getTime() + WIB_OFFSET_MS).toISOString().slice(11, 16);

/** Run-time gate for a paced phone post. Pure: every input is a fact read from the database. */
export function decidePacing(facts: PacingFacts): PacingDecision {
  const cap = 1;
  if (facts.accountPostsToday >= cap) {
    return { action: 'skip', reason: `Daily limit reached: this account already attempted Share ${facts.accountPostsToday}× today (max ${cap})` };
  }
  const window = resolveActiveWindow(facts.now);
  if (!window.within) return { action: 'wait', until: window.nextStart, reason: `Outside active hours (08:00–22:00 WIB); next window ${wib(window.nextStart)} WIB` };
  if (facts.notBefore && facts.notBefore > facts.now) {
    return { action: 'wait', until: facts.notBefore, reason: `Scheduled for ${wib(facts.notBefore)} WIB` };
  }
  if (facts.lastSessionEndAt) {
    const until = new Date(facts.lastSessionEndAt.getTime() + gapForJob(facts.jobId, facts.pace));
    if (until > facts.now) return { action: 'wait', until, reason: `Pause between accounts on this phone until ${wib(until)} WIB` };
  }
  if (facts.lastPublishAt) {
    const until = new Date(facts.lastPublishAt.getTime() + MIN_POST_SPACING_MS);
    if (until > facts.now) return { action: 'wait', until, reason: `Minimum spacing between posts on this phone until ${wib(until)} WIB` };
  }
  return { action: 'run' };
}
