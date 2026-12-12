// Usage: node scripts/tests/shadow-bench/run.cjs <compiled-world-artifact-root> [aggregate|isolated]
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const { spawn } = require('node:child_process');
const esbuild = require('esbuild');
const { ASSET_CATALOG } = require('../../landing/catalog');
const worlds = ASSET_CATALOG.filter(({ sourcePath }) => sourcePath.includes('/worlds/')).map(
  ({ id }) => id,
);

const assets = path.resolve(process.argv[2] ?? '');
const mode = process.argv[3] ?? 'isolated';
if (!process.argv[2] || !['aggregate', 'isolated'].includes(mode))
  throw Error('Supply compiled-world artifact root and optional aggregate|isolated mode');
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ashfox-shadow-bench-'));

function wrapPointFace(contents) {
  for (const [method, args, face, phase] of [
    ['prepareCube', 'renderer, light', 'null', 'prepare'],
    ['renderStaticFace', 'renderer, light, face, casters, view', 'face', 'static'],
    ['copyStaticFace', 'renderer, light, face', 'face', 'copy'],
    [
      'renderDynamicFace',
      'renderer, light, face, casters, view, clearFirst = false',
      'face',
      'dynamic',
    ],
  ]) {
    const anchor = method + '(' + args + ') {';
    if (!contents.includes(anchor)) throw Error('Bench instrumentation anchor missing: ' + anchor);
    contents = contents.replace(
      anchor,
      anchor +
        ' return globalThis.benchPointFace ? globalThis.benchPointFace(light, ' +
        face +
        ', "' +
        phase +
        '", submit) : submit(); function submit() {',
    );
    const start = contents.indexOf(anchor);
    const end = contents.indexOf('\n    },', start);
    if (end < 0) throw Error('Bench instrumentation end missing');
    contents = contents.slice(0, end) + '\n    }' + contents.slice(end);
  }
  return contents;
}

function insertAfter(contents, anchor, statement) {
  if (!contents.includes(anchor)) throw Error('Bench instrumentation anchor missing: ' + anchor);
  return contents.replace(anchor, anchor + '\n' + statement);
}

function instrumentStreams(contents) {
  contents = insertAfter(
    contents,
    'loaded.set(task.key, { handle, template: task.template, url: task.glbUrl });',
    'globalThis.benchStreamEvent?.("in", task.key);',
  );
  return insertAfter(contents, 'loaded.delete(key);', 'globalThis.benchStreamEvent?.("out", key);');
}

function instrumentDirtyFaces(contents) {
  const anchor = 'for (const job of schedule.plan(frame, remainingBudget)) {';
  if (!contents.includes(anchor)) throw Error('Bench instrumentation anchor missing: ' + anchor);
  contents = contents.replace(
    anchor,
    'globalThis.benchDirtyMasks?.([...active.values()].map((light) => ({ light, mask: schedule.dirtyMask(light.id), staticMask: schedule.staticDirtyMask(light.id) })));\n' +
      anchor,
  );
  const jobAnchor = 'const light = active.get(job.light)!;';
  if (!contents.includes(jobAnchor)) throw Error('Bench job anchor missing: ' + jobAnchor);
  return contents.replace(
    jobAnchor,
    jobAnchor + '\n      globalThis.benchSubmittedFace?.(light, job.face, job.staticDirty);',
  );
}

async function main() {
  try {
    const bundle = path.join(tmp, 'bench.js');
    await esbuild.build({
      entryPoints: [path.join(__dirname, 'browser.mjs')],
      bundle: true,
      platform: 'browser',
      format: 'iife',
      target: 'chrome130',
      define: { SHOWCASE_WORLDS: JSON.stringify(worlds) },
      loader: { '.glsl': 'text' },
      outfile: bundle,
      plugins: [
        {
          name: 'bench-only-shadow-attribution',
          setup(build) {
            for (const [filter, instrument] of [
              [/pointShadowFace\.ts$/, wrapPointFace],
              [/worldStream\.ts$/, instrumentStreams],
              [/worldPointShadows\.ts$/, instrumentDirtyFaces],
            ]) {
              build.onLoad({ filter }, ({ path: source }) => ({
                contents: instrument(fs.readFileSync(source, 'utf8')),
                loader: 'ts',
                resolveDir: path.dirname(source),
              }));
            }
          },
        },
      ],
    });
    const server = http.createServer((req, res) => {
      const pathname = new URL(req.url, 'http://localhost').pathname;
      if (pathname === '/') {
        res.setHeader('Content-Type', 'text/html');
        res.end('<!doctype html><html><body><script src="/bench.js"></script></body></html>');
        return;
      }
      const file =
        pathname === '/bench.js'
          ? bundle
          : path.resolve(assets, '.' + decodeURIComponent(pathname));
      if (
        (file !== bundle && !file.startsWith(assets + path.sep)) ||
        !fs.existsSync(file) ||
        !fs.statSync(file).isFile()
      ) {
        res.statusCode = 404;
        res.end();
        return;
      }
      const types = {
        '.js': 'text/javascript',
        '.json': 'application/json',
        '.png': 'image/png',
        '.glb': 'model/gltf-binary',
      };
      res.setHeader('Content-Type', types[path.extname(file)] ?? 'application/octet-stream');
      fs.createReadStream(file).pipe(res);
    });
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    try {
      const child = spawn(
        process.execPath,
        [
          path.join(__dirname, 'chrome.cjs'),
          '--use-angle=metal',
          '--disable-background-timer-throttling',
          '--disable-renderer-backgrounding',
          '--disable-backgrounding-occluded-windows',
        ],
        {
          stdio: 'inherit',
          env: {
            ...process.env,
            BENCH_TMP: tmp,
            BENCH_URL: 'http://127.0.0.1:' + server.address().port + '/?mode=' + mode,
          },
        },
      );
      process.exitCode = await new Promise((resolve, reject) => {
        child.on('error', reject);
        child.on('exit', (code) => resolve(code ?? 1));
      });
    } finally {
      server.close();
    }
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}
main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
