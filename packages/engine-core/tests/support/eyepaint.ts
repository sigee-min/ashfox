import type { CubeNode } from '../../src/model/scene';

import { analyzeSceneGeometry } from '../../src/audit/model/geometry';
import { evaluateAssetQuality } from '../../src/audit/model/evaluate';
import type { UvRect } from '../../src/model/identity';
import assert from 'node:assert/strict';
import type { CompiledModel } from '../../src/model/compiled';
import { createEyeFindings, eyeFailure, eyeFix } from '../../src/audit/model/eyeEvidence';
import { createPaintIndex, faceCoverage, indexEyeMasks } from '../../src/audit/model/eyeMasks';
import * as raster from '../../src/textures/textureRecipe/raster';

export const parts = (model: CompiledModel) => {
  const list = Object.values(model.scene.nodes);
  const slot = list.find((n) => n.kind === 'plane' && n.visible);
  const cube = list.find((n) => n.kind === 'cube');
  assert.ok(slot?.kind === 'plane' && cube?.kind === 'cube');
  const tex = model.textures[slot.faces.front.textureId!]!;
  return { slot, cube, tex };
};

const painted = (model: CompiledModel, layers: string[], uv: UvRect) => {
  const { slot, cube, tex } = parts(model);
  const front = { ...slot.faces.front, uv };
  const faces = { north: front, south: front, east: front, west: front, up: front, down: front };
  const plane = { ...slot, faces: { ...slot.faces, front } };
  const nodes = {
    ...model.scene.nodes,
    [cube.id]: { ...cube, faces },
    [slot.id]: plane,
    card: { ...plane, id: 'card', tags: [] },
  };
  const rect = { x: 0, y: 0, width: 2, height: 1 };
  const alphaMasks = layers.map((bits, i) => ({ ...rect, id: 'mask' + i, bits }));

  const texture = {
    ...tex,
    width: 2,
    height: 1,
    raster: { background: '#000000', backgroundAlpha: 255, alphaMasks, canvasDetails: [] },
  };
  const sample = { ...model, scene: { ...model.scene, nodes }, textures: { [tex.id]: texture } };
  const scene = analyzeSceneGeometry(sample.scene, sample.textures);
  const findings = createEyeFindings(sample, scene);
  return { sample, scene, findings, texture };
};
export const checkFinalPaint = (model: CompiledModel) => {
  const full: UvRect = [2, 1, 0, 0];
  for (const layers of [
    ['01', '11'],
    ['11', '01'],
  ]) {
    const flat = [layers[1]!];
    for (const uv of [full, [0, 0, 1, 1], [2, 1, 1, 0]] as const) {
      const { scene, texture, sample, findings } = painted(model, layers, uv);
      const reference = painted(model, flat, uv);
      const bytes = raster.rasterizeTextureSpec(2, 1, texture.raster).rgba;
      const opaque = Math.min(uv[0], uv[2]) === 1 || bytes.at(3) === 255;
      const cube = scene.obbs.find((o) => !o.isPlane)!;
      assert.equal(cube.opaque, opaque);
      assert.equal(!!cube.solidOccluder, opaque);
      assert.equal(scene.obbs.find((o) => o.nodeId === 'card')!.solidPlane, opaque);
      assert.deepEqual(findings.occlusion(), reference.findings.occlusion());
      assert.deepEqual(findings.size(), reference.findings.size());
      assert.deepEqual(
        evaluateAssetQuality({ model: sample }).pillars[0],
        evaluateAssetQuality({ model: reference.sample }).pillars[0],
      );
    }
  }
};

export const checkCoverage = (model: CompiledModel) => {
  const hole = { id: 'hole', x: 0, y: 0, width: 1, height: 1, color: '#000000', alpha: 0 };
  const cover = { ...hole, id: 'cover', alpha: 255 };
  const mask = { id: 'mask', x: 1, y: 0, width: 1, height: 1, bits: '1' };
  for (const uv of [
    [0, 0, 2, 1],
    [1, 0, 2, 1],
  ] as const) {
    const { sample, texture } = painted(model, [], uv);
    const flags = (canvasDetails: (typeof hole)[], alphaMasks: (typeof mask)[]) => {
      const atlas = {
        ...texture,
        renderMode: 'default' as const,
        raster: { ...texture.raster, canvasDetails, alphaMasks },
      };
      const textures = { [texture.id]: atlas };
      const scene = analyzeSceneGeometry(sample.scene, textures);
      const cube = scene.obbs.find((o) => !o.isPlane)!;
      const card = scene.obbs.find((o) => o.nodeId === 'card')!;
      const plane = parts(sample).slot;
      if (!alphaMasks.length)
        assert.equal(
          indexEyeMasks({ ...sample, textures }, scene.paint).chartFor(plane),
          undefined,
        );
      return [cube.opaque, !!cube.solidOccluder, card.solidPlane];
    };
    const solid = uv[0] === 1;
    for (const masks of [[], [mask]]) {
      assert.deepEqual(flags([hole], masks), [solid, solid, solid]);
      assert.deepEqual(flags([hole, cover], masks), flags([cover], []));
    }
  }
};

export const checkCrops = (model: CompiledModel, head: CubeNode) => {
  checkStampArea(model, head);
  for (const masked of [true, false])
    for (const size of [32, 64]) checkOverlap(model, head, size, masked);
};

const checkStampArea = (model: CompiledModel, head: CubeNode) => {
  assert.ok(head.geometryMode === 'axis-box');
  const tex = model.textures[head.faces.north.textureId!]!;
  const mark = { id: 'eye', x: 1, y: 0, width: 1, height: 1, color: '#ffffff', alpha: 255 };
  const atlas = {
    ...tex,
    width: 2,
    height: 1,
    raster: { background: '#000000', backgroundAlpha: 255, canvasDetails: [mark], alphaMasks: [] },
  };
  const stamp = { ...model.faceRig!.eyes[0]!, bounds: [0, 0, 2, 1] as const, pixels: [0, 1] };
  const bones = Object.fromEntries(
    Object.entries(model.scene.nodes).filter(([, n]) => n.kind === 'bone'),
  );
  const failure = (uv: UvRect, width: number, rotation: 0 | 90 = 0) => {
    const north = { ...head.faces.north, uv, rotation };
    const bounds = { from: [0, 0, 0], to: [width, 1, 1] } as const;
    const nodes = { ...bones, [head.id]: { ...head, bounds, faces: { ...head.faces, north } } };
    return eyeFailure({
      ...model,
      scene: { ...model.scene, nodes },
      textures: { [tex.id]: atlas },
      faceRig: { ...model.faceRig!, eyes: [stamp] },
    });
  };
  // After rotation the narrow sliver contributes only 1/17 of the vertical mean.
  assert.equal(failure([0.9375, 0, 2, 1], 2, 90), undefined);
  for (const uv of [
    [1.75, 1, 0.25, 0],
    [0.75, 0, 1.25, 1],
  ] as const) {
    assert.equal(failure(uv, 1.5), eyeFix);
    assert.equal(failure(uv, 2), undefined);
  }
};

const checkOverlap = (model: CompiledModel, head: CubeNode, size: number, masked: boolean) => {
  const tex = model.textures[head.faces.north.textureId!]!;
  const rect = { x: size / 2, y: 0, width: size / 2, height: size };
  const hole = { ...rect, id: 'hole', alpha: 0, color: '#ffffff' };
  const canvasDetails = masked ? [] : [hole, { ...hole, id: 'cover', alpha: 255 }];
  const alphaMasks = masked ? [{ ...rect, id: 'mask', bits: '1'.repeat(rect.width * size) }] : [];
  const atlas = {
    ...tex,
    width: size,
    height: size,
    raster: { background: '#000000', backgroundAlpha: 255, canvasDetails, alphaMasks },
  };
  const textures = { [tex.id]: atlas };
  const paint = createPaintIndex();
  const coverage = faceCoverage(textures, paint);
  const reads = countPaintReads((count) => {
    for (let i = 0; i < size; i++) {
      const north = { ...head.faces.north, uv: [i, 0, size, size] as const };
      assert.ok(coverage(north).opaque);
    }
    assert.equal(count(), size * size);
  });
  assert.equal(reads, size * size);
};

export const countPaintReads = (run: (count: () => number) => void) => {
  const original = raster.rasterizeTextureSpec;
  let visits = 0;
  try {
    Object.assign(raster, {
      rasterizeTextureSpec(...args: Parameters<typeof original>) {
        const result = original(...args);
        return {
          ...result,
          rgba: {
            at(i: number) {
              visits++;
              return result.rgba.at(i);
            },
          },
        };
      },
    });
    run(() => visits);
    return visits;
  } finally {
    Object.assign(raster, { rasterizeTextureSpec: original });
  }
};
