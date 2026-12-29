import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import staticServer from '../shared/staticServer.js';
import { localeRegistry } from '../../apps/site/src/locales.mjs';
import { renderAssetsPage } from '../../apps/site/src/templates/assets.mjs';

const require = createRequire(import.meta.url);
const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const siteDist = path.join(repoRoot, 'apps/site/dist');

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
      const timer = setTimeout(() => reject(Error(`${frame.src} did not initialize`)), 10000);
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

const html = await readFile(path.join(siteDist, 'assets/index.html'), 'utf8');
const [, css] = html.match(/href="(\/static\/tokens-[^"]+\.css)"/) ?? [];
const [, js] = html.match(/src="(\/static\/site-[^"]+\.js)"/) ?? [];
const [, studioJs] = html.match(/src="(\/static\/studio-[^"]+\.js)"/) ?? [];
assert.ok(css && js && studioJs, 'Built site static assets required; run site:build first');
const assets = { css, js, studioJs, social: { landing: '/og.png' } };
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
    staticServer.serveStaticFile(req, res, { rootDir: siteDist, pathname });
  }
});
await new Promise((r) => server.listen(0, '127.0.0.1', r));
const url = `http://127.0.0.1:${server.address().port}/`;
const sharedChrome = globalThis.__ashfoxSiteChrome;
let browser = sharedChrome;
if (!browser) {
  require('../tests/tsRegister.js').register();
  browser = new (require('../../apps/cli/src/observe/chrome.ts').ChromeRenderer)({
    observerBundle: null,
  });
}
const timeout = setTimeout(
  () => verdict.reject(Error(`No verdict. Requests: ${requests.join(', ')}`)),
  35000,
);
try {
  await browser.withPage(async (page) => {
    await page.cdp('Emulation.setDeviceMetricsOverride', {
      width: 1280,
      height: 800,
      deviceScaleFactor: 1,
      mobile: false,
    });
    // The held viewer script intentionally prevents the document load event from firing.
    await page.cdp('Page.navigate', { url });
    assert.equal(await verdict.promise, '');
  });
  assert.deepEqual(
    new Set(held.keys()),
    new Set(localeRegistry.locales.map(({ code }) => `/static/viewer-${code}.js`)),
  );
  assert.ok([...held.values()].every((r) => !r.writableEnded && !r.destroyed));
} finally {
  clearTimeout(timeout);
  if (!sharedChrome) await browser.close();
  for (const r of held.values()) r.destroy();
  server.closeAllConnections();
  await new Promise((r) => server.close(r));
}
console.log('Stalled viewer startup passed for both Studio locales');
