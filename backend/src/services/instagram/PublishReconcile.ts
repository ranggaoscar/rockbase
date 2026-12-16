/**
 * Read-only re-checks of publications RockBase cannot confirm by itself (no migration; the state
 * lives in AndroidJob.result.reconcile). A re-check only reads the profile and the newest post; it
 * never stages media, opens Create or presses Share.
 *
 * - AMBIGUOUS: RockBase pressed Share once but could not confirm it. Confirmed → COMPLETED / RECONCILED.
 * - manual: a Reel stopped before Share with its draft or composer left on the phone, so a person may
 *   finish it by hand. Confirmed → COMPLETED / MANUAL_CONFIRMED. Until then the account is held for
 *   the day (see MANUAL_REVIEW_RESULTS), so RockBase never posts a second Reel next to it.
 */
const MIN = 60_000;
/** Delay before each attempt: the first one after the ambiguous result, then after every miss. */
export const RECONCILE_DELAYS_MS = [10 * MIN, 30 * MIN, 120 * MIN] as const;
/** A person needs time to finish a draft; checks are spread over the working day. */
export const MANUAL_RECONCILE_DELAYS_MS = [20 * MIN, 120 * MIN, 360 * MIN] as const;
/** Reel stops that may leave a draft for a person to publish. */
export const MANUAL_REVIEW_RESULTS = ['REEL_MANUAL_REVIEW', 'REEL_AUDIO_REVIEW'] as const;

export interface ReconcileState {
  dueAt: string;
  attempts: number;
  limit: number;
  /** Manual completion check (no Share by RockBase); absent for AMBIGUOUS re-checks. */
  manual?: boolean;
  done?: boolean;
  lastAt?: string;
  confirmedAt?: string;
  detail?: string | null;
}

export function reconcileState(result: unknown): ReconcileState | null {
  const state = (result as { reconcile?: unknown } | null)?.reconcile as Partial<ReconcileState> | undefined;
  if (!state || typeof state !== 'object' || typeof state.dueAt !== 'string' || Number.isNaN(Date.parse(state.dueAt))) return null;
  if (!Number.isSafeInteger(state.attempts) || !Number.isSafeInteger(state.limit)) return null;
  return state as ReconcileState;
}

/** Status a job must still have for its kind of re-check. */
export function reconcileStatus(state: ReconcileState | null): 'AMBIGUOUS' | 'NEEDS_ATTENTION' {
  return state?.manual ? 'NEEDS_ATTENTION' : 'AMBIGUOUS';
}

export function reconcilePending(status: string, publishBoundaryAt: Date | null, result: unknown): boolean {
  const state = reconcileState(result);
  if (!state || state.done || state.attempts >= state.limit) return false;
  return state.manual ? status === 'NEEDS_ATTENTION' && !publishBoundaryAt : status === 'AMBIGUOUS' && Boolean(publishBoundaryAt);
}

const delays = (manual?: boolean) => (manual ? MANUAL_RECONCILE_DELAYS_MS : RECONCILE_DELAYS_MS);

export function firstReconcile(now = new Date()): ReconcileState {
  return { dueAt: new Date(now.getTime() + RECONCILE_DELAYS_MS[0]).toISOString(), attempts: 0, limit: RECONCILE_DELAYS_MS.length };
}

export function firstManualReconcile(now = new Date()): ReconcileState {
  return { dueAt: new Date(now.getTime() + MANUAL_RECONCILE_DELAYS_MS[0]).toISOString(), attempts: 0,
    limit: MANUAL_RECONCILE_DELAYS_MS.length, manual: true };
}

/** Delay after the given (1-based) attempt; the last attempt has no follow-up. */
export function nextReconcileDue(attempt: number, now = new Date(), manual?: boolean): string {
  const list = delays(manual);
  const delay = list[Math.min(attempt, list.length - 1)];
  return new Date(now.getTime() + delay).toISOString();
}

/**
 * A job that may already be on Instagram for this account today without RockBase's Share: a Reel
 * stopped before Share whose draft was not discarded (a person may publish it), or a confirmed
 * manual completion. Counted toward the one-post-per-day limit.
 */
export function heldForManualPost(job: { status: string; verificationResult: string | null; result: unknown }): boolean {
  if (job.status === 'COMPLETED' && job.verificationResult === 'MANUAL_CONFIRMED') return true;
  if (job.status !== 'NEEDS_ATTENTION' || !(MANUAL_REVIEW_RESULTS as readonly string[]).includes(job.verificationResult ?? '')) return false;
  return (job.result as { draftDiscarded?: unknown } | null)?.draftDiscarded !== true;
}

/** Compact view for the agent API and the Campaign Monitor. */
export function reconcileView(status: string, result: unknown) {
  const state = reconcileState(result);
  if (!state) return null;
  const phase = state.done ? 'confirmed'
    : status === reconcileStatus(state) && state.attempts < state.limit ? 'pending' : 'exhausted';
  return { state: phase, manual: Boolean(state.manual), attempts: state.attempts, limit: state.limit,
    nextAt: phase === 'pending' ? state.dueAt : null, lastAt: state.lastAt ?? null, detail: state.detail ?? null };
}
