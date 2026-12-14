import { lookSpec, INDEX_SOURCE, INDEX_PATH } from '../support/defaults';
import assert from 'node:assert/strict';
import { mock } from 'node:test';
import { compileDirectoryWorkspace, testCameraResolver } from '../support/camera';
import { VALID_ASSET_SOURCE } from './asset/fixture';
import { STD_LOOK_LIBRARY } from '../support/look';

import { createLookDesignReader } from '../../src/compiler/look/design';
import { resolveLook, createPresetLookResolver } from '../../src/compiler/look/resolve';
import { WorldInputError, parseWorldSource } from '../../src/project/world';
import { resolveWorldPreviews } from '../../src/compiler/camera/observation';

const extraction: typeof import('../../src/project/program/syntax/designExtract') = require('../../src/project/program/syntax/designExtract');
const source = STD_LOOK_LIBRARY.get(lookSpec)!;

const batch = (size: number) => {
  const entries = Array.from({ length: size }, (_, i) => ({
    name: 'wolf' + i,
    path: 'models/wolf' + i + '.ashfox',
  }));
  const config = JSON.stringify({
    format: 'ashfox-workspace',
    version: 1,
    name: 'demo',
    packages: [
      {
        name: 'demo',
        root: 'assets',
        manifest: {
          format: 'ashfox-package',
          version: 1,
          dependencies: [],
          entries,
          modules: [],
        },
      },
    ],
    include: ['assets/**/*.ashfox'],
    ignore: [],
    build: { directory: 'dist/build' },
    exports: [],
  });
  const files = entries.map(({ name, path }, i) => ({
    path: 'assets/' + path,
    source: VALID_ASSET_SOURCE.replace('model wolf', 'model ' + name)
      .replaceAll('body', 'body' + i)
      .replace('#4a170f', '#4a17' + i.toString(16).padStart(2, '0')),
  }));
  const result = compileDirectoryWorkspace(config, files);
  assert.ok(result.ok, result.ok ? '' : JSON.stringify(result.diagnostics[0]));
  assert.equal(result.products.length, size);
  return result.products;
};

const extract = extraction.extractExportedDesignData;
let passes = 0;
const counted: typeof extract = (...args) => {
  const result = extract(...args);
  if (result.designs.has('SunlitVoxel')) passes++;
  return result;
};
const spy = mock.getter(extraction, 'extractExportedDesignData', () => counted);

const verifySelection = () => {
  const read = createLookDesignReader();
  let current = source;
  const resolve = (path: string, design = 'SunlitVoxel', sunElevationDeg?: number) => {
    const point = { offset: 5, line: 1, column: 6 };
    return resolveLook(
      {
        preset: { kind: 'design', path, alias: 'sky', design },
        span: { start: point, end: point },
        sunElevationDeg,
      },
      'models/test.ashfox',
      () => current,
      read,
    ).look;
  };
  const initial = resolve('./one.ashfox');
  assert.equal(resolve('./one.ashfox', 'SunlitVoxel', 42).sun.elevationDeg, 42);
  assert.deepEqual(resolve('./one.ashfox'), initial);
  assert.equal(resolve('./one.ashfox', 'GoldenHour').preset, 'sky.GoldenHour');
  assert.equal(passes, 1);
  assert.deepEqual(resolve('./two.ashfox'), initial);
  assert.deepEqual(resolve('./one.ashfox'), initial);
  assert.equal(passes, 2);
  current = source.replace('#3f78c8', '#010203');
  assert.deepEqual(resolve('./one.ashfox').sky.zenithRgb, [1, 2, 3]);
  assert.equal(passes, 3);
  assert.throws(
    () => resolve('./one.ashfox', 'Absent'),
    (error: unknown) => {
      assert.ok(error instanceof WorldInputError);
      assert.equal(error.detail.file, 'models/test.ashfox');
      assert.equal(error.detail.span?.start.offset, 5);
      return true;
    },
  );
  assert.equal(passes, 3);
  current = 'ashfox 1 module broken {';
  assert.throws(() => resolve('./one.ashfox'), WorldInputError);
  current = source;
  assert.deepEqual(resolve('./one.ashfox'), initial);
  assert.equal(passes, 4);
};

try {
  const products = batch(3);
  assert.equal(passes, 1);
  assert.equal(JSON.stringify(batch(3)), JSON.stringify(products));
  assert.equal(passes, 2);
  passes = 0;
  verifySelection();
} finally {
  spy.mock.restore();
}

const design: typeof import('../../src/compiler/look/design') = require('../../src/compiler/look/design');
const graph: typeof import('../../src/compiler/look/graph') = require('../../src/compiler/look/graph');
const file = 'probe.ashfox';
const unit = parseWorldSource(
  `ashfox 1
world probe {
  terrain { size = 64u; chunk_size = 64u; seed = 2; }
  region core { landform = continent; at = (0, 0); radius = 24; elevation = 12; climate = temperate; }
}`,
  file,
);
const resolver = testCameraResolver();
const presets = ['golden_hour', 'moonlit_lantern', 'golden_hour', 'moonlit_lantern'] as const;
const previews = presets.map((look, i) => ({
  name: 'view' + i,
  look,
  camera: 'perspective' as const,
}));
const raw = previews.map(({ name }, i) => ({
  name,
  properties: {},
  camera: { ev_compensation: i / 4 },
}));

const snapshot = (moduleSource: string, override?: 'golden_hour') => {
  const readSource = (lookup: string) => (lookup === INDEX_PATH ? INDEX_SOURCE : moduleSource);
  const expected = previews.map(({ look }) => resolveLook(override ?? look, file, readSource).look);
  const worldLook = resolveLook(unit.look, file, readSource).look;
  // Each reader construction allocates its own module cache.
  const readers = mock.fn(design.createLookDesignReader);
  const evaluations = mock.fn(graph.evaluateLookGraph);
  const readerSpy = mock.getter(design, 'createLookDesignReader', () => readers);
  const graphSpy = mock.getter(graph, 'evaluateLookGraph', () => evaluations);
  try {
    const { previews: views } = resolveWorldPreviews(
      { outputs: [], previews },
      {
        previewViews: previews.map(({ name }) => name),
        controls: override ? { look: override } : {},
      },
      {
        unit: { ...unit, previews: raw },
        cameraResolver: resolver,
        look: worldLook,
        file,
        resolvePreset: createPresetLookResolver(file, readSource),
      },
    );
    assert.equal(readers.mock.callCount(), 1);
    assert.equal(evaluations.mock.callCount(), 1);
    for (const [i, view] of views.entries()) {
      const look = expected[i]!;
      assert.deepEqual(view.resolvedLook, look);
      assert.deepEqual(
        view.resolvedCamera,
        resolver.resolve('world_preview', look.exposureEv, raw[i]!.camera, file),
      );
    }
    assert.equal(views[0]!.resolvedLook, views[2]!.resolvedLook);
    assert.equal(views[1]!.resolvedLook, views[3]!.resolvedLook);
    if (override) assert.equal(views[0]!.resolvedLook, views[1]!.resolvedLook);
    return views[1]!.resolvedLook!;
  } finally {
    graphSpy.mock.restore();
    readerSpy.mock.restore();
  }
};

const original = snapshot(source);
const changed = snapshot(source.replace('exposure_ev: ratio = 0.6;', 'exposure_ev: ratio = 0.9;'));
assert.notEqual(original.exposureEv, changed.exposureEv);
assert.equal(changed.exposureEv, 0.9);
assert.equal(snapshot(source, 'golden_hour').preset, 'golden_hour');
