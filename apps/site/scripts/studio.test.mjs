import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import vm from 'node:vm';

const siteRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const repoRoot = path.resolve(siteRoot, '../..');
const require = createRequire(import.meta.url);
const importRepo = (rel) => import(pathToFileURL(path.join(repoRoot, rel)).href);

const { createViewerMounts } = await importRepo('scripts/landing/viewer/mounts.js');
const { buildCliSnippet, buildUseSnippets, catalogFilePath } = await importRepo(
  'apps/site/src/studio/snippets.js',
);
const { variantPeaks } = await importRepo('apps/site/src/studio/stageAudio.js');
const { isCodePaneScrollKey } = await importRepo('apps/site/src/studio/state.js');
const { loadStdlibCatalog } = await importRepo('apps/site/src/studio/stdlibState.js');
const { ASSET_CATALOG } = require(path.join(repoRoot, 'scripts/landing/catalog.js'));
const { buildThumbItems } = require(path.join(repoRoot, 'scripts/landing/build/thumbs.js'));

// R7-19: a superseded mount never disposes the controller a newer mount reuses.
{
  const created = [];
  const createController = (host) => {
    let pending = null;
    const controller = {
      host,
      disposed: false,
      dispose() {
        controller.disposed = true;
      },
      load(src) {
        pending?.resolve(null); // a newer load aborts the previous one
        return new Promise((resolve) => {
          pending = { resolve: () => resolve(null) };
          controller.finish = () => resolve({ src });
        });
      },
    };
    created.push(controller);
    return controller;
  };
  const mounts = createViewerMounts(createController);
  const host = {};
  const first = mounts.mount(host, 'world.json');
  const second = mounts.mount(host, 'goblin.glb');
  created[0].finish();
  assert.equal(await first, null, 'superseded mount resolves null');
  assert.equal(await second, created[0], 'newer mount receives the shared controller');
  assert.equal(created.length, 1, 'same host reuses one controller');
  assert.equal(created[0].disposed, false, 'superseded mount must not dispose the controller');
  assert.equal(mounts.active, created[0]);

  const other = mounts.mount({}, 'fox.glb');
  assert.equal(created[0].disposed, true, 'a different host replaces the old controller');
  created[1].finish();
  assert.equal(await other, created[1]);
}

// R7-20: every CLI Build snippet line passes the CLI's real argument parser.
{
  execFileSync(process.execPath, [path.join(repoRoot, 'apps/cli/build.js')], { stdio: 'pipe' });
  const cli = path.join(repoRoot, 'apps/cli/dist/ashfox.cjs');
  const missing = path.join(repoRoot, '.ashfox-missing-studio-source/asset.ashfox');
  const domains = new Set();
  for (const entry of ASSET_CATALOG) {
    if (domains.has(entry.domain)) continue;
    domains.add(entry.domain);
    for (const line of buildCliSnippet(entry).split('\n')) {
      const argv = line.split(' ');
      assert.deepEqual(argv.slice(0, 3), ['npx', '--no-install', 'ashfox'], line);
      assert.ok(argv.includes(entry.sourcePath), `${line} builds the entry source`);
      const args = argv.slice(3).map((a) => (a === entry.sourcePath ? missing : a));
      const run = spawnSync(process.execPath, [cli, ...args], { cwd: repoRoot, encoding: 'utf8' });
      const envelope = JSON.parse(run.stdout);
      const codes = envelope.diagnostics.map((d) => d.code);
      assert.ok(!codes.includes('cli.arguments'), `${line} rejected by the CLI: ${run.stdout}`);
    }
  }
  assert.ok(domains.size >= 6, 'snippets checked for every product domain');
}

// R7-21: engine snippets load the downloaded file with the right loader.
{
  const unitySdk = readFileSync(
    path.join(repoRoot, 'packages/engine-core/src/sdk/unity/world.ts'),
    'utf8',
  );
  const godotSdk = readFileSync(
    path.join(repoRoot, 'packages/engine-core/src/sdk/godot/world.ts'),
    'utf8',
  );
  for (const name of ['LoadWorldFromStreamingAssets', 'ChunksInRadius']) {
    assert.ok(unitySdk.includes(name), `Unity SDK exposes ${name}`);
  }
  for (const name of ['func load_world(', 'func chunks_in_radius(']) {
    assert.ok(godotSdk.includes(name), `Godot SDK exposes ${name}`);
  }
  const copy = {};
  for (const entry of ASSET_CATALOG) {
    const snippets = Object.fromEntries(
      buildUseSnippets(entry, 'en', copy).map((s) => [s.id, s.code]),
    );
    const file = catalogFilePath(entry);
    const basename = file.slice(file.lastIndexOf('/') + 1);
    assert.equal(
      basename,
      entry.outputHref.split('?')[0].split('/').pop(),
      `${entry.id} file is the downloaded file`,
    );
    if (entry.domain === 'world') {
      assert.ok(file.endsWith('.world.json'), entry.id);
      assert.ok(snippets.unity.includes(`LoadWorldFromStreamingAssets("${file}")`), entry.id);
      assert.ok(!snippets.unity.includes('GltfImport'), `${entry.id} manifest is not glTF`);
      assert.ok(snippets.godot.includes(`load_world("res://assets/${file}")`), entry.id);
      assert.ok(!snippets.godot.includes('preload('), `${entry.id} manifest is not a scene`);
      continue;
    }
    assert.ok(snippets.godot.includes(`"res://assets/${basename}"`), `${entry.id} godot path`);
    if (basename.endsWith('.glb')) {
      assert.ok(snippets.unity.includes(`"${basename}"`), `${entry.id} unity glb`);
    } else {
      const stem = basename.replace(/\.[^.]+$/u, '');
      assert.ok(snippets.unity.includes(`Resources.Load<`), entry.id);
      assert.ok(snippets.unity.includes(`("${stem}")`), `${entry.id} unity resource name`);
    }
  }
}

// R7-22: the waveform follows the playing variant, and the build emits both peak arrays.
{
  const entry = { peaks: [0.1, 0.2], alternatePeaks: [0.9, 0.8] };
  assert.deepEqual(variantPeaks(entry, 'base'), [0.1, 0.2]);
  assert.deepEqual(variantPeaks(entry, 'alternate'), [0.9, 0.8]);
  assert.deepEqual(variantPeaks({ peaks: [0.1] }, 'alternate'), []);
  const built = JSON.parse(readFileSync(path.join(repoRoot, 'dist/landing/catalog.json'), 'utf8'));
  const alternates = built.filter((record) => record.alternateHref);
  assert.ok(alternates.length > 0, 'catalog has alternate sound variants');
  for (const record of alternates) {
    assert.equal(record.alternatePeaks?.length, record.peaks.length, record.id);
    assert.notDeepEqual(record.alternatePeaks, record.peaks, `${record.id} variant waveform`);
  }
}

// R7-23: a failed std catalog fetch is not cached; the next call refetches.
{
  const realFetch = globalThis.fetch;
  let calls = 0;
  globalThis.fetch = async () => {
    calls += 1;
    if (calls === 1) return { ok: false, status: 503 };
    return { ok: true, json: async () => [{ specifier: 'std/core/x' }] };
  };
  try {
    await assert.rejects(loadStdlibCatalog('/std.json'), /HTTP 503/u);
    assert.deepEqual(await loadStdlibCatalog('/std.json'), [{ specifier: 'std/core/x' }]);
    await loadStdlibCatalog('/std.json');
    assert.equal(calls, 2, 'success is cached, failure is not');
  } finally {
    globalThis.fetch = realFetch;
  }
}

// R7-24: scroll keys in code panes stay with the pane; the live region holds only a title.
{
  const inPre = { closest: (sel) => (sel === 'pre' ? {} : null) };
  const outside = { closest: () => null };
  for (const key of ['ArrowDown', 'ArrowUp', ' ', 'PageDown', 'Home']) {
    assert.equal(isCodePaneScrollKey({ key, target: inPre }), true, key);
    assert.equal(isCodePaneScrollKey({ key, target: outside }), false, key);
  }
  assert.equal(isCodePaneScrollKey({ key: 'w', target: inPre }), false);
  const html = readFileSync(path.join(siteRoot, 'dist/assets/index.html'), 'utf8');
  const aside = html.match(/<aside class="wb-inspector"[^>]*>/u)?.[0];
  assert.ok(aside && !aside.includes('aria-live'), 'inspector aside is not a live region');
  const live = [...html.matchAll(/<[^>]*aria-live="polite"[^>]*>([^<]*)</gu)];
  const announcer = live.find((m) => m[0].includes('data-inspector-announce'));
  assert.ok(announcer, 'inspector announcer exists');
  const inspectorJs = readFileSync(path.join(siteRoot, 'src/studio/inspector.js'), 'utf8');
  const writes = [...inspectorJs.matchAll(/announceEl\.textContent = ([^;]+);/gu)].map((m) => m[1]);
  assert.deepEqual(writes.sort(), ['entry.specifier', 'title'], 'announces titles only');
}

// R7-25: the language switcher keeps the studio query on /assets/ routes.
{
  const listeners = new Map();
  const on = (target, type, fn) => listeners.set(`${target}:${type}`, fn);
  const mkLink = (route) => ({
    href: route,
    getAttribute: () => route,
    addEventListener: (type, fn) => on(route, type, fn),
  });
  const links = [mkLink('/ko/assets/'), mkLink('/ko/docs/')];
  const menu = {
    contains: () => false,
    querySelector: () => ({ focus() {} }),
    querySelectorAll: (sel) => (sel === '[data-language-link]' ? links : []),
    addEventListener: (type, fn) => on('menu', type, fn),
  };
  const location = { search: '', hash: '' };
  const document = {
    body: { dataset: { siteCopy: '{}' }, classList: { contains: () => false } },
    querySelector: () => null,
    querySelectorAll: (sel) => (sel === '[data-language-menu]' ? [menu] : []),
    addEventListener: () => {},
  };
  const window = { location, addEventListener: (type, fn) => on('window', type, fn) };
  vm.runInNewContext(readFileSync(path.join(siteRoot, 'src/site.js'), 'utf8'), {
    document,
    window,
    navigator: {},
  });
  location.search = '?asset=thornhold_basin&domain=world';
  location.hash = '#use';
  listeners.get('menu:toggle')();
  assert.equal(links[0].href, '/ko/assets/?asset=thornhold_basin&domain=world#use');
  assert.equal(links[1].href, '/ko/docs/#use');
  location.search = '?source=stdlib&std=std%2Fcore%2Fmath';
  location.hash = '';
  listeners.get('/ko/assets/:click')();
  assert.equal(links[0].href, '/ko/assets/?source=stdlib&std=std%2Fcore%2Fmath');
  assert.ok(listeners.has('window:popstate'), 'history navigation refreshes the links');
}

// R7-26: buildThumbItems resolves outputHref from built catalog records without undefined paths.
{
  const built = JSON.parse(readFileSync(path.join(repoRoot, 'dist/landing/catalog.json'), 'utf8'));
  const items = buildThumbItems(built);
  assert.ok(items.length >= 117, `expected at least 117 3D thumb items, got ${items.length}`);
  for (const item of items) {
    assert.ok(item.src.startsWith('/media/catalog/'), `${item.slug} src prefix: ${item.src}`);
    assert.ok(!item.src.includes('undefined'), `${item.slug} src must not include undefined`);
    const rel = item.src.slice('/media/catalog/'.length);
    assert.ok(
      existsSync(path.join(repoRoot, 'dist/landing', rel)),
      `${item.slug} thumb source missing in dist/landing: ${rel}`,
    );
  }
}

console.log('studio tests passed');
