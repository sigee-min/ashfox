/**
 * The one clip playback-time rule for previews and captures, matching engine playback:
 * `loop` wraps, `once` and `hold_on_last_frame` stop on (and hold) the last frame.
 */
export const clipPlaybackTime = (
  loop: 'once' | 'loop' | 'hold_on_last_frame',
  durationSeconds: number,
  elapsedSeconds: number,
): number => {
  if (!(durationSeconds > 0)) return 0;
  if (loop === 'loop') {
    const wrapped = elapsedSeconds % durationSeconds;
    return wrapped < 0 ? wrapped + durationSeconds : wrapped;
  }
  return Math.min(durationSeconds, Math.max(0, elapsedSeconds));
};

// Leaf-change CI probe for #1080 (do not merge)
