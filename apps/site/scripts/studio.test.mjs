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
  const second = mounts.mount(host, 'subject.glb');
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

{
  const cli = path.join(repoRoot, 'apps/cli/dist/ashfox.cjs');
  if (process.env.ASHFOX_CLI_PREBUILT !== '1' || !existsSync(cli)) {
    execFileSync(process.execPath, [path.join(repoRoot, 'apps/cli/build.js')], { stdio: 'pipe' });
  }
  const missing = path.join(repoRoot, '.ashfox-missing-studio-source/asset.ashfox');
  const domains = new Set();
  for (const entry of builtCatalog) {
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
  assert.ok(domains.size === 7, 'snippets checked for every product domain');
}

{
  for (const [sdk, file, name] of [
    ['unity', 'AssetInstances.cs', 'LoadWorldFromStreamingAssets'],
    ['unity', 'WorldQueries.cs', 'ChunksInRadius'],
    ['godot', 'manifest_and_stream.gd', 'func load_world('],
    ['godot', 'world_chunks.gd', 'func chunks_in_radius('],
  ]) {
    const source = readFileSync(
      path.join(repoRoot, 'packages/library/sdk', sdk, 'core', file),
      'utf8',
    );
    assert.ok(source.includes(name), `${sdk} SDK exposes ${name}`);
  }
  for (const entry of builtCatalog) {
    const snippets = snippetsFor(entry);
    const file = catalogFilePath(entry);
    const basename = file.slice(file.lastIndexOf('/') + 1);
    if (entry.domain === 'world') {
      assert.match(entry.downloadHref, /^\/media\/catalog\/.+\.zip\?v=[a-f0-9]{12}$/u);
      const archive = entry.downloadHref.split('?')[0].slice('/media/catalog/'.length);
      const files = unzipSync(readFileSync(path.join(repoRoot, 'dist/landing', archive)));
      assert.ok(file.endsWith('.world.json'), entry.id);
      assert.deepEqual(
        Buffer.from(files[file]),
        readFileSync(path.join(repoRoot, 'dist/landing', file)),
      );
      assert.ok(snippets.three.includes(`runtime.loadWorld('/${file}')`), entry.id);
      assert.doesNotMatch(snippets.three, /GLTFLoader/u);
      assert.ok(snippets.unity.includes(`LoadWorldFromStreamingAssets("${file}")`), entry.id);
      assert.ok(!snippets.unity.includes('GltfImport'), `${entry.id} manifest is not glTF`);
      assert.ok(snippets.godot.includes(`load_world("res://assets/${file}")`), entry.id);
      assert.ok(!snippets.godot.includes('preload('), `${entry.id} manifest is not a scene`);
      continue;
    }
    assert.equal(entry.downloadHref, entry.outputHref, entry.id);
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

// Godot GLB playback belongs to the imported scene and requires both a player and its clip.
{
  const model = { domain: 'model', outputHref: '/media/catalog/model.glb' };
  const { godot, three } = snippetsFor(model);
  assert.ok(godot.endsWith('\tvar instance := scene.instantiate()\n\tadd_child(instance)'));
  assert.doesNotMatch(godot + three, /AnimationPlayer|AnimationMixer|\.play\(/u);
  for (const motions of [undefined, [], ['walk']]) {
    for (const meta of [undefined, { clips: [] }]) {
      const code = snippetsFor({ ...model, motions, meta });
      assert.equal(code.godot, godot);
      assert.equal(code.three, three);
    }
    const code = snippetsFor({ ...model, motions, meta: { clips: ['idle'] } });
    assert.match(code.three, /c\.name === "idle"/u);
    assert.match(code.three, /mixer\.clipAction\(clip\)\.play\(\)/u);
    assert.equal(
      code.godot,
      [
        godot,
        '\tvar player := instance.find_child("AnimationPlayer", true, false) as AnimationPlayer',
        '\tif player != null and player.has_animation("idle"):',
        '\t\tplayer.play("idle")',
      ].join('\n'),
    );
  }
  assert.doesNotMatch(
    readFileSync(path.join(siteRoot, 'src/studio/snippets.js'), 'utf8'),
    /entry\.motions/u,
  );
}

{
  const entry = { peaks: [0.1, 0.2], alternatePeaks: [0.9, 0.8] };
  assert.deepEqual(variantPeaks(entry, 'base'), [0.1, 0.2]);
  assert.deepEqual(variantPeaks(entry, 'alternate'), [0.9, 0.8]);
  assert.deepEqual(variantPeaks({ peaks: [0.1] }, 'alternate'), []);
  const alternates = builtCatalog.filter((record) => record.alternateHref);
  assert.ok(alternates.length > 0, 'catalog has alternate sound variants');
  for (const record of alternates) {
    assert.equal(record.alternatePeaks?.length, record.peaks.length, record.id);
    assert.notDeepEqual(record.alternatePeaks, record.peaks, `${record.id} variant waveform`);
  }
}

{
  const inPre = { closest: (sel) => (sel === 'pre' ? {} : null) };
  const outside = { closest: () => null };
  for (const key of ['ArrowDown', 'ArrowUp', ' ', 'PageDown', 'Home']) {
    assert.equal(isCodePaneScrollKey({ key, target: inPre }), true, key);
    assert.equal(isCodePaneScrollKey({ key, target: outside }), false, key);
  }
  assert.equal(isCodePaneScrollKey({ key: 'w', target: inPre }), false);
  const html = readFileSync(path.join(siteRoot, 'dist/assets/index.html'), 'utf8');
  const aside = html.match(/<aside class="studio-panel"[^>]*>/u)?.[0];
  assert.ok(aside && !aside.includes('aria-live'), 'inspector aside is not a live region');
  const live = [...html.matchAll(/<[^>]*aria-live="polite"[^>]*>([^<]*)</gu)];
  const announcer = live.find((m) => m[0].includes('data-inspector-announce'));
  assert.ok(announcer, 'inspector announcer exists');
  const inspectorJs = readFileSync(path.join(siteRoot, 'src/studio/inspector.js'), 'utf8');
  const writes = [...inspectorJs.matchAll(/announceEl\.textContent = ([^;]+);/gu)].map((m) => m[1]);
  assert.deepEqual(writes, ['title'], 'announces titles only');
}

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
  location.search = '?asset=floating_orchard&domain=world';
  location.hash = '#use';
  listeners.get('menu:toggle')();
  assert.equal(links[0].href, '/ko/assets/?asset=floating_orchard&domain=world#use');
  assert.equal(links[1].href, '/ko/docs/#use');
  location.search = '?domain=sound&q=glass%20chime';
  location.hash = '';
  listeners.get('/ko/assets/:click')();
  assert.equal(links[0].href, '/ko/assets/?domain=sound&q=glass%20chime');
  assert.ok(listeners.has('window:popstate'), 'history navigation refreshes the links');
}

{
  const items = buildThumbItems(builtCatalog);
  assert.deepEqual(
    items.map((item) => item.id),
    builtCatalog.filter((entry) => is3dDomain(entry.domain)).map((entry) => entry.id),
  );
  for (const item of items) {
    assert.ok(item.src.startsWith('/media/catalog/'), `${item.id} src prefix: ${item.src}`);
    assert.ok(!item.src.includes('undefined'), `${item.id} src must not include undefined`);
    const rel = item.src.slice('/media/catalog/'.length);
    assert.ok(
      existsSync(path.join(repoRoot, 'dist/landing', rel)),
      `${item.id} thumb source missing in dist/landing: ${rel}`,
    );
  }
}

{
  assert.equal(pageCount(0), 1);
  assert.equal(pageCount(PAGE_SIZE), 1);
  assert.equal(pageCount(PAGE_SIZE + 1), 2);
  assert.deepEqual(pageWindow(1, 1), [1]);
  assert.deepEqual(pageWindow(1, 3), [1, 2, 3]);
  assert.deepEqual(pageWindow(1, 9), [1, 2, 0, 9]);
  assert.deepEqual(pageWindow(5, 9), [1, 0, 4, 5, 6, 0, 9]);
  assert.deepEqual(pageWindow(9, 9), [1, 0, 8, 9]);
}

// SSOT keyword & unit suffix highlight parity with @ashfox/internal-contracts.
{
  const missingBefore = [
    'world',
    'terrain',
    'settlement',
    'biome',
    'hydrology',
    'look',
    'scatter',
    'road',
    'route',
    'bridge',
    'cave',
    'landmark',
    'hooks',
    'cue',
    'volume',
    'socket',
    'skeleton',
    'ik',
  ];
  for (const kw of missingBefore) {
    assert.ok(ASHFOX_LANGUAGE_KEYWORDS.includes(kw), `SSOT includes ${kw}`);
    const html = highlightAshfox(kw);
    assert.ok(
      html.includes(`<span class="tok-kw">${kw}</span>`),
      `highlightAshfox highlights ${kw}`,
    );
  }
  for (const suffix of ASHFOX_UNIT_SUFFIXES) {
    const token = `12${suffix}`;
    const html = highlightAshfox(token);
    assert.ok(
      html.includes(`<span class="tok-num">${token}</span>`),
      `highlightAshfox highlights ${token}`,
    );
  }
}

// Zero-legacy catalog contract (#42, #43, #51, #52): no motions, previewHref, vista, or SVG 3D thumbs; missing PNG fails closed.
{
  for (const record of builtCatalog) {
    assert.equal('motions' in record, false, `${record.id} must not emit duplicate motions`);
    assert.equal(
      'previewHref' in record,
      false,
      `${record.id} must not emit duplicate previewHref`,
    );
    assert.equal(record.meta?.vista, undefined, `${record.id} must not emit legacy meta.vista`);
    if (is3dDomain(record.domain) && record.thumbHref) {
      assert.doesNotMatch(
        record.thumbHref,
        /\.svg(?:\?|$)/iu,
        `${record.id} must not use SVG fallback`,
      );
    }
  }
  const emptyThumbDir = path.join(repoRoot, '.ashfox-missing-thumbs-test');
  for (const probe of builtCatalog.filter((entry) => is3dDomain(entry.domain))) {
    assert.throws(
      () => applyRenderedThumbnails([probe], emptyThumbDir),
      /Missing rendered WebGL PNG thumbnail/,
      `${probe.domain} missing PNG thumbnail must fail closed`,
    );
  }
}

// Canonical waveform SSOT (#87) across K >= 2 inputs (active peaks + silent/negative peaks)
{
  assert.deepEqual(normalizeWaveformPeaks([0.25, -0.5, 0.5]), [0.5, 1, 1]);
  assert.deepEqual(normalizeWaveformPeaks([0, 0], 0.01), [0, 0]);
  const bars = computeWaveformBars([0.5, 1], {
    width: 100,
    height: 40,
    paddingY: 4,
    minBarHeight: 2,
  });
  assert.equal(bars.length, 2);
  assert.equal(bars[0].height, 16);
  assert.equal(bars[1].height, 32);
  const svg = renderWaveformSvg([0.5, 1], { color: '#e69a43' });
  assert.match(svg, /^<svg [^>]*viewBox="0 0 10 160">/);
  assert.equal((svg.match(/<rect /g) || []).length, 2);
}

// Tile 3x3 repeat layout & pixel-grid alignment under capped zoom and rectangular tiles (#715).
{
  // 32x32 tile: uncapped at 1x, integer-capped to 3x at 4x and 8x.
  const sq1 = computeStage2dLayout({ baseWidth: 32, baseHeight: 32, zoom: 1, showTile3x3: true });
  assert.deepEqual(sq1, {
    spriteWidth: 32,
    spriteHeight: 32,
    tileScale: 1,
    cellWidth: 32,
    cellHeight: 32,
    gridWidth: 96,
    gridHeight: 96,
    pixelSize: 1,
  });

  for (const zoom of [4, 8]) {
    const sq = computeStage2dLayout({ baseWidth: 32, baseHeight: 32, zoom, showTile3x3: true });
    assert.equal(sq.tileScale, 3, `32x32 at ${zoom}x caps to integer scale 3`);
    assert.equal(sq.cellWidth, 96);
    assert.equal(sq.cellHeight, 96);
    assert.equal(sq.gridWidth, 288);
    assert.equal(sq.gridHeight, 288);
    assert.equal(sq.pixelSize, sq.cellWidth / 32, 'grid step matches X texel scale');
    assert.equal(sq.pixelSize, sq.cellHeight / 32, 'grid step matches Y texel scale');
  }

  // Rectangular tiles preserve source aspect ratio under caps and align grid step on both axes.
  const wide = computeStage2dLayout({ baseWidth: 64, baseHeight: 32, zoom: 8, showTile3x3: true });
  assert.equal(wide.tileScale, 1);
  assert.equal(wide.cellWidth, 64);
  assert.equal(wide.cellHeight, 32);
  assert.equal(wide.gridWidth, 192);
  assert.equal(wide.gridHeight, 96);
  assert.equal(wide.cellWidth / wide.cellHeight, 64 / 32);
  assert.equal(wide.gridWidth / wide.gridHeight, 64 / 32);
  assert.equal(wide.pixelSize, 1);

  const tall = computeStage2dLayout({ baseWidth: 16, baseHeight: 48, zoom: 8, showTile3x3: true });
  assert.equal(tall.tileScale, 2);
  assert.equal(tall.cellWidth, 32);
  assert.equal(tall.cellHeight, 96);
  assert.equal(tall.gridWidth, 96);
  assert.equal(tall.gridHeight, 288);
  assert.equal(tall.cellWidth / tall.cellHeight, 16 / 48);
  assert.equal(tall.pixelSize, 2);

  // Oversized tile (> 120px) keeps 1x nearest-neighbor scale without subpixel squashing.
  const huge = computeStage2dLayout({ baseWidth: 160, baseHeight: 80, zoom: 4, showTile3x3: true });
  assert.equal(huge.tileScale, 1);
  assert.equal(huge.cellWidth, 160);
  assert.equal(huge.cellHeight, 80);
  assert.equal(huge.gridWidth, 480);
  assert.equal(huge.gridHeight, 240);
  assert.equal(huge.pixelSize, 1);

  // DOM wiring: zoom buttons and 3x3 toggle keep backgroundSize and --pixel-size synchronized.
  const mkEl = (dataset = {}) => {
    const props = new Map();
    const attrs = new Map();
    const handlers = new Map();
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
      addEventListener: (type, fn) => handlers.set(type, fn),
      click: () => handlers.get('click')?.(),
    };
  };
  const stage = mkEl();
  const canvasWrap = mkEl();
  const spriteImg = mkEl();
  const tileGrid = mkEl();
  const tileToggle = mkEl();
  const zoom1 = mkEl({ '2dZoom': '1' });
  const zoom4 = mkEl({ '2dZoom': '4' });
  const zoom8 = mkEl({ '2dZoom': '8' });
  const bySelector = new Map([
    ['[data-stage-2d]', stage],
    ['[data-2d-canvas-wrap]', canvasWrap],
    ['[data-inspector-sprite]', spriteImg],
    ['[data-inspector-tile]', tileGrid],
    ['[data-2d-tile-toggle]', tileToggle],
  ]);
  const root = {
    querySelector: (sel) => bySelector.get(sel) || null,
    querySelectorAll: (sel) => (sel === '[data-2d-zoom]' ? [zoom1, zoom4, zoom8] : []),
  };
  const stage2d = initStage2d(root);
  stage2d.show(
    {
      id: 'rect_tile',
      domain: 'tile',
      outputHref: '/media/rect.png',
      meta: { width: 32, height: 16 },
    },
    'en',
  );
  assert.equal(tileGrid.style.width, '288px');
  assert.equal(tileGrid.style.height, '144px');
  assert.equal(tileGrid.style.backgroundSize, '96px 48px');
  assert.equal(canvasWrap.style.getPropertyValue('--pixel-size'), '3px');

  assert.equal(zoom8.disabled, true, '8x has the same effective scale as selected 4x');
  zoom8.click();
  assert.equal(zoom4.getAttribute('aria-pressed'), 'true');
  assert.equal(canvasWrap.style.getPropertyValue('--pixel-size'), '3px');

  tileToggle.click();
  assert.equal(tileGrid.hidden, true);
  assert.equal(spriteImg.hidden, false);
  assert.equal(zoom8.disabled, false, 'single-tile preview restores full zoom');
  zoom8.click();
  assert.equal(spriteImg.style.width, '256px');
  assert.equal(spriteImg.style.height, '128px');
  assert.equal(canvasWrap.style.getPropertyValue('--pixel-size'), '8px');

  tileToggle.click();
  assert.equal(tileGrid.hidden, false);
  assert.equal(canvasWrap.style.getPropertyValue('--pixel-size'), '3px');
  assert.equal(zoom4.disabled, true, 'duplicate effective zoom is disabled again');
  assert.equal(zoom1.disabled, false);
}

console.log('studio tests passed');
