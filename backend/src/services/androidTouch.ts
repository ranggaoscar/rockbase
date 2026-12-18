/**
 * Touch input for real phones, as `adb shell` arguments (one shell line).
 *
 * Every gesture is preceded by KEYCODE_UNKNOWN. Without user input a phone with a normal screen
 * timeout dims a few seconds before it would sleep, and while dimmed Android marks touches as not
 * interactive (`mTouchInteractiveUnavailable: true`): the first touch only brightens the screen and
 * never reaches the app. Measured on a Redmi 12 / Android 15 with a 30 s timeout: after 26 s idle
 * 3 of 4 taps were lost; with the key first 6 of 6 landed. KEYCODE_UNKNOWN counts as user activity
 * but does nothing in any app. Phones that never dim (timeout "never") are unaffected.
 *
 * Taps are a 70–120 ms stationary press instead of `input tap` (DOWN and UP in the same instant),
 * which behaves like a finger and stays far below the ~400 ms long press.
 */
const KEEP_AWAKE = ['input', 'keyevent', 'KEYCODE_UNKNOWN', ';'];

export function tapArgs(x: number, y: number, random: () => number = Math.random): string[] {
  const px = String(Math.round(x)), py = String(Math.round(y));
  return [...KEEP_AWAKE, 'input', 'swipe', px, py, px, py, String(70 + Math.round(50 * random()))];
}

export function swipeArgs(x1: number, y1: number, x2: number, y2: number, durationMs: number): string[] {
  return [...KEEP_AWAKE, 'input', 'swipe', ...[x1, y1, x2, y2, durationMs].map((v) => String(Math.round(v)))];
}
