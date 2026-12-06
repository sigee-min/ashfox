'use strict';

const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { spawn, execFileSync } = require('node:child_process');
const { buildSync } = require('esbuild');

const THUMB_DOMAINS = new Set(['model', 'structure', 'vfx', 'world']);
const MIME_BY_EXT = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.glb': 'model/gltf-binary',
  '.json': 'application/json; charset=utf-8',
  '.png': 'image/png',
  '.bin': 'application/octet-stream',
};

const findChromeExecutable = () => {
  const candidates = [
    process.env.ASHFOX_CHROME_PATH,
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  ].filter(Boolean);
  for (const candidate of candidates) {
    if (fs.existsSync(candidate)) return candidate;
  }
  for (const cmd of ['google-chrome', 'chromium', 'chromium-browser']) {
    try {
      const resolved = execFileSync('which', [cmd], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
      if (resolved && fs.existsSync(resolved)) return resolved;
    } catch {
      // Binary not installed in PATH.
    }
  }
  return null;
};

const bundleThumbRuntime = (root) =>
  buildSync({
    stdin: {
      contents: `
        import { createThumbnailController } from './scripts/landing/viewer/thumbs.js';
        window.__ASHFOX_THUMB_CTRL__ = createThumbnailController();
      `,
      resolveDir: root,
      loader: 'js',
    },
    bundle: true,
    minify: true,
    write: false,
    format: 'iife',
    platform: 'browser',
    target: 'es2022',
  }).outputFiles[0].text;

const buildRenderHtml = (items, shardIndex) => `<!doctype html>
<html><head><meta charset="utf-8"></head><body>
<script src="/thumbs-runtime.js"></script>
<script>
(async () => {
  const ctrl = window.__ASHFOX_THUMB_CTRL__;
  const items = ${JSON.stringify(items)};
  try {
    for (const item of items) {
      const dataUrl = await ctrl.render(item, { asDataUrl: true });
      if (!dataUrl || !dataUrl.startsWith('data:image/png;base64,')) {
        throw new Error('WebGL thumbnail render failed for ' + item.slug);
      }
      await fetch('/save/' + item.slug, { method: 'POST', body: dataUrl });
    }
    await fetch('/done/${shardIndex}', { method: 'POST' });
  } catch (err) {
    await fetch('/error', { method: 'POST', body: String(err && err.stack ? err.stack : err) });
  }
})();
</script>
</body></html>`;

const readBody = (req) =>
  new Promise((resolve, reject) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });

const launchThumbServer = ({ outDir, thumbDir, runtimeJs, shardHtmls, onShardDone, onError }) => {
  const server = http.createServer(async (req, res) => {
    try {
      const url = new URL(req.url || '/', 'http://127.0.0.1');
      const urlPath = url.pathname;
      if (urlPath === '/render') {
        const shard = Number(url.searchParams.get('shard') ?? '0');
        res.writeHead(200, { 'Content-Type': MIME_BY_EXT['.html'] });
        res.end(shardHtmls[shard] ?? shardHtmls[0]);
        return;
      }
      if (urlPath === '/thumbs-runtime.js') {
        res.writeHead(200, { 'Content-Type': MIME_BY_EXT['.js'] });
        res.end(runtimeJs);
        return;
      }
      if (urlPath.startsWith('/save/') && req.method === 'POST') {
        const slug = path.basename(urlPath.slice('/save/'.length));
        const dataUrl = await readBody(req);
        const base64 = dataUrl.replace(/^data:image\/png;base64,/u, '');
        fs.writeFileSync(path.join(thumbDir, `${slug}.png`), Buffer.from(base64, 'base64'));
        res.writeHead(200).end('ok');
        return;
      }
      if (urlPath.startsWith('/done/') && req.method === 'POST') {
        const shard = Number(urlPath.slice('/done/'.length));
        res.writeHead(200).end('ok');
        onShardDone(shard);
        return;
      }
      if (urlPath === '/error' && req.method === 'POST') {
        const msg = await readBody(req);
        res.writeHead(200).end('ok');
        onError(new Error(msg));
        return;
      }
      if (urlPath.startsWith('/media/catalog/')) {
        const rel = urlPath.slice('/media/catalog/'.length);
        const filePath = path.resolve(outDir, rel);
        if (!filePath.startsWith(outDir + path.sep) || !fs.existsSync(filePath)) {
          res.writeHead(404).end();
          return;
        }
        const ext = path.extname(filePath);
        res.writeHead(200, { 'Content-Type': MIME_BY_EXT[ext] || 'application/octet-stream' });
        res.end(fs.readFileSync(filePath));
        return;
      }
      res.writeHead(404).end();
    } catch (err) {
      res.writeHead(500).end(String(err));
    }
  });
  return server;
};

const resolveThumbSrc = (entry) => {
  if (typeof entry.outputHref === 'string' && entry.outputHref.length > 0) {
    return entry.outputHref.split('?')[0];
  }
  if (typeof entry.outputFile === 'string' && entry.outputFile.length > 0) {
    return `/media/catalog/${entry.outputFile}`;
  }
  throw new Error(`Missing outputHref/outputFile for thumbnail entry ${entry.id || entry.slug}`);
};

const buildThumbItems = (catalog) =>
  catalog
    .filter((entry) => THUMB_DOMAINS.has(entry.domain))
    .map((entry) => ({
      slug: entry.slug,
      domain: entry.domain,
      src: resolveThumbSrc(entry),
      ...(entry.peakTimeSec !== undefined ? { peakTimeSec: entry.peakTimeSec } : {}),
      ...(entry.meta?.vista ? { vista: entry.meta.vista } : {}),
      ...(entry.structures ? { structures: entry.structures } : {}),
    }));

/**
 * Optional build-time PNG thumbnail renderer when ASHFOX_BUILD_THUMBS=1 and headless Chrome
 * is available; never fails builds in containers without Chrome/WebGL (e.g. Cloudflare Pages).
 */
const renderBuildTimeThumbs = async ({ root, outDir, catalog }) => {
  if (process.env.ASHFOX_BUILD_THUMBS !== '1') return { rendered: 0, skipped: true };
  const chromePath = findChromeExecutable();
  if (!chromePath) {
    console.log('ashfox build thumbs: Chrome not found; relying on client-side WebGL thumbnails');
    return { rendered: 0, skipped: true };
  }
  const items = buildThumbItems(catalog);
  if (items.length === 0) return { rendered: 0, skipped: false };

  const thumbDir = path.join(outDir, 'thumbs');
  fs.mkdirSync(thumbDir, { recursive: true });
  const profileRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ashfox-build-thumbs-'));
  let server;
  const browsers = [];
  try {
    const runtimeJs = bundleThumbRuntime(root);
    const workerCount = Math.min(4, Math.max(1, items.length));
    const shards = Array.from({ length: workerCount }, () => []);
    items.forEach((item, index) => shards[index % workerCount].push(item));
    const shardHtmls = shards.map((shardItems, shardIndex) =>
      buildRenderHtml(shardItems, shardIndex),
    );
    const pendingShards = new Set(shards.map((_, i) => i));
    let resolveDone;
    let rejectDone;
    const finished = new Promise((resolve, reject) => {
      resolveDone = resolve;
      rejectDone = reject;
    });
    server = launchThumbServer({
      outDir,
      thumbDir,
      runtimeJs,
      shardHtmls,
      onShardDone: (shard) => {
        pendingShards.delete(shard);
        if (pendingShards.size === 0) resolveDone();
      },
      onError: rejectDone,
    });
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const port = server.address().port;
    const glArgs =
      process.platform === 'linux'
        ? ['--use-gl=angle', '--use-angle=swiftshader-webgl', '--ignore-gpu-blocklist']
        : [];
    for (let i = 0; i < workerCount; i += 1) {
      const workerProfile = path.join(profileRoot, `w-${i}`);
      fs.mkdirSync(workerProfile, { recursive: true });
      const child = spawn(
        chromePath,
        [
          '--headless=new',
          '--no-first-run',
          '--no-default-browser-check',
          '--disable-dev-shm-usage',
          ...glArgs,
          `--user-data-dir=${workerProfile}`,
          '--window-size=480,360',
          `http://127.0.0.1:${port}/render?shard=${i}`,
        ],
        { stdio: 'ignore' },
      );
      child.on('error', rejectDone);
      browsers.push(child);
    }
    const timeout = setTimeout(
      () => rejectDone(new Error('Build-time thumbnail render timed out')),
      120_000,
    );
    try {
      await finished;
    } finally {
      clearTimeout(timeout);
    }
    console.log(`ashfox build thumbs: rendered ${items.length} PNGs (${workerCount} workers) -> ${thumbDir}`);
    return { rendered: items.length, skipped: false };
  } catch (err) {
    console.warn(
      `ashfox build thumbs skipped (${err?.message || err}); using client-side WebGL thumbnails`,
    );
    return { rendered: 0, skipped: true };
  } finally {
    for (const browser of browsers) browser?.kill('SIGTERM');
    server?.closeAllConnections?.();
    await new Promise((resolve) => (server ? server.close(resolve) : resolve()));
    fs.rmSync(profileRoot, { recursive: true, force: true, maxRetries: 6, retryDelay: 150 });
  }
};

module.exports = { buildThumbItems, renderBuildTimeThumbs };
