import { build, type BuildOptions } from 'esbuild';
import { ChromeRenderer } from '../../../src/observe/chrome';

const { SDK_TEXT_LOADERS } = require('../../../../../scripts/shared/sdkLibrary') as {
  readonly SDK_TEXT_LOADERS: BuildOptions['loader'];
};

/** Bundles a browser observation script against SDK text loaders. */
export const bundleObserver = async (entryPoint: string, globalName: string): Promise<string> =>
  (
    await build({
      entryPoints: [entryPoint],
      bundle: true,
      platform: 'browser',
      format: 'iife',
      globalName,
      loader: SDK_TEXT_LOADERS,
      write: false,
    })
  ).outputFiles[0]!.text;

/** The capture harness of the world renderer. */
export const bundleWorldHarness = (): Promise<string> =>
  bundleObserver(
    require.resolve('../../../../../packages/render-core/tests/integration/support/worldharness'),
    'WorldTextureTest',
  );

/** Runs `run` with a fresh ChromeRenderer on the given observer bundle. */
export const withObserverBundle = async <T>(
  bundleText: string,
  run: (browser: ChromeRenderer) => Promise<T>,
): Promise<T> => {
  const globals = globalThis as typeof globalThis & { ASHFOX_OBSERVER_BUNDLE?: string };
  const prev = globals.ASHFOX_OBSERVER_BUNDLE;
  const browser = new ChromeRenderer();
  try {
    globals.ASHFOX_OBSERVER_BUNDLE = bundleText;
    await browser.start();
    return await run(browser);
  } finally {
    if (prev === undefined) delete globals.ASHFOX_OBSERVER_BUNDLE;
    else globals.ASHFOX_OBSERVER_BUNDLE = prev;
    await browser.close();
  }
};
