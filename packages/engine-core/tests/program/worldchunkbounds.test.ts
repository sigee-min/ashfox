import { registerTest } from '../support/pending';
import assert from 'node:assert/strict';
import { parseWorldSource } from '../../src/project/world';
import { compileTestWorld } from '../support/world';
import type { WindowStyle, WorldProduct } from '../../src/compiler/world/contract';
import { windowToneForBox } from '../../src/compiler/world/windowStyle';
import { sourceTable } from '../../src/export/targets/gltf/world/surfaceRegistry';
import { emitChunkArchTrims } from '../../src/export/targets/gltf/world/worldArchTrims';
import { createTerrainMeshBuffers } from '../../src/export/targets/gltf/world/worldBuffer';
import { buildWorldGltfBundle } from '../../src/export/targets/gltf/world/worldGltf';
import { buildWorldHorizonGlb } from '../../src/export/targets/gltf/world/worldHorizon';
import { buildVoxelRegionMesh } from '../../src/export/targets/gltf/world/worldMesh';
import {
  VoxelGiBrickPool,
  blendVolumeNormal,
  createVoxelGiBrick,
  decodeVoxelGiPayload,
  encodeVoxelGiPayload,
  evalBrickIndirect,
  evalCanopyDisp,
  evalCanopyTransmission,
  shouldEmitFaceFringe,
  solveVoxelGiBrick,
  validateVoxelGiChunkMeta,
  voxelGiCellIndex,
} from '../../../library/sdk/spec/voxelGi';
import { worldChunkFile } from '../../../library/sdk/spec/worldManifest';
import { createThreeVoxelGiPass } from '../../../library/sdk/three/core/voxelGi';
import giVectors from '../../../library/sdk/spec/voxelGi/vectors.json';

import { assertValidGlb, decodePrimitive, parseGlb, parseGlbJson } from '../support/glb';
import { assertPineScatter, sha256 } from '../support/worldgltf';
import { quickWorld } from '../support/worldqa';
const runTests = async (): Promise<void> => {
  // Verify non-divisible chunk_size stays strictly within chunk bounds at LOD2 (stepM = 4)
  const oddUnit = parseWorldSource(
    `ashfox 1
world odd_extent {
  terrain { size = 260u; chunk_size = 130u; streaming = true; seed = 11; }
  region ridge { landform = continent; at = (0, 0); radius = 110; elevation = 48; climate = temperate; }
}`,
    'odd.ashfox',
  );
  const oddProd = compileTestWorld(oddUnit);
  const oddLod2 = buildVoxelRegionMesh(oddProd, -130, -130, 130, 4);
  for (let i = 0; i < oddLod2.terrain.positions.length; i += 3) {
    const px = oddLod2.terrain.positions[i]!;
    const pz = oddLod2.terrain.positions[i + 2]!;
    assert.ok(px >= -130 - 1e-4 && px <= 1e-4, `LOD2 x=${px} exceeded chunk [-130, 0]`);
    assert.ok(pz >= -130 - 1e-4 && pz <= 1e-4, `LOD2 z=${pz} exceeded chunk [-130, 0]`);
  }
  const oddParsed = parseGlb(buildWorldHorizonGlb(oddProd));
  const oddNode = oddParsed.doc.nodes.find((n) => n.mesh === 0)!;
  const oddMesh = decodePrimitive(oddParsed.doc, oddParsed.bin, oddNode, 0);
  let [oMinX, oMaxX, oMinZ, oMaxZ] = [Infinity, -Infinity, Infinity, -Infinity];
  for (let i = 0; i < oddMesh.positions.length; i += 3) {
    oMinX = Math.min(oMinX, oddMesh.positions[i]!);
    oMaxX = Math.max(oMaxX, oddMesh.positions[i]!);
    oMinZ = Math.min(oMinZ, oddMesh.positions[i + 2]!);
    oMaxZ = Math.max(oMaxZ, oddMesh.positions[i + 2]!);
  }
  assert.ok(oMinX <= -800 && oMaxX >= 800, 'outer horizon rings extend >= 800m');
  assert.ok(oMinZ <= -800 && oMaxZ >= 800, 'outer horizon rings extend >= 800m');
  assert.ok(
    Math.abs((oMinX + 130) % 130) < 0.15 && Math.abs((oMaxX - 130) % 130) < 0.15,
    'horizon X extent stays chunkSize-aligned',
  );
  assert.ok(
    Math.abs((oMinZ + 130) % 130) < 0.15 && Math.abs((oMaxZ - 130) % 130) < 0.15,
    'horizon Z extent stays chunkSize-aligned',
  );

  assertPineScatter(256);
  const flatMeta = buildWorldGltfBundle(
    quickWorld(
      'flat_bounds',
      `import "../structures/trees/english_oak.ashfox" as english_oak; terrain { size = 64u; chunk_size = 64u; streaming = true; seed = 4; }
  region plateau { landform = continent; at = (0, 0); radius = 120; elevation = 10; climate = temperate; blend = 0; } scatter oaks { asset = english_oak; biome = any; density = 0.4; min_spacing = 8; avoid = [settlements, water]; }`,
    ),
  ).chunks[0]!.meta;
  assert.ok(flatMeta.scatterCount >= 1);
  assert.ok(flatMeta.boundsMin[1] < flatMeta.heightMin, 'boundsMin.y must cover the world rim');
  assert.ok(
    flatMeta.boundsMax[1] > flatMeta.heightMax + 3,
    'boundsMax.y must cover scatter height',
  );

  const makeSurfaceWorld = (surface: string) =>
    buildWorldGltfBundle(
      quickWorld(
        `road_${surface}`,
        `terrain { size = 64u; chunk_size = 64u; streaming = true; seed = 4; }
  region plateau { landform = continent; at = (0, 0); radius = 120; elevation = 12; climate = temperate; blend = 0; }
  road main_rd { from = (-20, 0); to = (20, 0); width = 6; max_slope = 0.3; surface = ${surface}; }`,
      ),
    );
  assert.notEqual(
    sha256(makeSurfaceWorld('dirt').chunks[0]!.glbBytes),
    sha256(makeSurfaceWorld('sand').chunks[0]!.glbBytes),
    'dirt vs sand road surfaces must emit distinct chunk GLB colors',
  );

  const oceanWorld = quickWorld(
    'deep_sea',
    'terrain { size = 64u; chunk_size = 64u; sea_level = 0; ocean_floor = -24; seed = 3; } region shoal { landform = basin; at = (0, 0); radius = 12; elevation = -16; climate = temperate; }',
  );
  const oceanBundle = buildWorldGltfBundle(oceanWorld);
  await assertValidGlb(oceanBundle.horizonGlbBytes, 'ocean_horizon', { allowWarnings: false });
  const hDoc = parseGlbJson(oceanBundle.horizonGlbBytes);
  assert.equal(hDoc.meshes[0]!.primitives.length, 1);
  assert.ok(
    (hDoc.accessors[hDoc.meshes[0]!.primitives[0]!.attributes.POSITION!]!.max?.[1] ?? -99) >= 0,
  );

  // Verify [LOD0, LOD1, LOD2] are direct children of root node without MSFT_lod
  const c0Doc = parseGlbJson(oceanBundle.chunks[0]!.glbBytes);
  assert.ok(!c0Doc.extensionsUsed?.includes('MSFT_lod'));
  const rootChildren = (c0Doc.nodes[0]!.children ?? []).map((idx) => c0Doc.nodes[idx]!);
  const tierNames = rootChildren
    .filter((n) => n.extras?.ashfoxTier !== undefined)
    .map((n) => n.name);
  assert.deepEqual(tierNames, ['c_0_0_LOD0', 'c_0_0_LOD1', 'c_0_0_LOD2']);
  for (const extra of rootChildren.filter((n) => n.extras?.ashfoxTier === undefined)) {
    assert.equal(extra.name, 'c_0_0_LOD0_flora');
  }
  assert.ok(Array.isArray(c0Doc.nodes[0]!.extras?.ashfoxLod?.distances));

  // Verify glass facade trims share the placement-relative floor palette rule with windows.
  const tbl = sourceTable(oceanWorld);
  const glass = tbl.id(tbl.records.findIndex((r) => r.value.finish === 'emissive_glass'));
  const style: WindowStyle = {
    grid: [2, 1],
    frame: glass,
    glass: 'source',
    ground: Array(100).fill('amber'),
    upper: Array(100).fill('cool'),
  };
  const at = [2, 10, 2] as const;
  const trimWorld = (windowStyle: WindowStyle | undefined, ys: readonly number[]): WorldProduct => {
    const facadeTrim = ys.map((y) => ({
      kind: 'box' as const,
      low: [0, y, 0] as const,
      high: [1, y + 1, 1] as const,
      tile: glass,
      skip: 0,
    }));
    const p = {
      settlement: 't',
      structure: 's',
      alias: 'p',
      position: at,
      facingDeg: 0 as const,
      footprint: [4, 4] as const,
      padElevation: 10,
      maxClearanceDelta: 0,
    };
    const site = { name: 't', at: [2, 2] as const, radius: 8, safeZone: 8, padElevation: 10 };
    return {
      ...oceanWorld,
      structures: { s: { id: 's', size: [4, 10, 4], facadeTrim } },
      settlements: [{ ...site, windowStyle, placements: [p] }],
    };
  };
  const tones = (ws: WindowStyle | undefined, ys: readonly number[]) => {
    const seen: string[] = [];
    const buf = createTerrainMeshBuffers;
    const n = emitChunkArchTrims(
      trimWorld(ws, ys),
      buf(),
      buf(),
      { minX: 0, maxX: 32, minZ: 0, maxZ: 32 },
      (t) => (seen.push(t), buf()),
    );
    return { n, seen };
  };
  assert.deepEqual(tones(style, [4, 5]), { n: 12, seen: ['amber', 'cool'] });
  assert.deepEqual(tones(style, [1, 4]), { n: 12, seen: ['amber', 'amber'] });
  assert.deepEqual(tones(undefined, [4, 5]), { n: 12, seen: ['amber', 'amber'] });
  assert.deepEqual(
    [4, 5].map((y) => windowToneForBox(style, [2, 10 + y, 2], [3, 11 + y, 3], 10)),
    ['amber', 'cool'],
  );
  const [mixed, plain] = [style, undefined].map((ws) =>
    buildVoxelRegionMesh(trimWorld(ws, [4, 5]), -32, -32, 64, 1),
  );
  assert.deepEqual(
    [mixed!.windows.indices.length, mixed!.windowTones?.cool?.indices.length],
    [36, 36],
  );
  assert.deepEqual(
    [plain!.windows.indices.length, plain!.windowTones?.cool?.indices.length ?? 0],
    [72, 0],
  );
  const pos = (bs: readonly { readonly positions: ArrayLike<number> }[]) =>
    bs
      .flatMap((b) =>
        Array.from(
          { length: b.positions.length / 3 },
          (_, i) => `${b.positions[i * 3]},${b.positions[i * 3 + 1]},${b.positions[i * 3 + 2]}`,
        ),
      )
      .sort();
  assert.deepEqual(pos([mixed!.windows, mixed!.windowTones!.cool!]), pos([plain!.windows]));

  // Verify Voxel GI brick contract, golden vectors, seam parity, eviction and canopy helpers.
  const c0Meta = oceanBundle.chunks[0]!.meta.voxelGi!;
  assert.equal(validateVoxelGiChunkMeta(c0Meta), null);
  assert.ok(validateVoxelGiChunkMeta({ ...c0Meta, cellScaleM: 0 }) !== null);
  assert.ok(
    validateVoxelGiChunkMeta({ ...c0Meta, boundsMax: [-1, 0, 0], boundsMin: [1, 0, 0] }) !== null,
  );
  const wallB = createVoxelGiBrick(0, 0, 0, 1);
  for (let py = 0; py < 10; py += 1)
    for (let pz = 0; pz < 10; pz += 1) {
      const idx = voxelGiCellIndex(5, py, pz);
      wallB.opacity[idx] = 1;
      wallB.skyVisibility[idx] = 0;
      wallB.albedo.set([0.5, 0.5, 0.5], idx * 3);
    }
  const emIdx = voxelGiCellIndex(3, 5, 5);
  wallB.emissive.set([4, 3.2, 2.0], emIdx * 3);
  solveVoxelGiBrick(wallB, 'ultra', [0, 1, 0], [0, 0, 0], 1);
  assert.equal(evalBrickIndirect(wallB, 6, 5, 5, -1, 0, 0).r, giVectors.wallLeak.darkR);
  assert.ok(
    Math.abs(evalBrickIndirect(wallB, 4, 5, 5, 1, 0, 0).r - giVectors.wallLeak.litR) < 1e-5,
  );
  const colB = createVoxelGiBrick(0, 0, 0, 1);
  for (let py = 1; py <= 8; py += 1)
    for (let pz = 1; pz <= 8; pz += 1) {
      const idx = voxelGiCellIndex(2, py, pz);
      colB.opacity[idx] = 1;
      colB.skyVisibility[idx] = 0;
      colB.albedo.set([0.85, 0.04, 0.04], idx * 3);
    }
  solveVoxelGiBrick(colB, 'high', [1, 0.2, 0], [3, 3, 3], 1);
  const bounce = evalBrickIndirect(colB, 4, 5, 5, -1, 0, 0);
  assert.ok(bounce.r > bounce.g * 10 && Math.abs(bounce.r - giVectors.coloredRoom.r) < 1e-5);
  const pool = new VoxelGiBrickPool();
  const negB = createVoxelGiBrick(-1, 0, -2, 1, false);
  negB.emissive.set([2, 2, 2], voxelGiCellIndex(7, 4, 4) * 3);
  pool.set(negB);
  pool.set(createVoxelGiBrick(0, 0, -2, 1));
  pool.step('high', [0, 1, 0], [0, 0, 0], 1);
  assert.equal(evalBrickIndirect(negB, 8, 4, 4, 1, 0, 0, true).r, 0);
  assert.equal(pool.evict(-1, 0, -2), true);
  assert.deepEqual(evalBrickIndirect(pool.get(-1, 0, -2), 8, 4, 4, 1, 0, 0), {
    r: 0,
    g: 0,
    b: 0,
    skyVisibility: 1,
    valid: false,
  });
  assert.deepEqual(blendVolumeNormal([0, 1, 0], [0, 0, 0]), giVectors.canopySafeNormal);
  assert.equal(shouldEmitFaceFringe(true, true, true), false);
  assert.equal(shouldEmitFaceFringe(true, false, false), false);
  assert.ok(
    Math.abs(evalCanopyDisp(3.5, 6.2, -1.7, 0.5, 1.25, 0.08, 1.05)[0]! - giVectors.canopyDisp[0]!) <
      1e-5,
  );
  const thin = evalCanopyTransmission(
    [0, 0.6, 0.8],
    [0, 0, -1],
    [0, 0.4, 0.9],
    [1, 0.95, 0.85],
    [0.25, 0.55, 0.18],
    0.1,
    0.34,
    2.2,
  );
  const thick = evalCanopyTransmission(
    [0, 0.6, 0.8],
    [0, 0, -1],
    [0, 0.4, 0.9],
    [1, 0.95, 0.85],
    [0.25, 0.55, 0.18],
    1.8,
    0.34,
    2.2,
  );
  assert.ok(thin[1]! > thick[1]! * 5);

  // Verify AGIB v1 chunk payload round-trip, fail-closed rejection, and atlas slot accounting.
  const c0Chunk = oceanBundle.chunks[0]!;
  assert.equal(c0Chunk.giBinPath, worldChunkFile(0, 0, 'gi'));
  assert.equal(c0Chunk.meta.giBinPath, c0Chunk.giBinPath);
  assert.equal(c0Chunk.meta.giBrickCount, 1);
  const [d0] = decodeVoxelGiPayload(c0Chunk.giBinBytes, { cx: 0, cz: 0 });
  assert.ok(
    d0 && d0.boundsMin[0] === -32 && d0.boundsMax[0] === 32 && d0.cellScaleM === c0Meta.cellScaleM,
  );
  const stack = encodeVoxelGiPayload(-1, -2, [
    createVoxelGiBrick(-1, 0, -2, 1),
    createVoxelGiBrick(-1, 1, -2, 1),
  ]);
  assert.deepEqual(
    decodeVoxelGiPayload(stack, { cx: -1, cz: -2 }).map((b) => b.cy),
    [0, 1],
  );
  const mut = (fn: (b: Uint8Array) => void) => ((c) => (fn(c), c))(stack.slice());
  for (const bad of [
    undefined,
    stack.subarray(0, 12),
    new Uint8Array(stack.length + 1),
    mut((b) => (b[0] = 0)),
    mut((b) => (b[68] = 0)),
    mut((b) => new DataView(b.buffer).setFloat32(76 + 6000 * 4, NaN, true)),
    mut((b) => new DataView(b.buffer).setInt32(28 + 72048 + 4, 0, true)),
  ])
    assert.throws(() => decodeVoxelGiPayload(bad, { cx: -1, cz: -2 }));
  assert.throws(() => decodeVoxelGiPayload(stack, { cx: 0, cz: -2 }));
  const pass = createThreeVoxelGiPass(
    Object.assign(Object.create(null), {
      autoClear: true,
      getRenderTarget: () => null,
      setRenderTarget() {},
      render() {},
      copyTextureToTexture() {},
    }),
    'high',
  );
  const req = (giBinPath: string | undefined, bytes: Uint8Array | undefined, cx = 0, cz = 0) =>
    pass.decodeChunk({ cx, cz, ...(giBinPath ? { giBinPath } : {}), readBytes: async () => bytes });
  assert.deepEqual(await req(undefined, undefined), []);
  await assert.rejects(() => req(c0Chunk.giBinPath, undefined));
  await assert.rejects(() => req('../x.gi.bin', c0Chunk.giBinBytes));
  const [b0, b1] = await req(worldChunkFile(-1, -2, 'gi'), stack, -1, -2);
  assert.throws(() => pass.uploadBrick({ ...b0!, shR: new Float32Array(4) }));
  const [s0, s1] = [pass.uploadBrick(b0!), pass.uploadBrick(b1!)];
  assert.ok(s0 >= 0 && s1 >= 0 && s0 !== s1 && pass.activeBrickCount() === 2);
  assert.equal(pass.uploadBrick(b0!), s0);
  assert.deepEqual([pass.evictBrick(-1, 0, -2), pass.evictBrick(-1, 0, -2)], [true, false]);
  assert.ok(pass.getBrickSlot(-1, 0, -2) === undefined && pass.activeBrickCount() === 1);
  pass.dispose();
  pass.dispose();
  assert.equal(pass.uploadBrick(b1!), -1);
};

registerTest(runTests());
