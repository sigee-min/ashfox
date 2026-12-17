import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';
import chrome from '../shared/chrome.js';
import staticServer from '../shared/staticServer.js';
import { buildBaseStaticAssets } from '../../apps/site/scripts/build/assets.mjs';
import { localeRegistry } from '../../apps/site/src/locales.mjs';
import { renderAssetsPage } from '../../apps/site/src/templates/assets.mjs';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');

const siteSrc = path.join(repoRoot, 'apps/site/src');
// Run outside the Studio document: its load/DOMContentLoaded events may never fire.
const waitForMutation = (frame, predicate, limit, message) =>
  new Promise((resolve, reject) => {
    const finish = (error) => {
      observer.disconnect();
      clearTimeout(timer);
      if (error) reject(error);
      else resolve();
    };
    const check = () => {
      try {
        if (predicate()) finish();
      } catch (error) {
        finish(error);
      }
    };
    const observer = new MutationObserver(check);
    const timer = setTimeout(() => finish(Error(message)), limit);
    observer.observe(frame.contentDocument, {
      subtree: true,
      childList: true,
      attributes: true,
      characterData: true,
    });
    check();
  });

const checkStalledViewerPages = async (waitFor) => {
  const check = async (frame, deadline) => {
    const q = (selector) => frame.contentDocument?.querySelector(selector);
    const lang = frame.src;
    await waitFor(
      frame,
      () => q('[data-gallery-page][aria-current="page"]'),
      Math.max(0, deadline - Date.now()),
      `${lang}: Studio gallery did not initialize while viewer was pending`,
    );
    const copy = JSON.parse(frame.contentDocument.body.dataset.siteCopy);
    q('[data-gallery-card]').click();
    if (q('[data-studio-stage]').hidden || q('[data-stage-loading]').hidden) {
      throw Error(`${lang}: selection did not enter 3D loading while viewer was pending`);
    }
    await waitFor(
      frame,
      () =>
        q('[data-stage-3d] [role="status"]:not([hidden])')?.textContent ===
          copy.viewerUnavailable &&
        q('[data-stage-loading]').hidden &&
        q('[data-inspector-3d]').hidden,
      20000,
      `${lang}: selection did not reach localized viewer unavailability`,
    );
  };
  // Attach to the navigated document before deferred Studio scripts execute.
  const start = (frame) =>
    new Promise((resolve, reject) => {
      const deadline = Date.now() + 10000;
      const timer = setTimeout(() => reject(Error(frame.src + ' did not initialize')), 10000);
      frame.addEventListener(
        'studio-document',
        () => {
          clearTimeout(timer);
          resolve(check(frame, deadline));
        },
        { once: true },
      );
      frame.src = frame.dataset.src;
    });
  const failure = await Promise.all([...document.querySelectorAll('iframe')].map(start)).then(
    () => '',
    (error) => error?.message || String(error) || 'Startup check failed',
  );
  await fetch('/done', { method: 'POST', body: failure });
};

const buildPages = async (outputRoot) => {
  await mkdir(path.join(outputRoot, 'static'));
  const assets = await buildBaseStaticAssets({
    sourceRoot: siteSrc,
    outputRoot,
  });
  assets.studioJs = '/static/studio-test.js';
  await build({
    entryPoints: [path.join(siteSrc, 'studio/index.js')],
    bundle: true,
    platform: 'browser',
    format: 'iife',
    outfile: path.join(outputRoot, assets.studioJs),
  });
  const locales = localeRegistry.locales;
  const model = {
    domain: 'model',
    outputHref: '/media/x.glb',
    meta: {},
    id: 'x',
    sourcePath: 'x.ashfox',
    sourceHref: '/x',
  };
  return new Map(
    locales.map((locale) => [
      `${locale.prefix}/assets/`,
      renderAssetsPage({
        assets: { ...assets, viewerJs: `/static/viewer-${locale.code}.js` },
        catalog: [model],
        config: { siteOrigin: '' },
        locale,
      }),
    ]),
  );
};

const createFixture = (pages, outputRoot) => {
  const held = new Map();
  const requests = [];
  const verdict = Promise.withResolvers();
  const server = createServer(async (request, response) => {
    const { pathname } = new URL(request.url, 'http://localhost');
    requests.push(pathname);
    if (pathname.startsWith('/static/viewer-')) {
      assert.ok(!held.has(pathname), 'duplicate viewer request');
      held.set(pathname, response);
      return; // Do not send even the headers until the browser verdict has arrived.
    }
    if (pathname === '/done') {
      let body = '';
      for await (const chunk of request) body += chunk;
      response.end();
      verdict.resolve(body);
      return;
    }
    if (pathname === '/') {
      const frames = [...pages.keys()].map((url) => `<iframe data-src="${url}"></iframe>`).join('');
      response
        .writeHead(200, { 'Content-Type': 'text/html' })
        .end(`${frames}<script>(${checkStalledViewerPages})(${waitForMutation})</script>`);
    } else if (pages.has(pathname)) {
      response
        .writeHead(200, { 'Content-Type': 'text/html' })
        .end(
          pages.get(pathname) +
            '<script>frameElement.dispatchEvent(new Event("studio-document"))</script>',
        );
    } else {
      staticServer.serveStaticFile(request, response, {
        rootDir: outputRoot,
        pathname,
      });
    }
  });
  return { server, verdict, held, requests };
};

const testStalledViewerStartup = async (outputRoot) => {
  const chromePath = chrome.findChromeExecutable();
  assert.ok(chromePath, 'Chrome/Chromium is required for the viewer startup regression');
  const pages = await buildPages(outputRoot);
  const { server, verdict, held, requests } = createFixture(pages, outputRoot);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const browser = spawn(
    chromePath,
    chrome.chromeLaunchArgs({
      profile: path.join(outputRoot, 'profile'),
      extraArgs: ['--disable-background-timer-throttling', '--disable-renderer-backgrounding'],
      width: 1280,
      height: 800,
      url: `http://127.0.0.1:${server.address().port}/`,
    }),
    { stdio: ['ignore', 'ignore', 'pipe'] },
  );
  let diagnostics = '';
  browser.stderr.setEncoding('utf8').on('data', (chunk) => {
    diagnostics = (diagnostics + chunk).slice(-2048);
  });
  const closed = new Promise((resolve) => browser.once('close', resolve));
  void closed.then(() => verdict.resolve('Browser exited before verdict'));
  browser.once('error', verdict.reject);
  const timeout = setTimeout(
    () =>
      verdict.reject(
        Error(`No browser startup verdict. Requests: ${requests.join(', ')}\n${diagnostics}`),
      ),
    35000,
  );
  try {
    assert.equal(await verdict.promise, '');
    assert.deepEqual(
      new Set(held.keys()),
      new Set(localeRegistry.locales.map(({ code }) => `/static/viewer-${code}.js`)),
    );
    assert.ok(
      [...held.values()].every((response) => !response.writableEnded && !response.destroyed),
      'all viewer requests must still be pending at the verdict',
    );
  } finally {
    clearTimeout(timeout);
    browser.kill('SIGTERM');
    server.closeAllConnections();
    await Promise.all([closed, new Promise((resolve) => server.close(resolve))]);
  }
};

const outputRoot = await mkdtemp(path.join(tmpdir(), 'ashfox-startup-'));
try {
  await testStalledViewerStartup(outputRoot);
  console.log('Stalled viewer startup passed for both Studio locales');
} finally {
  await rm(outputRoot, { recursive: true, force: true });
}
