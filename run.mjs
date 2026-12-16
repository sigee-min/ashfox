import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { execSync, spawn } from 'node:child_process';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const repoRoot = process.cwd();
const tag = process.argv[2];
if (!tag) throw new Error('usage: run.mjs <parent|pr>');
const outDir = `/tmp/ashfox-2591-capture/${tag}`;
fs.mkdirSync(outDir, { recursive: true });

execSync(
  `node_modules/.bin/esbuild --bundle --format=iife --loader=ts --loader:.glsl=text --outfile=/tmp/ashfox-2591-capture/${tag}.js < /tmp/ashfox-2591-capture/viewer.ts`,
  { cwd: repoRoot, stdio: 'inherit' },
);

const chrome = require(path.join(repoRoot, 'scripts/shared/chrome.js'));
const chromePath = chrome.findChromeExecutable();
if (!chromePath) throw new Error('Chrome not found');

let finishResolve, finishReject;
const finished = new Promise((res, rej) => { finishResolve = res; finishReject = rej; });

const mime = { '.json': 'application/json', '.glb': 'model/gltf-binary', '.bin': 'application/octet-stream', '.png': 'image/png', '.js': 'application/javascript' };

const server = http.createServer((req, res) => {
  const url = new URL(req.url, 'http://127.0.0.1');
  if (url.pathname === '/') {
    res.writeHead(200, { 'content-type': 'text/html' });
    return res.end(`<!doctype html><html><body><script src="/bundle.js"></script></body></html>`);
  }
  if (url.pathname === '/bundle.js') {
    res.writeHead(200, { 'content-type': 'application/javascript' });
    return fs.createReadStream(`/tmp/ashfox-2591-capture/${tag}.js`).pipe(res);
  }
  if (url.pathname === '/save' && req.method === 'POST') {
    const name = path.basename(url.searchParams.get('name') || 'out.png');
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      fs.writeFileSync(path.join(outDir, name), Buffer.from(Buffer.concat(chunks).toString('utf8'), 'base64'));
      res.writeHead(200); res.end('ok');
    });
    return;
  }
  if (url.pathname === '/done' && req.method === 'POST') {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const json = Buffer.concat(chunks).toString('utf8');
      fs.writeFileSync(path.join(outDir, 'metrics.json'), json);
      res.writeHead(200); res.end('ok');
      finishResolve(json);
    });
    return;
  }
  if (url.pathname === '/error' && req.method === 'POST') {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      res.writeHead(200); res.end('ok');
      finishReject(new Error(Buffer.concat(chunks).toString('utf8')));
    });
    return;
  }
  if (url.pathname.startsWith('/worlds/')) {
    const rel = url.pathname.slice('/worlds/'.length);
    const full = path.join('/tmp/ashfox-2591-capture/worlds', rel);
    if (fs.existsSync(full) && fs.statSync(full).isFile()) {
      res.writeHead(200, { 'content-type': mime[path.extname(full)] || 'application/octet-stream' });
      return fs.createReadStream(full).pipe(res);
    }
  }
  res.writeHead(404); res.end('not found');
});

await new Promise((r) => server.listen(0, '127.0.0.1', r));
const port = server.address().port;
const browser = spawn(
  chromePath,
  chrome.chromeLaunchArgs({
    profile: `/tmp/ashfox-2591-capture/profile-${tag}`,
    width: 720,
    height: 432,
    url: `http://127.0.0.1:${port}/`,
  }),
  { stdio: ['ignore', 'ignore', 'pipe'] },
);
let stderr = '';
browser.stderr.setEncoding('utf8').on('data', (d) => { stderr = (stderr + d).slice(-2048); });
const timer = setTimeout(() => finishReject(new Error('timeout\n' + stderr)), 90000);
try {
  const json = await finished;
  console.log(json);
} finally {
  clearTimeout(timer);
  browser.kill('SIGTERM');
  server.close();
}
