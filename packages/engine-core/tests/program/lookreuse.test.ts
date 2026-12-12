import assert from 'node:assert/strict';
import { mock } from 'node:test';
import { compileDirectoryWorkspace } from '../support/camera';
import { VALID_ASSET_SOURCE } from './asset/fixture';
import { STD_LOOK_LIBRARY } from '../support/look';
import { WORLD_LOOK_STD_MODULE } from '../../src/project/stdlib/resolve';

import { createLookDesignReader } from '../../src/compiler/look/design';
import { resolveLook } from '../../src/compiler/look/resolve';
import { WorldInputError } from '../../src/project/world/contract';

const extraction: typeof import('../../src/project/program/syntax/designExtract') = require('../../src/project/program/syntax/designExtract');
const source = STD_LOOK_LIBRARY.get(WORLD_LOOK_STD_MODULE)!;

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
