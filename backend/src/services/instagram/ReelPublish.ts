/** A Reel always needs its own durable opt-in. Never derive it from photo approval. */
export type ReelPublish = 'direct_only' | 'disable_meta_ai' | 'allow_meta_ai';
export function isReelPublish(value: unknown): value is ReelPublish {
  return value === 'direct_only' || value === 'disable_meta_ai' || value === 'allow_meta_ai';
}

export function reelPublishMode(): ReelPublish | null {
  const mode = process.env.ANDROID_REEL_PUBLISH_MODE;
  return process.env.ANDROID_PUBLISH_APPROVED === 'true' && isReelPublish(mode) ? mode : null;
}

// AndroidJob.result is also the durable job envelope before execution. Bind an audio decision
// to the admitted account/slot, not to whichever account later occupies that slot.
export function reelDecision(mode: ReelPublish, account: { username: string; androidUserId: number | null }) {
  return { reelPublish: mode, reelUsername: account.username, reelSlot: account.androidUserId ?? 0 };
}

export function savedReelPublish(result: unknown): ReelPublish | null {
  const mode = (result as { reelPublish?: unknown } | null)?.reelPublish;
  return isReelPublish(mode) ? mode : null;
}
