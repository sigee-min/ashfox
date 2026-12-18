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

const waitForMutation = (frame, predicate, limit, message) =>
  new Promise((resolve, reject) => {
    const finish = (err) => {
      observer.disconnect();
      clearTimeout(timer);
      err ? reject(err) : resolve();
    };
    const check = () => {
      try {
        if (predicate()) finish();
      } catch (e) {
        finish(e);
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
  const start = (frame) =>
    new Promise((resolve, reject) => {
      const deadline = Date.now() + 10000;
      const timer = setTimeout(() => reject(Error(frame.src + ' did not initialize')), 10000);
      frame.addEventListener(
        'studio-document',
        () => {
          clearTimeout(timer);
          resolve(
            (async () => {
              const q = (s) => frame.contentDocument?.querySelector(s);
              await waitFor(
                frame,
                () => q('[data-gallery-page][aria-current="page"]'),
                Math.max(0, deadline - Date.now()),
                `${frame.src}: gallery stuck`,
              );
              const copy = JSON.parse(frame.contentDocument.body.dataset.siteCopy);
              q('[data-gallery-card]').click();
              if (q('[data-studio-stage]').hidden || q('[data-stage-loading]').hidden)
                throw Error(`${frame.src}: not loading`);
              await waitFor(
                frame,
                () =>
                  q('[data-stage-3d] [role="status"]:not([hidden])')?.textContent ===
                    copy.viewerUnavailable &&
                  q('[data-stage-loading]').hidden &&
                  q('[data-inspector-3d]').hidden,
                20000,
                `${frame.src}: no unavailable status`,
              );
            })(),
          );
        },
        { once: true },
      );
      frame.src = frame.dataset.src;
    });
  const failure = await Promise.all([...document.querySelectorAll('iframe')].map(start)).then(
    () => '',
    (e) => e?.message || String(e) || 'Startup check failed',
  );
  await fetch('/done', { method: 'POST', body: failure });
};

const outputRoot = await mkdtemp(path.join(tmpdir(), 'ashfox-startup-'));
try {
  const chromePath = chrome.findChromeExecutable();
  assert.ok(chromePath, 'Chrome/Chromium required');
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
  const model = {
    domain: 'model',
    outputHref: '/media/x.glb',
    meta: {},
    id: 'x',
    sourcePath: 'x.ashfox',
    sourceHref: '/x',
  };
  const pages = new Map(
    localeRegistry.locales.map((locale) => [
      `${locale.prefix}/assets/`,
      renderAssetsPage({
        assets: { ...assets, viewerJs: `/static/viewer-${locale.code}.js` },
        catalog: [model],
        config: { siteOrigin: '' },
        locale,
      }),
    ]),
  );
  const held = new Map(),
    requests = [],
    verdict = Promise.withResolvers();
  const server = createServer(async (req, res) => {
    const { pathname } = new URL(req.url, 'http://localhost');
    requests.push(pathname);
    if (pathname.startsWith('/static/viewer-')) {
      assert.ok(!held.has(pathname));
      held.set(pathname, res);
      return;
    }
    if (pathname === '/done') {
      let body = '';
      for await (const c of req) body += c;
      res.end();
      verdict.resolve(body);
      return;
    }
    if (pathname === '/') {
      const frames = [...pages.keys()].map((u) => `<iframe data-src="${u}"></iframe>`).join('');
      res
        .writeHead(200, { 'Content-Type': 'text/html' })
        .end(`${frames}<script>(${checkStalledViewerPages})(${waitForMutation})</script>`);
    } else if (pages.has(pathname)) {
      res
        .writeHead(200, { 'Content-Type': 'text/html' })
        .end(
          pages.get(pathname) +
            '<script>frameElement.dispatchEvent(new Event("studio-document"))</script>',
        );
    } else {
      staticServer.serveStaticFile(req, res, { rootDir: outputRoot, pathname });
    }
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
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
  browser.stderr.setEncoding('utf8').on('data', (c) => {
    diagnostics = (diagnostics + c).slice(-2048);
  });
  const closed = new Promise((r) => browser.once('close', r));
  void closed.then(() => verdict.resolve('Browser exited before verdict'));
  browser.once('error', verdict.reject);
  const timeout = setTimeout(
    () => verdict.reject(Error(`No verdict. Requests: ${requests.join(', ')}\n${diagnostics}`)),
    35000,
  );
  try {
    assert.equal(await verdict.promise, '');
    assert.deepEqual(
      new Set(held.keys()),
      new Set(localeRegistry.locales.map(({ code }) => `/static/viewer-${code}.js`)),
    );
    assert.ok([...held.values()].every((r) => !r.writableEnded && !r.destroyed));
  } finally {
    clearTimeout(timeout);
    browser.kill('SIGTERM');
    server.closeAllConnections();
    await Promise.all([closed, new Promise((r) => server.close(r))]);
  }
  console.log('Stalled viewer startup passed for both Studio locales');
} finally {
  await rm(outputRoot, { recursive: true, force: true });
}
