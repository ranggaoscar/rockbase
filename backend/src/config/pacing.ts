/**
 * Central pacing configuration for social posting automation.
 *
 * Single source of truth for the posting worker and for agent-facing capacity
 * reporting. Values are env-overridable so a fleet can be tuned without code
 * changes, but the defaults are the reviewed safe values:
 *
 *   - 30-90s throttle between any two posts (global, same IP)
 *   - 5 posts per batch, then a 5 minute batch delay
 *   - 3 posts per account per day (hard budget, enforced in Redis by
 *     AccountPostingBudgetService when the worker reserves a slot)
 *
 * Active hours are described here for reporting only; the posting worker does
 * not enforce them yet (engagement/campaign workers do). It is reported
 * honestly as not enforced by /internal/hermes/capacity.
 */
function positiveNumber(value: string | undefined, fallback: number): number {
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

const throttleMin = positiveNumber(process.env.POSTING_THROTTLE_MIN_SECONDS, 30);
const throttleMax = positiveNumber(process.env.POSTING_THROTTLE_MAX_SECONDS, 90);

export const POSTING_WORKER_CONCURRENCY = Math.floor(
  positiveNumber(process.env.POSTING_WORKER_CONCURRENCY, 1),
);

export const HUMAN_CONFIG = {
  throttle: { min: throttleMin, max: Math.max(throttleMin, throttleMax) },
  batchDelay: positiveNumber(process.env.POSTING_BATCH_DELAY_SECONDS, 300),
  maxBatchSize: Math.floor(positiveNumber(process.env.POSTING_BATCH_SIZE, 5)),
  maxPerAccountPerDay: Math.floor(positiveNumber(process.env.POSTING_MAX_PER_ACCOUNT_PER_DAY, 3)),
  randomize: true,
} as const;

/** Active hours used by engagement/campaign workers (Asia/Jakarta, UTC+7). */
export const HUMAN_ACTIVE_WINDOW = {
  timeZone: 'Asia/Jakarta',
  startHour: 8,
  endHour: 22,
} as const;
