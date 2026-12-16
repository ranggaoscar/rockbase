/**
 * Read-only re-check of a publication that stayed AMBIGUOUS after its single Share.
 *
 * The state lives in AndroidJob.result.reconcile (no migration). A re-check only reads the profile
 * and the newest post; it never stages media, opens Create or presses Share. A confirmed post moves
 * the job to COMPLETED / RECONCILED; anything else stays AMBIGUOUS until the attempts run out.
 */
const MIN = 60_000;
/** Delay before each attempt: the first one after the ambiguous result, then after every miss. */
export const RECONCILE_DELAYS_MS = [10 * MIN, 30 * MIN, 120 * MIN] as const;

export interface ReconcileState {
  dueAt: string;
  attempts: number;
  limit: number;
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

export function reconcilePending(status: string, publishBoundaryAt: Date | null, result: unknown): boolean {
  const state = reconcileState(result);
  return status === 'AMBIGUOUS' && Boolean(publishBoundaryAt) && !!state && !state.done && state.attempts < state.limit;
}

export function firstReconcile(now = new Date()): ReconcileState {
  return { dueAt: new Date(now.getTime() + RECONCILE_DELAYS_MS[0]).toISOString(), attempts: 0, limit: RECONCILE_DELAYS_MS.length };
}

/** Delay after the given (1-based) attempt; the last attempt has no follow-up. */
export function nextReconcileDue(attempt: number, now = new Date()): string {
  const delay = RECONCILE_DELAYS_MS[Math.min(attempt, RECONCILE_DELAYS_MS.length - 1)];
  return new Date(now.getTime() + delay).toISOString();
}

/** Compact view for the agent API and the Campaign Monitor. */
export function reconcileView(status: string, result: unknown) {
  const state = reconcileState(result);
  if (!state) return null;
  const phase = state.done ? 'confirmed' : status === 'AMBIGUOUS' && state.attempts < state.limit ? 'pending' : 'exhausted';
  return { state: phase, attempts: state.attempts, limit: state.limit,
    nextAt: phase === 'pending' ? state.dueAt : null, lastAt: state.lastAt ?? null, detail: state.detail ?? null };
}
