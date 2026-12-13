import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import * as THREE from 'three';
import { decodePngBytesRgba, encodeRgbaBufferPng } from '@ashfox/engine-core';
import { exportProject } from '../../../../../packages/engine-core/tests/export/fixture';
import { capture, load } from '../../../../../packages/render-core/src/observation/browser';
import { DEFAULT_VIEW } from '@ashfox/render-core/observation/contract';
import { presetLook } from '../../../src/observe/studioLook';

const canvasRecorder =
  (encodes: number[][], tiles: number[][]) => (width: number, height: number) => ({
    canvas: {
      width,
      height,
      toDataURL: (mime: string) => {
        assert.equal(mime, 'image/png');
        encodes.push([width, height]);
        const data = encodeRgbaBufferPng(new Uint8Array(width * height * 4), width, height);
        return 'data:image/png;base64,' + Buffer.from(data).toString('base64');
      },
    },
    context: {
      clearRect() {},
      fillRect() {},
      fillText() {},
      measureText: () => ({ width: 10 }),
      drawImage: (_: unknown, x: number, y: number) => tiles.push([x, y]),
    },
  });

const mockSurface = (t: TestContext) => {
  const surfaces: typeof import('../../../../../packages/render-core/src/captureSurface') = require('../../../../../packages/render-core/src/captureSurface');
  const paint: typeof import('../../../../../packages/render-core/src/observation/modelRender') = require('../../../../../packages/render-core/src/observation/modelRender');
  const glb: typeof import('../../../../../packages/render-core/src/glbModel') = require('../../../../../packages/render-core/src/glbModel');
  t.mock.getter(glb, 'compileModelGlbScene', () => async () => async () => ({
    root: new THREE.Group(),
    dispose() {},
  }));
  const encodes: number[][] = [],
    tiles: number[][] = [];
  let created = 0,
    disposed = 0;
  t.mock.getter(surfaces, 'createCaptureSurface', () => (size: object) => {
    created++;
    return { ...size, scene: new THREE.Scene() };
  });
  t.mock.getter(
    surfaces,
    'resetCaptureView',
    () => (surface: object, size: object) => Object.assign(surface, size),
  );
  t.mock.getter(surfaces, 'disposeCaptureSurface', () => () => {
    disposed++;
  });
  t.mock.getter(paint, 'createCanvas2d', () => canvasRecorder(encodes, tiles));
  t.mock.getter(paint, 'computeTargetFraming', () => () => ({}));
  t.mock.getter(paint, 'paintModelFrames', () => () => {});
  return { encodes, tiles, created: () => created, disposed: () => disposed };
};

test('model sheets compose every tile before a single output encode', async (t) => {
  const { encodes, tiles, created, disposed } = mockSurface(t);
  const studio = { look: presetLook('sunlit_voxel'), quality: 'high', backdrop: 'sky' } as const;
  load({ document: exportProject().document, studio });
  try {
    for (const sheet of ['flipbook', 'turnaround', 'inspect'] as const) {
      encodes.length = tiles.length = 0;
      const { mime, data } = await capture(
        { ...DEFAULT_VIEW, sheet, textures: false, width: 128, height: 96 },
        false,
      );
      assert.equal(created(), 1);
      assert.equal(mime, 'image/png');
      assert.deepEqual(encodes, [[128, 96]]);
      const image = decodePngBytesRgba(Buffer.from(data, 'base64'));
      assert.ok(image);
      assert.deepEqual([image.width, image.height], [128, 96]);
      const columns = sheet === 'flipbook' ? 4 : 2;
      assert.deepEqual(
        tiles,
        Array.from({ length: columns ** 2 }, (_, i) => [
          ((i % columns) * 128) / columns,
          (Math.floor(i / columns) * 96) / columns,
        ]),
      );
    }
  } finally {
    load({});
  }
  assert.equal(disposed(), 1);
});
