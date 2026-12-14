import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import path from 'node:path';

const require = createRequire(import.meta.url);
const { chromeLaunchArgs, findChromeExecutable } = require('../../../../scripts/shared/chrome.js');

export const BROWSER_CASES = [
  ['studio', 1440, false, false, '/assets/'],
  ['landing', 1440, false, false],
  ['studio', 390, false, false, '/ko/assets/'],
  ['studio', 320, false, false, '/assets/'],
  ['landing', 390, false, false],
  ['landing', 320, false, false],
  ['landing', 390, true, false],
  ['landing', 390, true, true],
  ['landing', 1440, false, false, '/ko/'],
  ['landing', 390, false, false, '/ko/'],
  ['landing', 320, true, true, '/ko/'],
  ...['/assets/', '/ko/assets/'].map((route) => [
    'studio-deeplink',
    1440,
    false,
    false,
    `${route}?asset=tideline_heron`,
  ]),
  ...['/docs/language/reference/', '/docs/guides/game-assets/'].flatMap((route) => [
    ['docs-tables', 320, false, false, route],
    ['docs-tables', 320, false, false, `/ko${route}`],
    ['docs-tables', 1440, false, false, route],
  ]),
  ...['/docs/guides/install/', '/ko/docs/guides/install/'].flatMap((route) =>
    [320, 390, 780, 781, 1440].map((width) => ['docs', width, false, false, route]),
  ),
];

export const isFastLayoutCase = (testCase) => {
  const [mode, width, , missing, locale = '/'] = testCase;
  if (mode === 'landing') {
    return !(width === 390 && missing && locale === '/');
  }
  return mode === 'studio';
};

const CASE_TIMEOUT_MS = Number(process.env.ASHFOX_BROWSER_CASE_TIMEOUT_MS) || 360000;

const launchCaseBrowser = ({ port, width, reduced, profile, state }) => {
  const chromePath = findChromeExecutable();
  if (!chromePath) {
    return Promise.reject(
      new Error('Chrome/Chromium is required for browser tests. Set ASHFOX_CHROME_PATH.'),
    );
  }
  return new Promise((resolve, reject) => {
    const browser = spawn(
      chromePath,
      chromeLaunchArgs({
        profile,
        width,
        height: 1000,
        url: `http://127.0.0.1:${port}/test`,
        extraArgs: [
          '--autoplay-policy=no-user-gesture-required',
          `--disk-cache-dir=${path.join(profile, 'disk-cache')}`,
          ...(reduced ? ['--force-prefers-reduced-motion'] : []),
        ],
      }),
      { stdio: 'ignore' },
    );
    let verdict = null;
    const timeout = setTimeout(() => browser.kill('SIGTERM'), CASE_TIMEOUT_MS);
    state.onDone = (value) => {
      verdict = value;
      browser.kill('SIGTERM');
    };
    browser.on('error', reject);
    browser.on('close', () => {
      clearTimeout(timeout);
      state.onDone = undefined;
      resolve(verdict);
    });
  });
};

export const runBrowserCase = async ({ server, state }, testCase, caseIndex = 0, sharedProfile) => {
  const [mode, width, reduced, missing, locale = '/'] = testCase;
  const fastLayout = isFastLayoutCase(testCase);
  state.testMode = mode;
  state.viewportWidth = width;
  state.localePath = locale;
  state.missingModel = missing;
  state.fastLayout = fastLayout;
  state.catalog404s = [];
  const ownProfile = !sharedProfile;
  const profile = sharedProfile || (await mkdtemp(path.join(tmpdir(), 'ashfox-site-test-')));
  try {
    const report = await launchCaseBrowser({
      port: server.address().port,
      width,
      reduced,
      profile,
      state,
    });
    await writeFile(
      path.join(tmpdir(), `ashfox-landing-browser-${mode}-${width}-${caseIndex}.json`),
      JSON.stringify(report, null, 2),
    );
    assert.deepEqual(
      state.catalog404s,
      [],
      `[${mode} ${locale} ${width}px]: 404 on /media/catalog/*: ${state.catalog404s.join(', ')}`,
    );
    assert.equal(
      report?.result,
      'passed',
      `[${mode} ${locale} ${width}px]: ${report?.status || `no verdict within ${CASE_TIMEOUT_MS}ms`}`,
    );
    console.log(
      `Browser verified [${mode}]: ${locale} ${width}px, reduced motion ${reduced}${fastLayout ? ' (fast-layout)' : ''}`,
    );
  } finally {
    if (ownProfile) {
      await rm(profile, {
        recursive: true,
        force: true,
        maxRetries: 10,
        retryDelay: 200,
      });
    }
  }
};
