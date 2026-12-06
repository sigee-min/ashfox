import { readFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import path from 'node:path';
import { docsHarness } from './docs.mjs';
import { landingHarness } from './landing.mjs';
import { studioDeeplinkHarness, studioHarness } from './studio.mjs';

const HARNESS_BY_MODE = {
  landing: landingHarness,
  studio: studioHarness,
  'studio-deeplink': studioDeeplinkHarness,
  docs: docsHarness,
};

const MIME_BY_EXT = {
  '.html': 'text/html',
  '.js': 'text/javascript',
  '.css': 'text/css',
  '.png': 'image/png',
  '.mp4': 'video/mp4',
  '.gif': 'image/gif',
  '.svg': 'image/svg+xml',
  '.glb': 'model/gltf-binary',
  '.wav': 'audio/wav',
  '.json': 'application/json',
  '.bin': 'application/octet-stream',
  '.ashfox': 'text/plain; charset=utf-8',
};

export const createTestServer = (root) => {
  const state = {
    testMode: 'landing',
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
            .replace(/iframe src="[^"]+"/, `iframe src="${iframeSrc}"`),
        );
        return;
      }
      const relative = url.pathname.endsWith('/') ? `${url.pathname}index.html` : url.pathname;
      const target = path.resolve(root, `.${relative}`);
      if (!target.startsWith(root + path.sep)) {
        response.writeHead(403).end();
        return;
      }
      response.setHeader(
        'Content-Type',
        MIME_BY_EXT[path.extname(target)] || 'application/octet-stream',
      );
      response.end(await readFile(target));
    } catch {
      const reqPath = (request.url || '').split('?')[0];
      if (reqPath.startsWith('/media/catalog/')) state.catalog404s.push(reqPath);
      response.writeHead(404).end();
    }
  });

  return { server, state };
};
