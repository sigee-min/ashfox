import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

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
  ['studio-deeplink', 1440, false, false, '/assets/?asset=griffin'],
  ['docs', 1440, false, false, '/ko/docs/guides/install/'],
  ['docs', 390, false, false, '/docs/guides/install/'],
];

export const isFastLayoutCase = (testCase) => {
  const [mode, width, , missing, locale = '/'] = testCase;
  if (mode === 'landing') {
    if (width === 1440 && locale === '/' && !missing) return false;
    if (width === 390 && missing && locale === '/') return false;
    return true;
  }
  if (mode === 'studio') {
    return !(width === 1440 && locale === '/assets/' && !missing);
  }
  return false;
};

const CHROME_PATH =
  process.env.ASHFOX_CHROME_PATH || '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
const CASE_TIMEOUT_MS = Number(process.env.ASHFOX_BROWSER_CASE_TIMEOUT_MS) || 360000;
const LINUX_GL_ARGS =
  process.platform === 'linux'
    ? ['--use-gl=angle', '--use-angle=swiftshader-webgl', '--ignore-gpu-blocklist']
    : [];

const launchCaseBrowser = ({ port, width, reduced, profile, state }) =>
  new Promise((resolve, reject) => {
    const browser = spawn(
      CHROME_PATH,
      [
        '--headless=new',
        '--autoplay-policy=no-user-gesture-required',
        '--no-first-run',
        '--no-default-browser-check',
        '--disable-background-networking',
        '--disable-dev-shm-usage',
        ...LINUX_GL_ARGS,
        `--user-data-dir=${profile}`,
        `--disk-cache-dir=${path.join(profile, 'disk-cache')}`,
        `--window-size=${width},1000`,
        ...(reduced ? ['--force-prefers-reduced-motion'] : []),
        `http://127.0.0.1:${port}/test`,
      ],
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

export const runBrowserCase = async ({ server, state }, testCase, caseIndex = 0, sharedProfile) => {
  const [mode, width, reduced, missing, locale = '/'] = testCase;
  const fastLayout = isFastLayoutCase(testCase);
  state.testMode = mode;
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
