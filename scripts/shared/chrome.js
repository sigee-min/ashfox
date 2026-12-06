'use strict';

const fs = require('node:fs');
const path = require('node:path');

const LINUX_GL_ARGS = Object.freeze([
  '--use-gl=angle',
  '--use-angle=swiftshader-webgl',
  '--ignore-gpu-blocklist',
]);

const EXECUTABLE_NAMES = Object.freeze([
  'google-chrome',
  'chromium',
  'chromium-browser',
  'chrome.exe',
]);

const WINDOWS_CHROME_REL = path.join('Google', 'Chrome', 'Application', 'chrome.exe');

/** Pure-FS cross-platform Chrome/Chromium executable locator (respects ASHFOX_CHROME_PATH). */
const findChromeExecutable = (env = process.env, platform = process.platform) => {
  const override = env.ASHFOX_CHROME_PATH;
  const candidates = override
    ? [override]
    : [
        ...(platform === 'darwin'
          ? [
              '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
              '/Applications/Chromium.app/Contents/MacOS/Chromium',
            ]
          : []),
        ...(platform === 'win32'
          ? ['PROGRAMFILES', 'PROGRAMFILES(X86)', 'LOCALAPPDATA'].flatMap((key) =>
              env[key] ? [path.join(env[key], WINDOWS_CHROME_REL)] : [],
            )
          : []),
        ...(env.PATH ?? '')
          .split(path.delimiter)
          .filter(Boolean)
          .flatMap((directory) => EXECUTABLE_NAMES.map((name) => path.join(directory, name))),
      ];
  return (
    candidates.find((file) => {
      try {
        fs.accessSync(file, fs.constants.X_OK);
        return fs.statSync(file).isFile();
      } catch {
        return false;
      }
    }) ?? null
  );
};

/** Shared headless Chrome launch flags across thumbnail rendering and browser QA. */
const chromeLaunchArgs = ({
  profile,
  width,
  height,
  url,
  extraArgs = [],
  platform = process.platform,
}) => [
  '--headless=new',
  '--no-first-run',
  '--no-default-browser-check',
  '--disable-background-networking',
  '--disable-dev-shm-usage',
  ...(platform === 'linux' ? LINUX_GL_ARGS : []),
  `--user-data-dir=${profile}`,
  `--window-size=${width},${height}`,
  ...extraArgs,
  url,
];

module.exports = Object.freeze({
  LINUX_GL_ARGS,
  chromeLaunchArgs,
  findChromeExecutable,
});
