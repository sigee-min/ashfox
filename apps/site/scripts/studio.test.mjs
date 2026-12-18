import { unzipSync } from 'fflate';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import vm from 'node:vm';
import './studioSelection.test.mjs';
import './studioNine.test.mjs';
import './studioThree.test.mjs';

await import('./inspector.test.mjs');

const siteRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const repoRoot = path.resolve(siteRoot, '../..');
const require = createRequire(import.meta.url);
const importRepo = (rel) => import(pathToFileURL(path.join(repoRoot, rel)).href);

const { createViewerMounts } = await importRepo('scripts/landing/viewer/mounts.js');
const { buildUseSnippets } = await importRepo('apps/site/src/studio/snippets.js');
const { buildCliSnippet, catalogFilePath } = await importRepo(
  'apps/site/src/studio/artifactPaths.js',
);
const { variantPeaks } = await importRepo('apps/site/src/studio/waveform.js');
const { computeStage2dLayout } = await importRepo('apps/site/src/studio/spriteLayout.js');
const { initStage2d } = await importRepo('apps/site/src/studio/stage2d.js');
const { isCodePaneScrollKey } = await importRepo('apps/site/src/studio/scrollKeys.js');
const { is3dDomain } = await importRepo('apps/site/src/studio/state.js');
const { PAGE_SIZE, pageCount, pageWindow } = await importRepo('apps/site/src/studio/pagination.js');
const { highlightAshfox } = await importRepo('apps/site/src/studio/highlight.js');
const {
  ASHFOX_LANGUAGE_KEYWORDS,
  ASHFOX_UNIT_SUFFIXES,
  computeWaveformBars,
  normalizeWaveformPeaks,
  renderWaveformSvg,
} = require('@ashfox/internal-contracts');
const { applyRenderedThumbnails } = require(
  path.join(repoRoot, 'scripts/landing/build/catalog.js'),
);
const { buildThumbItems } = require(path.join(repoRoot, 'scripts/landing/build/thumbs.js'));

const snippetsFor = (entry) =>
  Object.fromEntries(
    buildUseSnippets(entry, 'en', {}, 'https://example.test/agent.md').map((s) => [s.id, s.code]),
  );
const builtCatalog = JSON.parse(
  readFileSync(path.join(repoRoot, 'dist/landing/catalog.json'), 'utf8'),
);

// 1. Viewer mount reuse and replacement across hosts.
{
  const created = [];
  const mounts = createViewerMounts((host) => {
    let pending = null;
    const ctrl = {
      host,
      disposed: false,
      dispose() {
        ctrl.disposed = true;
      },
      load(src) {
        pending?.();
        return new Promise((resolve) => {
          pending = () => resolve(null);
          ctrl.finish = () => resolve({ src });
        });
      },
    };
    created.push(ctrl);
    return ctrl;
  });
  const host = {};
  const first = mounts.mount(host, 'world.json');
  const second = mounts.mount(host, 'subject.glb');
  created[0].finish();
  assert.equal(await first, null);
  assert.equal(await second, created[0]);
  assert.equal(created.length, 1);
  const other = mounts.mount({}, 'fox.glb');
  assert.equal(created[0].disposed, true);
  created[1].finish();
  assert.equal(await other, created[1]);
}

// 2. CLI snippets validate across all 7 domains; SDK snippets & world zip downloads match catalog.
{
  const cli = path.join(repoRoot, 'apps/cli/dist/ashfox.cjs');
  if (process.env.ASHFOX_CLI_PREBUILT !== '1' || !existsSync(cli)) {
    execFileSync(process.execPath, [path.join(repoRoot, 'apps/cli/build.js')], {
      stdio: 'pipe',
    });
  }
  const missing = path.join(repoRoot, '.ashfox-missing-studio-source/asset.ashfox');
  const domains = new Set();
  for (const entry of builtCatalog) {
    if (domains.has(entry.domain)) continue;
    domains.add(entry.domain);
    for (const line of buildCliSnippet(entry).split('\n')) {
      const argv = line.split(' ');
      assert.deepEqual(argv.slice(0, 3), ['npx', '--no-install', 'ashfox']);
      const args = argv.slice(3).map((a) => (a === entry.sourcePath ? missing : a));
      const codes = JSON.parse(
        spawnSync(process.execPath, [cli, ...args], {
          cwd: repoRoot,
          encoding: 'utf8',
        }).stdout,
      ).diagnostics.map((d) => d.code);
      assert.ok(!codes.includes('cli.arguments'), line);
    }
  }
  assert.equal(domains.size, 7);

  for (const [sdk, file, name] of [
    ['unity', 'AssetInstances.cs', 'LoadWorldFromStreamingAssets'],
    ['unity', 'WorldQueries.cs', 'ChunksInRadius'],
    ['godot', 'manifest_and_stream.gd', 'func load_world('],
    ['godot', 'world_chunks.gd', 'func chunks_in_radius('],
  ]) {
    assert.ok(
      readFileSync(path.join(repoRoot, 'packages/library/sdk', sdk, 'core', file), 'utf8').includes(
        name,
      ),
    );
  }
  for (const entry of builtCatalog) {
    const snippets = snippetsFor(entry);
    const file = catalogFilePath(entry);
    const base = file.slice(file.lastIndexOf('/') + 1);
    if (entry.domain === 'world') {
      const archive = entry.downloadHref.split('?')[0].slice('/media/catalog/'.length);
      const files = unzipSync(readFileSync(path.join(repoRoot, 'dist/landing', archive)));
      assert.deepEqual(
        Buffer.from(files[file]),
        readFileSync(path.join(repoRoot, 'dist/landing', file)),
      );
      assert.ok(
        snippets.three.includes(`runtime.loadWorld('/${file}')`) &&
          !/GLTFLoader/.test(snippets.three),
      );
      assert.ok(snippets.unity.includes(`LoadWorldFromStreamingAssets("${file}")`));
      assert.ok(snippets.godot.includes(`load_world("res://assets/${file}")`));
    } else {
      assert.equal(entry.downloadHref, entry.outputHref);
      assert.ok(snippets.godot.includes(`"res://assets/${base}"`));
    }
  }

  // Godot/Three clip playback follows meta.clips, never retired entry.motions.
  const model = { domain: 'model', outputHref: '/media/catalog/model.glb' };
  assert.doesNotMatch(snippetsFor({ ...model, motions: ['walk'] }).godot, /AnimationPlayer/);
  const animated = snippetsFor({ ...model, meta: { clips: ['idle'] } });
  assert.match(animated.three, /mixer\.clipAction\(clip\)\.play\(\)/);
  assert.match(animated.godot, /player\.play\("idle"\)/);
  assert.doesNotMatch(
    readFileSync(path.join(siteRoot, 'src/studio/snippets.js'), 'utf8'),
    /entry\.motions/,
  );
}

// 3. Waveform SSOT, scroll keys, ARIA announcer, language menu, thumbnails, pagination & syntax highlight.
{
  const alts = builtCatalog.filter((r) => r.alternateHref);
  assert.ok(alts.length > 0 && alts.every((r) => r.alternatePeaks?.length === r.peaks.length));
  assert.deepEqual(variantPeaks({ peaks: [0.1], alternatePeaks: [0.9] }, 'alternate'), [0.9]);
  assert.deepEqual(normalizeWaveformPeaks([0.25, -0.5, 0.5]), [0.5, 1, 1]);
  assert.equal(
    computeWaveformBars([0.5, 1], {
      width: 100,
      height: 40,
      paddingY: 4,
      minBarHeight: 2,
    })[1].height,
    32,
  );
  assert.equal(
    (renderWaveformSvg([0.5, 1], { color: '#e69a43' }).match(/<rect /g) || []).length,
    2,
  );

  assert.equal(
    isCodePaneScrollKey({
      key: 'ArrowDown',
      target: { closest: (s) => (s === 'pre' ? {} : null) },
    }),
    true,
  );
  assert.equal(isCodePaneScrollKey({ key: 'w', target: { closest: () => ({}) } }), false);
  const html = readFileSync(path.join(siteRoot, 'dist/assets/index.html'), 'utf8');
  assert.ok(!html.match(/<aside class="studio-panel"[^>]*>/)?.[0].includes('aria-live'));
  assert.ok(html.includes('data-inspector-announce'));

  const listeners = new Map();
  const mkLink = (route) => ({
    href: route,
    getAttribute: () => route,
    addEventListener: (t, fn) => listeners.set(`${route}:${t}`, fn),
  });
  const links = [mkLink('/ko/assets/'), mkLink('/ko/docs/')];
  const location = { search: '?asset=floating_orchard', hash: '#use' };
  vm.runInNewContext(readFileSync(path.join(siteRoot, 'src/site.js'), 'utf8'), {
    document: {
      body: {
        dataset: { siteCopy: '{}' },
        classList: { contains: () => false },
      },
      querySelector: () => null,
      querySelectorAll: (s) =>
        s === '[data-language-menu]'
          ? [
              {
                contains: () => false,
                querySelector: () => ({ focus() {} }),
                querySelectorAll: () => links,
                addEventListener: (t, fn) => listeners.set(`menu:${t}`, fn),
              },
            ]
          : [],
      addEventListener: () => {},
    },
    window: {
      location,
      addEventListener: (t, fn) => listeners.set(`win:${t}`, fn),
    },
    navigator: {},
  });
  listeners.get('menu:toggle')();
  assert.equal(links[0].href, '/ko/assets/?asset=floating_orchard#use');
  assert.equal(links[1].href, '/ko/docs/#use');
  assert.ok(listeners.has('win:popstate'));

  const thumbItems = buildThumbItems(builtCatalog);
  assert.equal(thumbItems.length, builtCatalog.filter((e) => is3dDomain(e.domain)).length);
  for (const item of thumbItems) {
    assert.ok(
      existsSync(path.join(repoRoot, 'dist/landing', item.src.slice('/media/catalog/'.length))),
    );
  }
  assert.throws(
    () =>
      applyRenderedThumbnails(
        [builtCatalog.find((e) => is3dDomain(e.domain))],
        path.join(repoRoot, '.missing-thumbs'),
      ),
    /Missing rendered WebGL PNG thumbnail/,
  );

  assert.equal(pageCount(0), 1);
  assert.equal(pageCount(PAGE_SIZE + 1), 2);
  assert.deepEqual(pageWindow(5, 9), [1, 0, 4, 5, 6, 0, 9]);
  for (const kw of ['world', 'terrain', 'settlement', 'hooks', 'cue', 'socket', 'skeleton']) {
    assert.ok(
      ASHFOX_LANGUAGE_KEYWORDS.includes(kw) &&
        highlightAshfox(kw).includes(`<span class="tok-kw">${kw}</span>`),
    );
  }
  for (const suffix of ASHFOX_UNIT_SUFFIXES) {
    assert.ok(highlightAshfox(`12${suffix}`).includes(`<span class="tok-num">12${suffix}</span>`));
  }
}

// 4. Tile 3x3 repeat layout & DOM zoom sync.
{
  assert.equal(
    computeStage2dLayout({
      baseWidth: 32,
      baseHeight: 32,
      zoom: 8,
      showTile3x3: true,
    }).tileScale,
    3,
  );
  assert.equal(
    computeStage2dLayout({
      baseWidth: 64,
      baseHeight: 32,
      zoom: 8,
      showTile3x3: true,
    }).tileScale,
    1,
  );
  assert.equal(
    computeStage2dLayout({
      baseWidth: 16,
      baseHeight: 48,
      zoom: 8,
      showTile3x3: true,
    }).tileScale,
    2,
  );
  const mkEl = (dataset = {}) => {
    const props = new Map(),
      attrs = new Map(),
      handlers = new Map();
    return {
      hidden: false,
      dataset,
      style: {
        setProperty: (k, v) => props.set(k, v),
        getPropertyValue: (k) => props.get(k) || '',
      },
      classList: { toggle() {} },
      setAttribute: (k, v) => attrs.set(k, v),
      getAttribute: (k) => attrs.get(k),
      addEventListener: (t, fn) => handlers.set(t, fn),
      click: () => handlers.get('click')?.(),
    };
  };
  const canvasWrap = mkEl(),
    spriteImg = mkEl(),
    tileGrid = mkEl(),
    tileToggle = mkEl();
  const zooms = [1, 4, 8].map((z) => mkEl({ '2dZoom': String(z) }));
  const map = new Map([
    ['[data-stage-2d]', mkEl()],
    ['[data-2d-canvas-wrap]', canvasWrap],
    ['[data-inspector-sprite]', spriteImg],
    ['[data-inspector-tile]', tileGrid],
    ['[data-2d-tile-toggle]', tileToggle],
  ]);
  initStage2d({
    querySelector: (s) => map.get(s) || null,
    querySelectorAll: (s) => (s === '[data-2d-zoom]' ? zooms : []),
  }).show(
    {
      id: 'rect_tile',
      domain: 'tile',
      outputHref: '/r.png',
      meta: { width: 32, height: 16 },
    },
    'en',
  );
  assert.equal(tileGrid.style.width, '288px');
  assert.equal(zooms[2].disabled, true);
  tileToggle.click();
  assert.ok(tileGrid.hidden && !spriteImg.hidden && !zooms[2].disabled);
  zooms[2].click();
  assert.equal(canvasWrap.style.getPropertyValue('--pixel-size'), '8px');
}

console.log('studio tests passed');
