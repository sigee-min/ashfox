/*
 * Opt-in render progress on stderr (`ASHFOX_RENDER_TRACE=1`): one timestamped line per render
 * stage, so a capture killed by a harness timeout shows which stage it was waiting on.
 */
const started = Date.now();

/** Writes `render +<ms> <stage>` to stderr when render tracing is enabled. */
export const traceRender = (stage: string): void => {
  if (process.env.ASHFOX_RENDER_TRACE !== '1') return;
  process.stderr.write(`render +${Date.now() - started}ms ${stage}\n`);
};
