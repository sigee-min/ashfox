import { testSurfaceCatalog } from '../support/look';
import { testStructureCatalog } from '../support/look';
import assert from 'node:assert/strict';
import { compileStructureUnits, parseStructureSource } from '../../src';
import type { StructureBakedBatch } from '../../src/compiler/structure/contract';
import { packStructureBatches } from '../../src/compiler/structure/mesh/atlas';
import { structureTileTextureId } from '../../src/compiler/structure/mesh/atlasLayers';
import {
  appendDemotedFullBatch,
  countMultiQuadSavings,
  createMeshBatchBuffers,
  finalizeMeshBatchBuffers,
  readableMeshBatch,
} from '../../src/compiler/structure/mesh/atlasDemote';
import { createBatchDraft } from '../../src/compiler/structure/mesh/batch';
import { writeQuadUv, writeQuadUvRotated } from '../../src/compiler/structure/mesh/faceTexture';
import {
  batchNeedsDemote,
  collectLayerSources,
} from '../../src/export/targets/gltf/structure/atlasSlice';
import { collapseStructureBatches } from '../../src/export/targets/gltf/structure/structureAtlas';
import type { TextureAsset } from '../../src/model/texture';
const EPS = 1e-6;
const approx = (a: number, b: number, label: string): void => {
  assert.ok(Math.abs(a - b) <= EPS, `${label}: expected ${b}, got ${a}`);
};
const approxArray = (
  actual: readonly number[],
  expected: readonly number[],
  label: string,
): void => {
  assert.equal(actual.length, expected.length, `${label} length`);
  for (let i = 0; i < expected.length; i += 1) {
    approx(actual[i]!, expected[i]!, `${label}[${i}]`);
  }
};
const quadUv = (pu: number, pv: number, du: number, dv: number): number[] => {
  const out = new Array<number>(8);
  writeQuadUv(out, pu, pv, du, dv);
  return out;
};
const rotUv = (pu: number, pv: number, du: number, dv: number): number[] => {
  const out = new Array<number>(8);
  writeQuadUvRotated(out, pu, pv, du, dv);
  return out;
};
const makeQuadBatch = (
  w: number,
  h: number,
  uvs: readonly number[],
  flip = false,
  colors: readonly number[] = [0.2, 0.3, 0.4, 0.8, 0.3, 0.4, 0.8, 0.9, 0.4, 0.2, 0.9, 0.4],
) => {
  const b = createMeshBatchBuffers();
  b.positions.pushArray([0, 0, 0, w, 0, 0, w, h, 0, 0, h, 0]);
  b.normals.pushArray([0, 0, 1, 0, 0, 1, 0, 0, 1, 0, 0, 1]);
  b.colors.pushArray(colors);
  b.uvs.pushArray(uvs);
  b.indices.pushQuadIndices(0, flip);
  return b;
};
const demote = (
  src: ReturnType<typeof createMeshBatchBuffers>,
  rect?: { u0: number; v0: number; uSpan: number; vSpan: number },
) => {
  const dst = createMeshBatchBuffers();
  appendDemotedFullBatch(dst, readableMeshBatch(src), rect);
  return finalizeMeshBatchBuffers(dst);
};
const makeTexture = (id: string): TextureAsset => ({
  id,
  name: id,
  width: 4,
  height: 4,
  source: {
    bucket: 'inline',
    key: `${id}.png`,
    contentType: 'image/png',
    contentHash: `sha256:${id}`,
  },
  visible: true,
  sampling: 'nearest',
  colorSpace: 'srgb',
  renderMode: 'default',
  renderSides: 'auto',
  raster: { background: '#808080', backgroundAlpha: 255, canvasDetails: [] },
});
const verifyRotatedPillarDemotion = (): void => {
  for (const [mw, mh, flip] of [
    [3, 2, false],
    [2, 3, true],
  ] as const) {
    const uvs = new Array<number>(8);
    writeQuadUvRotated(uvs, 0, 0, mw, mh);
    const src = makeQuadBatch(mw, mh, uvs, flip);
    const saved = countMultiQuadSavings(src.uvs.subarray());
    assert.equal(saved, mw * mh - 1, `rotated ${mw}x${mh} savings`);
    const rect = { u0: 0.25, v0: 0.5, uSpan: 0.5, vSpan: 0.25 };
    const out = demote(src, rect);
    const quads = out.indices.length / 6;
    assert.equal(quads, mw * mh, `rotated ${mw}x${mh} quad count`);
    assert.equal(quads - 1, saved, `rotated ${mw}x${mh} extra quads match savings`);
    const expectedUv = [
      rect.u0,
      rect.v0,
      rect.u0,
      rect.v0 + rect.vSpan,
      rect.u0 + rect.uSpan,
      rect.v0 + rect.vSpan,
      rect.u0 + rect.uSpan,
      rect.v0,
    ];
    const coveredCells = new Set<string>();
    for (let q = 0; q < quads; q += 1) {
      approxArray(out.uvs.slice(q * 8, q * 8 + 8), expectedUv, `rotated ${mw}x${mh} q${q} uv`);
      const pOff = q * 12;
      const x0 = out.positions[pOff]!;
      const y0 = out.positions[pOff + 1]!;
      const x1 = out.positions[pOff + 3]!;
      const y2 = out.positions[pOff + 7]!;
      approx(x1 - x0, 1, `rotated ${mw}x${mh} q${q} width`);
      approx(y2 - y0, 1, `rotated ${mw}x${mh} q${q} height`);
      coveredCells.add(`${Math.round(x0)},${Math.round(y0)}`);
      const vBase = q * 4;
      assert.equal(out.indices[q * 6], flip ? vBase + 1 : vBase, `rotated ${mw}x${mh} q${q} flip`);
      // Verify bilinearly interpolated color at subquad corner 0 matches parent gradient.
      approx(out.colors[pOff]!, 0.2 + (x0 / mw) * 0.6, `rotated ${mw}x${mh} q${q} color.r`);
      approx(out.colors[pOff + 1]!, 0.3 + (y0 / mh) * 0.6, `rotated ${mw}x${mh} q${q} color.g`);
      for (let v = 0; v < 4; v += 1) {
        approxArray(out.normals.slice(pOff + v * 3, pOff + v * 3 + 3), [0, 0, 1], 'normal');
      }
    }
    assert.equal(coveredCells.size, mw * mh, `rotated ${mw}x${mh} covers all unique unit cells`);
  }
};
const verifyAllQuarterTurnsAndOrientations = (): void => {
  const cases: readonly (readonly [string, readonly number[], readonly number[]])[] = [
    ['0deg', [0, 2, 3, 2, 3, 0, 0, 0], [0, 1, 1, 1, 1, 0, 0, 0]],
    ['90deg', [0, 0, 0, 3, 2, 3, 2, 0], [0, 0, 0, 1, 1, 1, 1, 0]],
    ['180deg', [3, 0, 0, 0, 0, 2, 3, 2], [1, 0, 0, 0, 0, 1, 1, 1]],
    ['270deg', [2, 3, 2, 0, 0, 0, 0, 3], [1, 1, 1, 0, 0, 0, 0, 1]],
    ['bottomUp', [0, 0, 3, 0, 3, 2, 0, 2], [0, 0, 1, 0, 1, 1, 0, 1]],
  ];
  for (const [label, parentUv, childUv] of cases) {
    const src = makeQuadBatch(3, 2, parentUv);
    const saved = countMultiQuadSavings(src.uvs.subarray());
    const out = demote(src);
    assert.equal(saved, 5, `${label} savings`);
    assert.equal(out.indices.length / 6, 6, `${label} quad count`);
    for (let q = 0; q < 6; q += 1) {
      approxArray(out.uvs.slice(q * 8, q * 8 + 8), childUv, `${label} q${q}`);
    }
  }
};
const verifyFractionalSpansAndUnitSubquads = (): void => {
  const rect = { u0: 0.1, v0: 0.2, uSpan: 0.4, vSpan: 0.5 };
  const mapUv = (uv: readonly number[]): number[] =>
    uv.map((val, idx) => (idx % 2 === 0 ? rect.u0 + val * rect.uSpan : rect.v0 + val * rect.vSpan));
  // Stretched bottom slab strip: 3 x 0.5 with V in [0.5, 1.0].
  const botSrc = makeQuadBatch(3, 0.5, quadUv(0, 0.5, 3, 0.5));
  assert.equal(countMultiQuadSavings(botSrc.uvs.subarray()), 2);
  const botOut = demote(botSrc, rect);
  assert.equal(botOut.indices.length / 6, 3);
  for (let q = 0; q < 3; q += 1) {
    approxArray(
      botOut.uvs.slice(q * 8, q * 8 + 8),
      mapUv([0, 1, 1, 1, 1, 0.5, 0, 0.5]),
      `bottom slab q${q}`,
    );
  }
  // Stretched top slab strip: 3 x 0.5 with V in [0.0, 0.5].
  const topOut = demote(makeQuadBatch(3, 0.5, quadUv(0, 0, 3, 0.5)));
  assert.equal(topOut.indices.length / 6, 3);
  for (let q = 0; q < 3; q += 1) {
    approxArray(topOut.uvs.slice(q * 8, q * 8 + 8), [0, 0.5, 1, 0.5, 1, 0, 0, 0], `top slab q${q}`);
  }
  // Stretched stair strip with fractional U band [0.5, 1.0] and repeating V span 4.
  const stairSrc = makeQuadBatch(0.5, 4, quadUv(0.5, 0, 0.5, 4));
  assert.equal(countMultiQuadSavings(stairSrc.uvs.subarray()), 3);
  const stairOut = demote(stairSrc);
  assert.equal(stairOut.indices.length / 6, 4);
  for (let q = 0; q < 4; q += 1) {
    approxArray(
      stairOut.uvs.slice(q * 8, q * 8 + 8),
      [0.5, 1, 1, 1, 1, 0, 0.5, 0],
      `stair U-band q${q}`,
    );
  }
  // Stretched rotated partial band: V repeats 0..3, U stays in [0.5, 1.0].
  const rotPartialOut = demote(makeQuadBatch(3, 0.5, rotUv(0, 0.5, 3, 0.5)));
  assert.equal(rotPartialOut.indices.length / 6, 3);
  for (let q = 0; q < 3; q += 1) {
    approxArray(
      rotPartialOut.uvs.slice(q * 8, q * 8 + 8),
      [0.5, 0, 0.5, 1, 1, 1, 1, 0],
      `rotated partial q${q}`,
    );
  }

  // 1x1 partial subquad preserves fractional origin (no min-UV subtraction).
  const unitSrc = makeQuadBatch(0.5, 0.25, quadUv(0.25, 0.5, 0.5, 0.25));
  assert.equal(countMultiQuadSavings(unitSrc.uvs.subarray()), 0);
  const unitOut = demote(unitSrc, rect);
  assert.equal(unitOut.indices.length / 6, 1);
  approxArray(unitOut.uvs, mapUv([0.25, 0.75, 0.75, 0.75, 0.75, 0.5, 0.25, 0.5]), '1x1 partial');

  // 1x1 shifted partial subquad strips only integer tile offset, keeping fractional band.
  const shiftedOut = demote(makeQuadBatch(0.5, 0.25, quadUv(1.25, 2.5, 0.5, 0.25)));
  assert.equal(shiftedOut.indices.length / 6, 1);
  approxArray(shiftedOut.uvs, [0.25, 0.75, 0.75, 0.75, 0.75, 0.5, 0.25, 0.5], 'shifted partial');

  // Sub-unit quad straddling an integer UV boundary splits cleanly along u = 1.
  const crossSrc = makeQuadBatch(0.5, 0.5, quadUv(0.75, 0.5, 0.5, 0.5));
  assert.equal(countMultiQuadSavings(crossSrc.uvs.subarray()), 1);
  const crossOut = demote(crossSrc);
  assert.equal(crossOut.indices.length / 6, 2);
  approxArray(crossOut.uvs.slice(0, 8), [0.75, 1, 1, 1, 1, 0.5, 0.75, 0.5], 'cross tile 0');
  approxArray(crossOut.uvs.slice(8, 16), [0, 1, 0.25, 1, 0.25, 0.5, 0, 0.5], 'cross tile 1');
  approx(crossOut.positions[3]!, 0.25, 'cross split position x');

  // Negative UV span and degenerate constant UV remain bounded in [0, 1].
  const negOut = demote(makeQuadBatch(2, 1, [-1.5, 1, 0.5, 1, 0.5, 0.5, -1.5, 0.5]));
  assert.equal(negOut.indices.length / 6, 3);
  approxArray(negOut.uvs.slice(0, 8), [0.5, 1, 1, 1, 1, 0.5, 0.5, 0.5], 'neg tile 0');
  approxArray(negOut.uvs.slice(8, 16), [0, 1, 1, 1, 1, 0.5, 0, 0.5], 'neg tile 1');
  approxArray(negOut.uvs.slice(16, 24), [0, 1, 0.5, 1, 0.5, 0.5, 0, 0.5], 'neg tile 2');
  const constOut = demote(makeQuadBatch(1, 1, [0.5, 0.5, 0.5, 0.5, 0.5, 0.5, 0.5, 0.5]));
  assert.equal(constOut.indices.length / 6, 1);
  approxArray(constOut.uvs, [0.5, 0.5, 0.5, 0.5, 0.5, 0.5, 0.5, 0.5], 'constant UV');
};

const verifyCompileAndExportParity = (): void => {
  const src = `ashfox 1
structure demote_parity {
  size = (7b, 6b, 6b);
  palette {
    st = "minecraft:stone";
    ox = "minecraft:oak_log[axis=x]";
    sx = "minecraft:spruce_log[axis=x]";
    bx = "minecraft:birch_log[axis=x]";
    bs = "minecraft:spruce_slab[type=bottom]";
    ts = "minecraft:birch_slab[type=top]";
    sr = "minecraft:oak_stairs[facing=north,half=bottom]";
  }
  box { from = (0b, 0b, 0b); to = (2b, 0b, 0b); block = st; }
  box { from = (0b, 1b, 0b); to = (2b, 2b, 0b); block = ox; }
  box { from = (0b, 3b, 0b); to = (2b, 3b, 0b); block = st; }
  box { from = (0b, 0b, 2b); to = (1b, 0b, 2b); block = st; }
  box { from = (0b, 1b, 2b); to = (1b, 3b, 2b); block = sx; }
  box { from = (0b, 4b, 2b); to = (1b, 4b, 2b); block = st; }
  box { from = (0b, 0b, 4b); to = (2b, 1b, 4b); block = bx; }
  box { from = (4b, 0b, 0b); to = (6b, 0b, 0b); block = bs; }
  box { from = (4b, 2b, 0b); to = (6b, 2b, 0b); block = ts; }
  box { from = (4b, 0b, 4b); to = (5b, 0b, 4b); block = sr; }
}`;
  const product = compileStructureUnits(
    testStructureCatalog,
    'demote_parity.ashfox',
    new Map([['demote_parity.ashfox', parseStructureSource(src, 'demote_parity.ashfox')]]),
    {},
    (_o, s) => s,
  );
  // Exposed 3x2 birch_log[axis=x] has true savings 5+5+2+2=14 >= 12 (both 3x1 caps merge) -> promoted.
  const birchBatch = product.bakedMesh.batches.find(
    (b) => b.layer === 'opaque' && b.textureId === 'struct_opaque_birch_log_side',
  );
  assert.ok(
    birchBatch,
    'exposed 3x2 rotated pillar is promoted via true rotated savings (14 >= 12)',
  );
  assert.equal(countMultiQuadSavings(birchBatch.uvs), 14, 'birch rotated batch reports 14 savings');

  // Capped 3x2 oak_log and 2x3 spruce_log have savings 5+5=10 < 12 -> demoted into packed atlas.
  const atlasBatch = product.bakedMesh.batches.find(
    (b) => b.layer === 'opaque' && b.textureId === 'struct_atlas_opaque',
  );
  assert.ok(atlasBatch, 'compiled structure emits packed opaque atlas');
  assert.ok(atlasBatch.uvs.every((v) => v >= -EPS && v <= 1 + EPS));
  const atlasTex = product.bakedMesh.textures.struct_atlas_opaque!;

  let oakNorthRotatedCount = 0;
  let spruceNorthRotatedCount = 0;
  let slabHalfBandCount = 0;
  let stairHalfBandCount = 0;
  for (let q = 0; q < atlasBatch.indices.length / 6; q += 1) {
    const p = q * 12;
    const u = q * 8;
    const nz = atlasBatch.normals[p + 2]!;
    const minX = Math.min(
      atlasBatch.positions[p]!,
      atlasBatch.positions[p + 3]!,
      atlasBatch.positions[p + 6]!,
      atlasBatch.positions[p + 9]!,
    );
    const maxY = Math.max(
      atlasBatch.positions[p + 1]!,
      atlasBatch.positions[p + 4]!,
      atlasBatch.positions[p + 7]!,
      atlasBatch.positions[p + 10]!,
    );
    const minY = Math.min(
      atlasBatch.positions[p + 1]!,
      atlasBatch.positions[p + 4]!,
      atlasBatch.positions[p + 7]!,
      atlasBatch.positions[p + 10]!,
    );
    const z0 = atlasBatch.positions[p + 2]!;
    const du01 = Math.abs(atlasBatch.uvs[u + 2]! - atlasBatch.uvs[u]!);
    const dv01 = Math.abs(atlasBatch.uvs[u + 3]! - atlasBatch.uvs[u + 1]!);
    const du03 = Math.abs(atlasBatch.uvs[u + 6]! - atlasBatch.uvs[u]!);
    const dv03 = Math.abs(atlasBatch.uvs[u + 7]! - atlasBatch.uvs[u + 1]!);
    if (
      nz === -1 &&
      Math.abs(z0 - -3) < EPS &&
      minX < -0.5 + EPS &&
      minY >= 1 - EPS &&
      maxY <= 3 + EPS
    ) {
      assert.ok(dv01 > du01 && du03 > dv03, `oak_log[axis=x] north q${q} keeps quarter turn`);
      oakNorthRotatedCount += 1;
    }
    if (
      nz === -1 &&
      Math.abs(z0 - -1) < EPS &&
      minX < -1.5 + EPS &&
      minY >= 1 - EPS &&
      maxY <= 4 + EPS
    ) {
      assert.ok(dv01 > du01 && du03 > dv03, `spruce_log[axis=x] north q${q} keeps quarter turn`);
      spruceNorthRotatedCount += 1;
    }
    if (
      nz === -1 &&
      Math.abs(z0 - -3) < EPS &&
      minX >= 0.5 - EPS &&
      Math.abs(maxY - minY - 0.5) < EPS
    ) {
      approx(
        (dv03 * atlasTex.height) / (du01 * atlasTex.width),
        0.5,
        `slab side q${q} keeps half V band in texel space`,
      );
      slabHalfBandCount += 1;
    }
    if (nz === 1 && z0 >= 1 - EPS && minX >= 0.5 - EPS && Math.abs(maxY - minY - 0.25) < EPS) {
      approx(
        (dv03 * atlasTex.height) / (du01 * atlasTex.width),
        0.25,
        `stair riser q${q} keeps quarter V band in texel space`,
      );
      stairHalfBandCount += 1;
    }
  }
  assert.equal(oakNorthRotatedCount, 6, '3x2 rotated oak_log north face demotes into 6 quads');
  assert.equal(
    spruceNorthRotatedCount,
    6,
    '2x3 rotated spruce_log north face demotes into 6 quads',
  );
  assert.equal(slabHalfBandCount, 6, 'two 3-block slab runs emit 6 half-height north quads');
  assert.equal(stairHalfBandCount, 8, '2-block stair run emits 8 quarter-height south riser quads');
  // Collapsing the compiled structure batches adds exactly the sum of savings across repeating batches.
  const compiledCollapsed = collapseStructureBatches(
    product.bakedMesh.batches,
    product.bakedMesh.textures,
    [],
    'compiled_parity',
  );
  const compiledInQuads = product.bakedMesh.batches.reduce((n, b) => n + b.indices.length / 6, 0);
  const compiledOutQuads = compiledCollapsed.batches.reduce((n, b) => n + b.indices.length / 6, 0);
  const compiledSavings = product.bakedMesh.batches.reduce(
    (n, b) => n + countMultiQuadSavings(b.uvs),
    0,
  );
  assert.equal(
    compiledOutQuads - compiledInQuads,
    compiledSavings,
    'compiled glTF collapse parity',
  );

  // Compile-time ranking promotes rotated pillars when true savings >= 12 (3 * 5 = 15).
  const fullBatches = new Map<string, ReturnType<typeof createBatchDraft>>();
  const repeatingKeys = new Set<string>();
  const addRotated = (tileId: string, count: number, mw: number, mh: number) => {
    const texId = structureTileTextureId('opaque', tileId);
    const key = `opaque:${texId}`;
    const draft = createBatchDraft('opaque', tileId, texId);
    const uv = rotUv(0, 0, mw, mh);
    for (let i = 0; i < count; i += 1) {
      const base = draft.positions.length / 3;
      const x0 = i * mw;
      draft.positions.pushArray([x0, 0, 0, x0 + mw, 0, 0, x0 + mw, mh, 0, x0, mh, 0]);
      draft.normals.pushArray([0, 0, 1, 0, 0, 1, 0, 0, 1, 0, 0, 1]);
      draft.colors.pushArray([1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1]);
      draft.uvs.pushArray(uv);
      draft.indices.pushQuadIndices(base, false);
    }
    fullBatches.set(key, draft);
    repeatingKeys.add(key);
  };
  addRotated('oak_log_side', 3, 3, 2); // savings = 3 * 5 = 15 >= 12 -> promoted!
  addRotated('spruce_log_side', 1, 2, 3); // savings = 5 < 12 -> demoted into 6 quads!
  const packed = packStructureBatches(
    fullBatches,
    repeatingKeys,
    new Map(),
    product.grid,
    testSurfaceCatalog,
  );
  assert.deepEqual(
    packed.batches.map((b) => b.textureId),
    ['struct_atlas_opaque', 'struct_opaque_oak_log_side'],
  );
  assert.equal(packed.batches[0]!.indices.length / 6, 6, 'demoted 2x3 rotated emits 6 quads');
  assert.equal(packed.batches[1]!.indices.length / 6, 3, 'promoted 3x2 rotated stays merged');

  // glTF collapse emits exact savings + original quads across rotated, stretched, and 1x1 partial.
  const texRot = makeTexture('rot_pillar');
  const texSlab = makeTexture('slab_strip');
  const nz4 = [0, 0, 1, 0, 0, 1, 0, 0, 1, 0, 0, 1];
  const one4 = [1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1];
  const rotBatch: StructureBakedBatch = {
    layer: 'opaque',
    pomBounds: [],
    textureId: texRot.id,
    positions: [0, 0, 0, 3, 0, 0, 3, 2, 0, 0, 2, 0],
    normals: nz4,
    uvs: rotUv(0, 0, 3, 2),
    colors: one4,
    indices: [0, 1, 2, 0, 2, 3],
  };
  const slabBatch: StructureBakedBatch = {
    layer: 'opaque',
    pomBounds: [],
    textureId: texSlab.id,
    positions: [
      0, 0, 0, 3, 0, 0, 3, 0.5, 0, 0, 0.5, 0, 4, 0, 0, 4.5, 0, 0, 4.5, 0.25, 0, 4, 0.25, 0,
    ],
    normals: [...nz4, ...nz4],
    uvs: [...quadUv(0, 0.5, 3, 0.5), ...quadUv(0.25, 0.5, 0.5, 0.25)],
    colors: [...one4, ...one4],
    indices: [0, 1, 2, 0, 2, 3, 4, 5, 6, 4, 6, 7],
  };
  assert.equal(batchNeedsDemote(rotBatch), true);
  assert.equal(batchNeedsDemote(slabBatch), true);
  const expectedSavings =
    countMultiQuadSavings(rotBatch.uvs) + countMultiQuadSavings(slabBatch.uvs);
  assert.equal(expectedSavings, 5 + 2 + 0);
  const texMap = { [texRot.id]: texRot, [texSlab.id]: texSlab };
  const sources = collectLayerSources([rotBatch, slabBatch], [], texMap);
  assert.equal(sources[0]!.needsDemote, true);
  assert.equal(sources[1]!.needsDemote, true);
  const collapsed = collapseStructureBatches([rotBatch, slabBatch], texMap, [], 'parity_test');
  assert.equal(collapsed.batches.length, 1);
  const merged = collapsed.batches[0]!;
  const inputQuads = (rotBatch.indices.length + slabBatch.indices.length) / 6;
  assert.equal(merged.indices.length / 6 - inputQuads, expectedSavings);
  // First 6 quads come from rotBatch (rotated basis: V varies along 0->1, U varies along 0->3).
  for (let q = 0; q < 6; q += 1) {
    const u = q * 8;
    approx(merged.uvs[u + 2]!, merged.uvs[u]!, `gltf rot q${q} u0===u1`);
    assert.ok(merged.uvs[u + 3]! > merged.uvs[u + 1]!, `gltf rot q${q} v1>v0`);
    assert.ok(merged.uvs[u + 6]! > merged.uvs[u]!, `gltf rot q${q} u3>u0`);
  }
  // Last quad is the 1x1 partial subquad; its U/V spans stay half/quarter of the slab tile's rect.
  const slabQ0 = 6 * 8;
  const slabFullUSpan = merged.uvs[slabQ0 + 2]! - merged.uvs[slabQ0]!;
  const slabHalfVSpan = merged.uvs[slabQ0 + 1]! - merged.uvs[slabQ0 + 7]!;
  const partOff = 9 * 8;
  approx(
    merged.uvs[partOff + 2]! - merged.uvs[partOff]!,
    slabFullUSpan * 0.5,
    'gltf partial uSpan',
  );
  approx(
    merged.uvs[partOff + 1]! - merged.uvs[partOff + 7]!,
    slabHalfVSpan * 0.5,
    'gltf partial vSpan',
  );
  assert.ok(
    merged.uvs[partOff]! > merged.uvs[slabQ0]! + EPS,
    'gltf partial keeps non-zero u origin',
  );
};

verifyRotatedPillarDemotion();
verifyAllQuarterTurnsAndOrientations();
verifyFractionalSpansAndUnitSubquads();
verifyCompileAndExportParity();
console.log('atlas demotion preserves rotated UV basis, fractional spans, and savings parity');
