import { build, type BuildOptions } from 'esbuild';
import { ChromeRenderer } from '../../../src/observe/chrome';

const { SDK_TEXT_LOADERS } = require('../../../../../scripts/shared/sdkLibrary') as {
  readonly SDK_TEXT_LOADERS: BuildOptions['loader'];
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
      loader: SDK_TEXT_LOADERS,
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
