import { build, type Plugin } from 'esbuild';
import { ChromeRenderer } from '../../../src/observe/chrome';

const { sdkShaders } = require('../../../../../scripts/shared/sdkLibrary') as {
  readonly sdkShaders: Plugin;
};

/** Runs `run` with a fresh ChromeRenderer loaded with the world observation harness. */
export const withWorldHarness = async <T>(
  run: (browser: ChromeRenderer) => Promise<T>,
): Promise<T> => {
  const bundle = (
    await build({
      entryPoints: [
        require.resolve('../../../../../packages/render-core/tests/integration/support/worldharness'),
      ],
      bundle: true,
      platform: 'browser',
      format: 'iife',
      globalName: 'WorldTextureTest',
      plugins: [sdkShaders],
      write: false,
    })
  ).outputFiles[0]!.text;
  const browser = new ChromeRenderer({ observerBundle: bundle });
  try {
    await browser.start();
    return await run(browser);
  } finally {
    await browser.close();
  }
};
