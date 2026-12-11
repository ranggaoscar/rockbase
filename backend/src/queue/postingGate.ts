/**
 * The gate every posting job passes before it may touch an account.
 *
 * Order matters: active hours first (cheapest, no state), then the machine-wide
 * daily cap (consumes a Redis slot only when the job will actually run).
 * Deferral never fails a job — BullMQ's DelayedError + moveToDelayed keeps the
 * post intact for the next window instead of burning a retry.
 */
import { resolveActiveWindow } from '../config/pacing';
import {
  nextSlotAfterCapExhausted,
  postingCapacityGuard,
  type CapacityDecision,
} from '../services/PostingCapacityGuard';

export interface DeferrableJob {
  id?: string | null;
  moveToDelayed(timestamp: number, token?: string): Promise<unknown>;
}

export interface PostingGateDeps {
  now?: Date;
  capacity?: { tryConsume(now: Date): Promise<CapacityDecision> };
}

export type PostingGateReason = 'outside_active_hours' | 'machine_daily_cap_reached';

export interface PostingGateResult {
  deferred: boolean;
  reason?: PostingGateReason;
  until?: Date;
  capacityUsed?: number;
  capacityCap?: number;
}

export async function evaluatePostingGate(
  job: DeferrableJob,
  token: string | undefined,
  deps: PostingGateDeps = {},
): Promise<PostingGateResult> {
  const now = deps.now ?? new Date();

  const window = resolveActiveWindow(now);
  if (!window.within) {
    await job.moveToDelayed(window.nextStart.getTime(), token);
    return { deferred: true, reason: 'outside_active_hours', until: window.nextStart };
  }

  const capacity = deps.capacity ?? postingCapacityGuard;
  const decision = await capacity.tryConsume(now);
  if (!decision.allowed) {
    const nextSlot = nextSlotAfterCapExhausted(now);
    await job.moveToDelayed(nextSlot.getTime(), token);
    return {
      deferred: true,
      reason: 'machine_daily_cap_reached',
      until: nextSlot,
      capacityUsed: decision.used,
      capacityCap: decision.cap,
    };
  }

  return { deferred: false, capacityUsed: decision.used, capacityCap: decision.cap };
}
