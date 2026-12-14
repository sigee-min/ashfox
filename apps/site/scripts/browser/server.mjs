import { readdir, readFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { createRequire } from 'node:module';
import path from 'node:path';
import { PAGE_SIZE } from '../../src/studio/pagination.js';
import { renderAssetsPage } from '../../src/templates/assets.mjs';
import { docsHarness, docsTableHarness } from './docs.mjs';
import { landingHarness } from './landing.mjs';
import { studioDeeplinkHarness, studioHarness } from './studio.mjs';

const require = createRequire(import.meta.url);
const { serveStaticFile } = require('../../../../scripts/shared/staticServer.js');

const HARNESS_BY_MODE = {
  landing: landingHarness,
  studio: studioHarness,
  'studio-deeplink': studioDeeplinkHarness,
  docs: docsHarness,
  'docs-tables': docsTableHarness,
};

// Exercise PNG-backed Studio even when the real site build uses client WebGL thumbnails.
const renderPrebuiltFixture = async (root) => {
  const [files, raw] = await Promise.all([
    readdir(path.join(root, 'static')),
    readFile(path.join(root, 'media/catalog/catalog.json'), 'utf8'),
  ]);
  const asset = (prefix, suffix = '.js') => {
    const name = files.find((file) => file.startsWith(prefix) && file.endsWith(suffix));
    if (!name) throw new Error(`Missing compiled fixture asset: ${prefix}`);
    return `/static/${name}`;
  };
  const records = JSON.parse(raw);
  const models = ['model', 'structure'].map((domain) =>
    records.find((item) => item.domain === domain),
  );
  const png = records.find((item) => item.domain === 'sprite').thumbHref;
  const catalog = Array.from({ length: PAGE_SIZE * 3 + 1 }, (_, i) => {
    const href = new URL(png, 'http://localhost');
    href.searchParams.set('fixture', String(i));
    return {
      ...models[i % models.length],
      id: `fixture-${i}`,
      name: { en: `Asset ${i}` },
      thumbHref: href.pathname + href.search,
    };
  });
  return renderAssetsPage({
    assets: {
      css: asset('tokens-', '.css'),
      js: asset('site-'),
      viewerJs: asset('viewer-'),
      studioJs: asset('studio-'),
      social: { landing: '/og.png' },
    },
    catalog,
    config: { siteOrigin: 'http://localhost' },
  });
};

const createTestState = () => ({
  testMode: 'landing',
  viewportWidth: 1440,
  missingModel: false,
  fastLayout: false,
  localePath: '/',
  hold: undefined,
  onDone: undefined,
  catalog404s: [],
});

export const createTestServer = (root) => {
  const state = createTestState();
  const server = createServer(async (request, response) => {
    try {
      const url = new URL(request.url, 'http://localhost');
      if (url.pathname === '/test/studio-thumbnails') {
        response.setHeader('Content-Type', 'text/html');
        response.end(await renderPrebuiltFixture(root));
        return;
      }
      if (state.missingModel && /^\/media\/catalog\/tideline-heron\.glb$/.test(url.pathname)) {
        response.writeHead(404).end();
        return;
      }
      if (url.pathname === '/hold') {
        state.hold = response;
        return;
      }
      if (url.pathname === '/done') {
        let body = '';
        for await (const chunk of request) body += chunk;
        state.hold?.end();
        state.hold = undefined;
        response.end('done');
        state.onDone?.(body ? JSON.parse(body) : null);
        return;
      }
      if (url.pathname === '/test') {
        response.setHeader('Content-Type', 'text/html');
        const template = HARNESS_BY_MODE[state.testMode] || landingHarness;
        const iframeSrc = state.fastLayout
          ? `${state.localePath}${state.localePath.includes('?') ? '&' : '?'}fastLayout=1`
          : state.localePath;
        response.end(
          template
            .replace('data-missing="false"', `data-missing="${state.missingModel}"`)
            .replace('data-fast-layout="false"', `data-fast-layout="${Boolean(state.fastLayout)}"`)
            .replace(
              /iframe src="[^"]+"/,
              `iframe style="width:${state.viewportWidth}px" src="${iframeSrc}"`,
            ),
        );
        return;
      }
      serveStaticFile(request, response, {
        rootDir: root,
        pathname: url.pathname,
        traversalStatus: 403,
        onNotFound: (reqPath) => {
          if (reqPath.startsWith('/media/catalog/')) state.catalog404s.push(reqPath);
        },
      });
    } catch {
      response.writeHead(404).end();
    }
  });

  return { server, state };
};
