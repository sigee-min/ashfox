import { createPaintIndex } from '../../src/audit/model/eyeMasks';
import assert from 'node:assert/strict';
import {
  evaluateAssetQuality,
  evaluateCraftFloor,
  type CompiledModel,
  type CubeFace,
  type CubeNode,
  type TextureAsset,
} from '../../src';
import { mock } from 'node:test';
import { analyzeSceneGeometry } from '../../src/audit/model/geometry';
import type { AuditFaceBinding } from '../../src/audit/model/primObb';
import * as color from '../../src/textures/color';
import * as raster from '../../src/textures/textureRecipe/raster';
import { publishReadonly } from '../../src/readonlyBuffer';
import type { TextureCanvasDetail } from '../../src/model';
import { buildObbBroadPhase } from '../../src/audit/model/broadPhase';
import type { AuditSceneGeometry } from '../../src/audit/model/geometry';
import { analyzeRasterStats } from '../../src/audit/raster/rasterStats';
import { createSceneProject } from '../helpers';

// An 8x8 confetti chart painted on a large flat opaque atlas. Only the chart is
// face-mapped, so the noise rate must describe the chart, not the padding.
const details: TextureCanvasDetail[] = [];
for (let y = 0; y < 8; y += 1) {
  for (let x = 0; x < 8; x += 1) {
    details.push({
      id: `px-${x}-${y}`,
      color: (x + y) % 2 === 0 ? '#ffffff' : '#000000',
      alpha: 255,
      x,
      y,
      width: 1,
      height: 1,
    });
  }
}
const base = createSceneProject().textures['texture-base']!;
const texture: TextureAsset = {
  ...base,
  id: 'tex',
  width: 64,
  height: 64,
  raster: { background: '#808080', backgroundAlpha: 255, canvasDetails: details },
};
const face: CubeFace = { enabled: true, textureId: 'tex', uv: [0, 0, 8, 8], rotation: 0 };
const scene: AuditSceneGeometry = {
  paint: createPaintIndex(),
  visibleNodeIds: new Set(['plate']),
  obbs: [],
  broadPhase: buildObbBroadPhase([]),
  enabledFaces: [
    {
      nodeId: 'plate',
      direction: 'north',
      face,
      worldArea: 64,
      isTop: false,
      isBottom: false,
    },
  ],
  worldMin: [0, 0, 0],
  worldMax: [8, 8, 8],
  boneCount: 0,
  maxBoneDepth: 0,
  hasOrphanEmptyBones: false,
};

const stats = analyzeRasterStats(scene, { tex: texture });
assert.ok(
  stats.isolatedNoiseRate > 0.9,
  `face-mapped confetti must read as noise, got ${stats.isolatedNoiseRate}`,
);
assert.deepEqual(stats.noisyTextureIds, ['tex']);

const solid = (id: string, background: string): TextureAsset => ({
  ...base,
  id,
  raster: { background, backgroundAlpha: 255, canvasDetails: [] },
});

const dark = { ...solid('dark', '#333333'), pbr: { roughness: 0.25, metallic: 0.8 } };
const bright = solid('bright', '#fafafa');
const lumaDark = color.srgbLuma(51, 51, 51);
const lumaBright = color.srgbLuma(250, 250, 250);

const bind = (nodeId: string, textureId: string | null, uv?: CubeFace['uv']): AuditFaceBinding => ({
  ...scene.enabledFaces[0]!,
  nodeId,
  face: { enabled: true, textureId, ...(uv ? { uv, rotation: 0 } : {}) },
});

const cube = (id: string, textureId: string, allFaces: boolean): CubeNode => {
  const modelNode = createSceneProject().scene.nodes['cube-body']!;
  assert.equal(modelNode.kind, 'cube');
  const sample: CubeFace = { enabled: true, textureId, uv: [0, 0, 16, 16], rotation: 0 };
  const disabled: CubeFace = { enabled: false, textureId: null };
  const other = allFaces ? sample : disabled;
  return {
    ...modelNode,
    id,
    parentId: null,
    faces: { north: sample, south: other, east: other, west: other, up: other, down: other },
  };
};

const modelFor = (
  nodes: readonly CubeNode[],
  textures: CompiledModel['textures'],
): CompiledModel => ({
  id: 'shared-uv',
  name: 'shared-uv',
  forward: 'north',
  profile: 'block',
  textureDensity: 16,
  textureResolution: [64, 64],
  scene: {
    roots: nodes.map((node) => node.id),
    nodes: Object.fromEntries(nodes.map((node) => [node.id, node])),
  },
  textures,
  animations: {},
});

// Cold mutable recipes ensure a cached second call cannot conceal duplicated work.
const sharedModel = modelFor(
  [cube('a-dark', 'dark', true), cube('b-bright', 'bright', false), cube('c-dark', 'dark', true)],
  { dark, bright },
);

{
  const rasterCalls: Array<Parameters<typeof raster.rasterizeTextureSpec>[2]> = [];
  let lumaCalls = 0;
  let weightedVisits = 0;
  const visitsAtRasterStart: number[] = [];
  const rasterize = raster.rasterizeTextureSpec;
  const srgbLuma = color.srgbLuma;
  const trackRaster: typeof rasterize = (width, height, spec) => {
    visitsAtRasterStart.push(weightedVisits);
    rasterCalls.push(spec);
    return rasterize(width, height, spec);
  };
  const trackLuma: typeof srgbLuma = (r, g, b) => {
    lumaCalls += 1;
    return srgbLuma(r, g, b);
  };
  const rasterSpy = mock.getter(
    require('../../src/textures/textureRecipe/raster'),
    'rasterizeTextureSpec',
    () => trackRaster,
  );
  const lumaSpy = mock.getter(require('../../src/textures/color'), 'srgbLuma', () => trackLuma);
  const push = Array.prototype.push;
  let fractionalSamplePushes = 0;
  const set = Map.prototype.set;
  let maxLumaBins = 0;
  // Instrument numeric storage only: no wall-clock, heap snapshot or GC assumptions.
  // Old per-visit arrays appended 13 * 256 fractional luminances in this fixture.
  Array.prototype.push = function (this: unknown[], ...values: unknown[]): number {
    if (values.length === 1 && typeof values[0] === 'number' && values[0] > 0 && values[0] < 1)
      fractionalSamplePushes += 1;
    return push.apply(this, values);
  };
  Map.prototype.set = function (this: Map<unknown, unknown>, key: unknown, value: unknown) {
    const map = set.call(this, key, value);
    if (typeof key === 'number' && key > 0 && key < 1 && typeof value === 'number') {
      weightedVisits += 1;
      maxLumaBins = Math.max(maxLumaBins, map.size);
    }
    return map;
  };
  try {
    const report = evaluateAssetQuality({ model: sharedModel });
    assert.equal(report.hardGates.find((g) => g.id === 'texture_coverage_complete')?.passed, true);
  } finally {
    Array.prototype.push = push;
    Map.prototype.set = set;
    rasterSpy.mock.restore();
    lumaSpy.mock.restore();
  }
  assert.equal(rasterCalls.length, 2, 'one raster preparation per texture per audit');
  assert.deepEqual(rasterCalls, [bright.raster, dark.raster]);
  assert.equal(lumaCalls, 2 * 64 * 64, 'luma planes are computed only once');
  assert.deepEqual(visitsAtRasterStart, [0, 256], 'consume one texture before preparing the next');
  assert.equal(weightedVisits, 13 * 256);
  assert.equal(fractionalSamplePushes, 0, 'no retained luma arrays proportional to face visits');
  assert.equal(maxLumaBins, 2, '3328 opaque visits reduce to two exact luminance counts');
}

{
  const geometry = analyzeSceneGeometry(sharedModel.scene, sharedModel.textures);
  const weighted = analyzeRasterStats(geometry, sharedModel.textures);
  assert.equal(weighted.lumP10, lumaDark);
  assert.equal(weighted.lumP90, lumaDark, 'unique-pixel weighting would incorrectly select bright');
  assert.equal(weighted.atlasUtilization, (2 * 16 * 16) / (2 * 64 * 64));
  assert.equal(weighted.isolatedNoiseRate, 0);
  assert.deepEqual(weighted.badPbrHeadroomTargets, ['a-dark', 'b-bright', 'c-dark']);
  const craft = evaluateCraftFloor('block', sharedModel, geometry);
  assert.deepEqual(craft.raster, weighted);
  assert.deepEqual(analyzeRasterStats(geometry, { bright, dark }), weighted);
  // A failure after consuming the first atlas must not leak its evidence into a retry.
  assert.throws(
    () => analyzeRasterStats(geometry, { dark: { ...dark, width: 0 }, bright }),
    RangeError,
  );
  assert.deepEqual(analyzeRasterStats(geometry, sharedModel.textures), weighted);
  assert.equal(craft.texturePenalty, 4);
  assert.deepEqual(craft.checks.find((check) => check.id === 'craft.pbrHeadroom')?.targets, [
    'a-dark',
    'b-bright',
    'c-dark',
  ]);
}

// Face coverage and percentile boundaries: alpha != 255 must not enter weighted
// color/PBR counts, but its mapped pixel still counts once toward atlas utilization.
const cutout: TextureAsset = {
  ...solid('cutout', '#000000'),
  raster: {
    background: '#000000',
    backgroundAlpha: 0,
    alphaMode: 'soft',
    canvasDetails: [
      { id: 'solid', color: '#fafafa', alpha: 255, x: 0, y: 0, width: 2, height: 1 },
      { id: 'partial', color: '#ffffff', alpha: 128, x: 2, y: 0, width: 1, height: 1 },
    ],
  },
};

{
  const faces = [
    bind('dark-a', 'dark', [0, 0, 9, 1]),
    bind('missing-first', 'absent', [0, 0, 1, 1]),
    bind('partly-covered', 'cutout', [2.1, 1.1, -1, -1]),
    bind('partial-only', 'cutout', [2, 0, 3, 1]),
    bind('dark-b', 'dark', [0, 0, 9, 1]),
    bind('out-of-bounds', 'dark', [64, 64, 65, 65]),
    bind('no-uv', 'dark'),
    bind('no-texture', null, [0, 0, 1, 1]),
    bind('no-raster', base.id, [0, 0, 1, 1]),
    bind('zero-area', 'dark', [1, 1, 1, 2]),
    bind('transparent-only', 'cutout', [3, 0, 4, 1]),
    bind('ninth-missing', 'unknown', [0, 0, 1, 1]),
  ];
  const boundary = analyzeRasterStats(
    { ...scene, enabledFaces: faces },
    {
      cutout,
      dark,
      [base.id]: base,
      unused: solid('unused', '#ffffff'),
    },
  );
  assert.equal(boundary.allFacesCovered, false);
  assert.deepEqual(boundary.missingFaceTargets, [
    'missing-first.north',
    'partial-only.north',
    'out-of-bounds.north',
    'no-uv.north',
    'no-texture.north',
    'no-raster.north',
    'zero-area.north',
    'transparent-only.north',
  ]);
  // 18 dark visits and 2 bright visits: rank floor(19 * .9) = 17, still dark.
  assert.equal(boundary.lumP10, lumaDark);
  assert.equal(boundary.lumP90, lumaDark);
  assert.equal(boundary.atlasUtilization, (9 + 7) / (3 * 64 * 64));
  assert.deepEqual(boundary.badPbrHeadroomTargets, ['dark-a', 'dark-b']);
  const shifted = analyzeRasterStats(
    {
      ...scene,
      enabledFaces: [...faces, bind('bright-extra', 'cutout', [0, 0, 1, 1])],
    },
    { cutout, dark, [base.id]: base },
  );
  assert.equal(shifted.lumP90, lumaBright, 'rank crosses at the next opaque visit');
  const lowFaces = [
    bind('two-dark', 'dark', [0, 0, 2, 1]),
    bind('18-bright', 'bright', [0, 0, 18, 1]),
  ];
  const low = analyzeRasterStats({ ...scene, enabledFaces: lowFaces }, { bright, dark });
  assert.equal(low.lumP10, lumaDark);
  const shiftedLow = analyzeRasterStats(
    {
      ...scene,
      enabledFaces: [...lowFaces, bind('bright-extra', 'bright', [0, 0, 1, 1])],
    },
    { bright, dark },
  );
  assert.equal(shiftedLow.lumP10, lumaBright, 'lower rank crosses at the next opaque visit');
  const empty = analyzeRasterStats(
    {
      ...scene,
      enabledFaces: [bind('partial', 'cutout', [2, 0, 3, 1])],
    },
    { cutout },
  );
  assert.equal(empty.allFacesCovered, false);
  assert.equal(empty.lumP10, 0);
  assert.equal(empty.lumP90, 0);
  assert.equal(empty.atlasUtilization, 1 / (64 * 64));
  assert.deepEqual(empty.badPbrHeadroomTargets, []);
}

// PBR ORM channels override defaults only when the dimensions match; charts
// aggregate the same node/texture across faces (including shared UVs) and
// emissive charts never enter PBR headroom.
{
  const bytes = new Uint8Array(64 * 64 * 4);
  for (let i = 0; i < bytes.length; i += 4) {
    bytes[i + 1] = 200;
    bytes[i + 2] = 255;
  }
  const mr = { width: 64, height: 64, rgba: publishReadonly(bytes) };
  const mapped = {
    ...solid('mapped', '#bbbbbb'),
    pbr: { metallic: 0, roughness: 0, metallicRoughness: mr },
  };
  const mismatch = {
    ...solid('mismatch', '#bbbbbb'),
    pbr: { metallic: 0, roughness: 0, metallicRoughness: { ...mr, width: 32 } },
  };
  const emissive: TextureAsset = { ...dark, id: 'emissive', renderMode: 'emissive' };
  const pbr = analyzeRasterStats(
    {
      ...scene,
      enabledFaces: [
        bind('matte-63', 'bright', [0, 0, 7, 9]),
        bind('matte-64', 'bright', [0, 0, 8, 4]),
        bind('rough-metal', 'mapped', [0, 0, 8, 8]),
        bind('mismatch', 'mismatch', [0, 0, 8, 8]),
        bind('matte-64', 'bright', [0, 0, 8, 4]),
        bind('skip-emissive', 'emissive', [0, 0, 8, 8]),
      ],
    },
    { mapped, bright, mismatch, emissive },
  );
  assert.deepEqual(pbr.badPbrHeadroomTargets, ['matte-64', 'rough-metal']);
}

// Reusing a noisy region affects face-weighted measures but never dilutes
// unique-pixel isolated noise or inflates mapped atlas utilization.
{
  const cleanFace = bind('clean', 'bright', [0, 0, 8, 8]);
  const single = analyzeRasterStats(
    { ...scene, enabledFaces: [scene.enabledFaces[0]!, cleanFace] },
    {
      tex: texture,
      bright,
    },
  );
  const repeated = analyzeRasterStats(
    {
      ...scene,
      enabledFaces: [...Array.from({ length: 20 }, () => scene.enabledFaces[0]!), cleanFace],
    },
    { tex: texture, bright },
  );
  assert.equal(repeated.isolatedNoiseRate, single.isolatedNoiseRate);
  assert.equal(repeated.atlasUtilization, single.atlasUtilization);
  assert.deepEqual(repeated.noisyTextureIds, ['tex']);
  assert.ok(repeated.highFreqClutterRate > single.highFreqClutterRate);
}
