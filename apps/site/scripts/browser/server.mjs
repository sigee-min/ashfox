import { createServer } from 'node:http';
import { createRequire } from 'node:module';
import { docsHarness } from './docs.mjs';
import { landingHarness } from './landing.mjs';
import { studioDeeplinkHarness, studioHarness } from './studio.mjs';

const require = createRequire(import.meta.url);
const { serveStaticFile } = require('../../../../scripts/shared/staticServer.js');

const HARNESS_BY_MODE = {
  landing: landingHarness,
  studio: studioHarness,
  'studio-deeplink': studioDeeplinkHarness,
  docs: docsHarness,
};

export const createTestServer = (root) => {
  const state = {
    testMode: 'landing',
    viewportWidth: 1440,
    missingModel: false,
    fastLayout: false,
    localePath: '/',
    hold: undefined,
    onDone: undefined,
    catalog404s: [],
  };

  const server = createServer(async (request, response) => {
    try {
      const url = new URL(request.url, 'http://localhost');
      if (state.missingModel && /^\/media\/catalog\/goblin-wolf-rider\.glb$/.test(url.pathname)) {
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
