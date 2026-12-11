/*
 * Opt-in render progress on stderr (`ASHFOX_RENDER_TRACE=1`): one timestamped line per render
 * stage, so a capture killed by a harness timeout shows which stage it was waiting on.
 */
const started = Date.now();

/**
 * Writes `render +<ms> <stage>` to stderr when render tracing is enabled.
 * Await delivery in preparation workers: their stderr uses a separate asynchronous channel
 * from their result, and the parent terminates the worker as soon as the result arrives.
 * Main-thread callers need not wait because stderr drains on normal process exit.
 */
export const traceRender = async (stage: string): Promise<void> => {
  if (process.env.ASHFOX_RENDER_TRACE !== '1') return;
  return new Promise<void>((resolve, reject) => {
    process.stderr.write(`render +${Date.now() - started}ms ${stage}\n`, (error) =>
      error ? reject(error) : resolve(),
    );
  });
};
