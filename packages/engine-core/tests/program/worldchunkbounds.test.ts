import { registerTest } from '../support/pending';
import assert from 'node:assert/strict';
import { parseWorldSource } from '../../src/project/world';
import { compileTestWorld } from '../support/world';
import type { WindowStyle, WorldProduct } from '../../src/compiler/world/contract';
import { windowToneForBox } from '../../src/compiler/world/windowStyle';
import { columnLevel } from '../../src/compiler/world/placement';
import { sourceTable } from '../../src/export/targets/gltf/world/surfaceRegistry';
import { emitChunkArchTrims } from '../../src/export/targets/gltf/world/worldArchTrims';
import { createTerrainMeshBuffers } from '../../src/export/targets/gltf/world/worldBuffer';
import { buildWorldManifestJson } from '../../src/export/targets/gltf/world/worldChunk';
import {
  buildWorldChunkArtifact,
  prepareWorldChunk,
} from '../../src/export/targets/gltf/world/worldGltf';
import { buildWorldHorizonGlb } from '../../src/export/targets/gltf/world/worldHorizon';
import { buildVoxelRegionMesh, finePipeline } from '../../src/export/targets/gltf/world/worldMesh';
import { emitWorldLeafBlocks } from '../../src/export/targets/gltf/world/worldLeafBlocks';
import { leafVoxelIndex } from '../../src/export/targets/gltf/world/worldLeafVolume';
import { preparedRegion } from '../../src/export/targets/gltf/world/worldRegionCache';
import { getExactChunkScatters } from '../../src/export/targets/gltf/world/worldTreeIndex';
import * as THREE from 'three';
import {
  VOXEL_GI_BRICK_CORE,
  VOXEL_GI_VOL_BYTE_CEILING,
  VOXEL_RAY_TIERS,
  VoxelGiBrickPool,
  createVoxelGiBrick,
  createVoxelRayBrick,
  decodeVoxelGiPayload,
  decodeVoxelRayPayload,
  encodeVoxelGiPayload,
  encodeVoxelRayPayload,
  exchangeBrickBorders,
  traceVoxelDdaCpu,
  validateVoxelGiChunkMeta,
  voxelGiCellIndex,
  voxelRayCellIndex,
} from '../../../library/sdk/spec/voxelGi';
import { worldChunkFile } from '../../../library/sdk/spec/worldManifest';
import {
  createEmptyRay3DTex,
  createVoxelRayUniforms,
  syncRayTraceUniforms,
} from '../../../library/sdk/three/core/temporalCamera/frame/contracts';
import { createPhase2FrameController } from '../../../library/sdk/three/core/temporalCamera/frameBindings';
import { createThreeVoxelGiPass } from '../../../library/sdk/three/core/voxelGi';
import { VoxelRayGridResidency } from '../../../library/sdk/three/core/voxelGi/rayGrid';
import { runBrowserModule, THREE_TEST_PRELUDE } from '../support/chromeHarness';
import { assertValidGlb, decodePrimitive, parseGlb, parseGlbJson } from '../support/glb';
import { sha256 } from '../support/worldgltf';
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
    const [px, pz] = [oddLod2.terrain.positions[i]!, oddLod2.terrain.positions[i + 2]!];
    assert.ok(
      px >= -130 - 1e-4 && px <= 1e-4 && pz >= -130 - 1e-4 && pz <= 1e-4,
      `LOD2 ${px},${pz}`,
    );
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
  assert.ok(oMinX <= -800 && oMaxX >= 800 && oMinZ <= -800 && oMaxZ >= 800, 'outer horizon >=800m');
  assert.ok(
    Math.abs((oMinX + 130) % 130) < 0.15 &&
      Math.abs((oMaxX - 130) % 130) < 0.15 &&
      Math.abs((oMinZ + 130) % 130) < 0.15 &&
      Math.abs((oMaxZ - 130) % 130) < 0.15,
    'horizon extent stays chunkSize-aligned',
  );

  // Skip unused horizon/512px terrain atlas bakes; build only the first chunk with >= 4 pines.
  const wp = quickWorld(
    'wide_hills',
    `import "../structures/trees/scots_pine.ashfox" as scots_pine; terrain { size = 256u; chunk_size = 128u; streaming = true; seed = 19; }
  region hills { landform = alpine_valley; at = (0, 0); radius = 110; elevation = 84; climate = temperate; }
  scatter pines { asset = scots_pine; biome = [temperate_forest, temperate_grass, alpine_rock]; density = 0.25; min_spacing = 12; avoid = [settlements, water, cliffs]; }`,
  );
  const { chunksPerAxis: cpa, chunkSize: csz, size: wsz } = wp.heightfield;
  assert.ok(
    wp.scatters.length >= 20 &&
      wp.scatters.every(
        (i) => i.position[1] === columnLevel(wp.heightfield, i.position[0], i.position[2]),
      ),
  );
  const pc = [0, 1, 2, 3]
    .map((i) => [i % cpa, (i / cpa) | 0] as const)
    .find(([x, z]) => getExactChunkScatters(wp, x * csz - wsz / 2, z * csz - wsz / 2).length >= 4)!;
  const pj = parseGlbJson(buildWorldChunkArtifact(wp, pc[0], pc[1]).glbBytes);
  assert.equal(pj.meshes.find((m) => m.name?.endsWith('_lod0_leaves'))?.primitives.length, 1);
  assert.ok(pj.nodes.some((n) => n.name?.endsWith('_LOD0_leaves')));
  assert.equal(
    pj.meshes.some((m) => /(_lod0_scatter$|^scatter_)/.test(m.name ?? '')),
    false,
  );
  const flatWorld = quickWorld(
    'flat_bounds',
    `import "../structures/trees/english_oak.ashfox" as english_oak; terrain { size = 64u; chunk_size = 64u; streaming = true; seed = 4; } region plateau { landform = continent; at = (0, 0); radius = 120; elevation = 10; climate = temperate; blend = 0; } scatter oaks { asset = english_oak; biome = any; density = 0.4; min_spacing = 8; avoid = [settlements, water]; }`,
  );
  const flatChunk = prepareWorldChunk(flatWorld, 0, 0);
  const fm = flatChunk.meta;
  assert.ok(
    fm.scatterCount >= 1 && fm.boundsMin[1] < fm.heightMin && fm.boundsMax[1] > fm.heightMax + 3,
  );
  const surf = (s: string) =>
    buildWorldChunkArtifact(
      quickWorld(
        `road_${s}`,
        `terrain { size = 64u; chunk_size = 64u; streaming = true; seed = 4; } region plateau { landform = continent; at = (0, 0); radius = 120; elevation = 12; climate = temperate; blend = 0; } road main_rd { from = (-20, 0); to = (20, 0); width = 6; max_slope = 0.3; surface = ${s}; }`,
      ),
      0,
      0,
    ).glbBytes;
  assert.notEqual(sha256(surf('dirt')), sha256(surf('sand')), 'dirt vs sand road surfaces');
  const basin = (id: string, sz: number) =>
    quickWorld(
      id,
      `terrain { size = ${sz}u; chunk_size = ${sz}u; sea_level = 0; ocean_floor = -24; seed = 3; } region shoal { landform = basin; at = (0, 0); radius = 12; elevation = -16; climate = temperate; }`,
    );
  const oceanWorld = basin('deep_sea', 64);
  const [c0, oceanHorizon] = [
    buildWorldChunkArtifact(oceanWorld, 0, 0),
    buildWorldHorizonGlb(oceanWorld),
  ];
  const oceanManifest = buildWorldManifestJson(oceanWorld, [c0.meta], false, []);
  await assertValidGlb(oceanHorizon, 'ocean_horizon', { allowWarnings: false });
  const hDoc = parseGlbJson(oceanHorizon);
  assert.ok(
    hDoc.meshes[0]!.primitives.length === 1 &&
      (hDoc.accessors[hDoc.meshes[0]!.primitives[0]!.attributes.POSITION!]!.max?.[1] ?? -99) >= 0,
  );

  // Verify [LOD0, LOD1, LOD2] are direct children of root node without MSFT_lod
  const c0Doc = parseGlbJson(c0.glbBytes);
  assert.ok(!c0Doc.extensionsUsed?.includes('MSFT_lod'));
  const rc0 = (c0Doc.nodes[0]!.children ?? []).map((idx) => c0Doc.nodes[idx]!);
  assert.deepEqual(
    rc0.filter((n) => n.extras?.ashfoxTier !== undefined).map((n) => n.name),
    ['c_0_0_LOD0', 'c_0_0_LOD1', 'c_0_0_LOD2'],
  );
  assert.ok(
    rc0
      .filter((n) => n.extras?.ashfoxTier === undefined)
      .every((n) => n.name === 'c_0_0_LOD0_flora'),
  );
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
  assert.deepEqual(tones(undefined, [4, 5]), { n: 12, seen: ['unlit', 'unlit'] });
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
    [plain!.windows.indices.length, plain!.windowTones?.unlit?.indices.length],
    [0, 72],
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
  assert.deepEqual(
    pos([mixed!.windows, mixed!.windowTones!.cool!]),
    pos([plain!.windowTones!.unlit!]),
  );
  const winMats = (ws?: WindowStyle) =>
    (parseGlbJson(buildWorldChunkArtifact(trimWorld(ws, [4, 5]), 0, 0).glbBytes).materials ?? [])
      .filter((m) => m.name?.startsWith('world_window_'))
      .map((m) => `${m.name}:${Boolean(m.extras?.ashfoxWindowGlow)}`);
  assert.deepEqual(
    [winMats(style), winMats()],
    [
      ['world_window_glass:true', 'world_window_glass_cool:true'],
      ['world_window_glass_unlit:false'],
    ],
  );

  // Voxel GI meta, AGIB round-trip, malformed rejection, decoder contract & slot accounting.
  const span96World = basin('span_96', 96);
  const span96Chunk = prepareWorldChunk(span96World, 0, 0);
  const span96Manifest = buildWorldManifestJson(span96World, [span96Chunk.meta], false, []);
  const d0 = decodeVoxelGiPayload(c0.giBinBytes, { cx: 0, cz: 0 });
  for (const [chunk, manifestJson, chunkSpan, expectedScale, expectedStep] of [
    [c0, oceanManifest, 64, 8, 1],
    [span96Chunk, span96Manifest, 96, 12, 1],
  ] as const) {
    const giPath = worldChunkFile(chunk.cx, chunk.cz, 'gi');
    const decoded = decodeVoxelGiPayload(chunk.giBinBytes, { cx: chunk.cx, cz: chunk.cz });
    const parsedGi = JSON.parse(chunk.metaJson).voxelGi;
    assert.deepEqual(
      [validateVoxelGiChunkMeta(chunk.meta.voxelGi!), validateVoxelGiChunkMeta(parsedGi)],
      [null, null],
    );
    assert.deepEqual(
      [chunk.giBinPath, chunk.meta.giBinPath, chunk.meta.giBrickCount],
      [giPath, giPath, decoded.length],
    );
    assert.deepEqual(
      [
        chunk.meta.voxelGi!.cellScaleM,
        parsedGi.cellScaleM,
        JSON.parse(manifestJson).heightBin.spacing,
      ],
      [expectedScale, expectedScale, expectedStep],
    );
    assert.ok(decoded.every((b) => b.cellScaleM === expectedScale));
    assert.ok(
      Math.abs(VOXEL_GI_BRICK_CORE * chunk.meta.voxelGi!.cellScaleM - chunkSpan) < 1e-6 &&
        Math.abs(VOXEL_GI_BRICK_CORE * parsedGi.cellScaleM - chunkSpan) < 1e-6,
    );
  }
  assert.ok(validateVoxelGiChunkMeta({ ...c0.meta.voxelGi!, cellScaleM: 0 }));
  const s = encodeVoxelGiPayload(-1, -2, [
    createVoxelGiBrick(-1, 0, -2, 1),
    createVoxelGiBrick(-1, 1, -2, 1),
  ]);
  const mut = (fn: (b: Uint8Array) => void) => ((c) => (fn(c), c))(s.slice());
  const bad = [
    undefined,
    s.subarray(0, 12),
    new Uint8Array(s.length + 1),
    mut((b) => (b[0] = 0)),
    mut((b) => new DataView(b.buffer).setFloat32(24076, NaN, true)),
    mut((b) => new DataView(b.buffer).setInt32(72080, 0, true)),
  ];
  for (const x of bad) assert.throws(() => decodeVoxelGiPayload(x, { cx: -1, cz: -2 }));
  const noop = () => {};
  const gl = {
    autoClear: true,
    getRenderTarget: () => null,
    setRenderTarget: noop,
    render: noop,
    copyTextureToTexture: noop,
  };
  const mkGl = () => Object.assign(Object.create(null), gl);
  const [pass, root3, mat4] = [
    createThreeVoxelGiPass(mkGl(), 'high'),
    new THREE.Group(),
    new THREE.Matrix4(),
  ];
  const req = (giBinPath: string | undefined, bytes: Uint8Array | undefined, cx = 0, cz = 0) => {
    const b = { cx, cz, boundsMin: [0, 0, 0] as const, boundsMax: [8, 8, 8] as const };
    const p = giBinPath ? { giBinPath } : {};
    return pass.decodeChunk({
      key: `${cx}_${cz}`,
      ...b,
      root: root3,
      meta: { ...b, ...p },
      worldMatrix: mat4,
      ...p,
      readBytes: async () => bytes,
    });
  };
  assert.deepEqual(await req(undefined, undefined), []);
  await assert.rejects(() => req(c0.giBinPath, undefined));
  await assert.rejects(() => req('../x.gi.bin', c0.giBinBytes));
  const dec = await req(worldChunkFile(-1, -2, 'gi'), s, -1, -2);
  const [b0, b1] = (dec && 'bricks' in dec ? dec.bricks : []) as readonly (typeof d0)[number][];
  assert.deepEqual([b0!.cy, b1!.cy], [0, 1]);
  assert.throws(() => pass.uploadBrick({ ...b0!, shR: new Float32Array(4) }));
  const [s0, s1] = [pass.uploadBrick(b0!), pass.uploadBrick(b1!)];
  assert.ok(s0 >= 0 && s1 >= 0 && s0 !== s1 && pass.uploadBrick(b0!) === s0);
  assert.deepEqual(
    [pass.activeBrickCount(), pass.evictBrick(-1, 0, -2), pass.evictBrick(-1, 0, -2)],
    [2, true, false],
  );
  assert.deepEqual(
    [pass.getBrickSlot(-1, 0, -2), pass.evictBrick(-1, 1, -2), pass.activeBrickCount()],
    [undefined, true, 0],
  );
  assert.ok(pass.uploadBrick(b0!) >= 0 && pass.activeBrickCount() === 1);
  // #3092/#3106: exported AGIB leaf occupancy/transmittance (including zero translucency) & coarse canopies.
  const zeroFlatWorld: WorldProduct = {
    ...flatWorld,
    surfaces: flatWorld.surfaces.map((s) =>
      s.recipe.schema === 'leaf_cluster'
        ? { ...s, recipe: { ...s.recipe, value: { ...s.recipe.value, translucency: 0 } } }
        : s,
    ),
  };
  assert.ok(d0.every((b) => b.transmittance.every((v) => v === 0)));
  const { vol: fv, leaves: fl } = preparedRegion(
    flatWorld,
    finePipeline(flatWorld, 64, 1),
    -32,
    -32,
  );
  const ax = (p: number): [number, number] =>
    p === 0 ? [0, 1] : p === 9 ? [65, 66] : [1 + ((p - 1) << 3), Math.min(66, 1 + (p << 3))];
  const giByMode: (readonly [Float32Array, Float32Array, Float32Array])[] = [];
  for (const [world, fc, isZero] of [
    [flatWorld, flatChunk, false],
    [zeroFlatWorld, prepareWorldChunk(zeroFlatWorld, 0, 0), true],
  ] as const) {
    const fBricks = decodeVoxelGiPayload(fc.giBinBytes, { cx: fc.cx, cz: fc.cz });
    assert.deepEqual(
      decodeVoxelGiPayload(prepareWorldChunk({ ...world }, 0, 0).giBinBytes),
      fBricks,
    );
    const { vol: wv, leaves: wl } = isZero
      ? preparedRegion(world, finePipeline(world, 64, 1), -32, -32)
      : { vol: fv, leaves: fl };
    if (isZero) assert.deepEqual(wl!.lv.cells, fl!.lv.cells);
    const [wTbl, wSc] = [sourceTable(world), (wv.n * wv.stepM) / 8];
    const [ops, skies, leafOps]: number[][] = [[], [], []];
    let [seenL, seenS, seenE, trMax] = [0, 0, 0, 0];
    for (const b of fBricks)
      for (let z = 0; z < 10; z += 1)
        for (let x = 0; x < 10; x += 1)
          for (let y = 0; y < 10; y += 1) {
            const [y0, y1] = [
              Math.floor((b.boundsMin[1] + (y - 1) * wSc - wv.minY) / wv.stepY),
              Math.ceil((b.boundsMin[1] + y * wSc - wv.minY) / wv.stepY),
            ];
            if (y0 < 0 || y1 > wv.height) continue;
            const [[x0, x1], [z0, z1], bi] = [ax(x), ax(z), voxelGiCellIndex(x, y, z)];
            let [tot, op, tr, sky, hasL, hasS] = [0, 0, 0, 0, 0, 0];
            for (let vz = z0; vz < z1; vz += 1)
              for (let vx = x0; vx < x1; vx += 1)
                for (let vy = y0; vy < y1; vy += 1) {
                  const vi = (vz * wv.stride + vx) * wv.height + vy;
                  [tot, sky] = [tot + 1, sky + wv.skyLight[vi]! / 255];
                  if (wv.layers[vi]! > 0) [op, seenS, hasS] = [op + 1, 1, 1];
                  else {
                    const lc = wl!.lv.cells[leafVoxelIndex(wl!.lv, vx, vy, vz)]!;
                    if (lc > 0) {
                      const r = wTbl.records[wTbl.leaves.slots[lc - 1]!]?.recipe;
                      const t = r && 'translucency' in r.value ? r.value.translucency : 0;
                      [op, tr, seenL, hasL] = [op + 0.65, tr + t, 1, 1];
                    } else seenE = 1;
                  }
                }
            trMax = Math.max(trMax, b.transmittance[bi]!);
            ops.push(b.opacity[bi]!);
            skies.push(b.skyVisibility[bi]!);
            if (hasL && !hasS) leafOps.push(b.opacity[bi]!);
            assert.ok(
              Math.abs(b.opacity[bi]! - op / tot) < 1e-5 &&
                Math.abs(b.transmittance[bi]! - tr / tot) < 1e-5 &&
                Math.abs(b.skyVisibility[bi]! - sky / tot) < 1e-5,
            );
          }
    assert.ok(seenL && seenS && seenE && (isZero ? trMax === 0 : trMax > 0));
    assert.ok(leafOps.length > 0 && leafOps.every((v) => v > 0));
    giByMode.push([Float32Array.from(ops), Float32Array.from(skies), Float32Array.from(leafOps)]);
  }
  assert.deepEqual(giByMode[1], giByMode[0]);
  for (const f of [1, 2, 4]) {
    const [nf, base] = [16 * f, { originX: 0, originZ: 0, minY: 0, stepM: f, stepY: f }];
    const [cN, lN] = [18 * 18 * 16, (nf + 2) ** 2 * nf];
    const [layers, skyLight] = [new Uint16Array(cN), new Uint8Array(cN).fill(255)];
    const [cells, baseY] = [new Uint16Array(lN), new Int16Array(lN)];
    const cv = { ...fv, ...base, n: 16, stride: 18, height: 16, layers, skyLight };
    const lv = {
      ...fl!.lv,
      ...base,
      stepM: 1,
      stepY: 1,
      n: nf,
      stride: nf + 2,
      height: nf,
      cells,
      baseY,
      count: 0,
    };
    assert.equal(emitWorldLeafBlocks(oceanWorld, cv, lv, f, undefined), null);
    const put = (cx: number, ly: number, cz: number, e = 0) => {
      for (let dz = 0; dz < f; dz += 1)
        for (let dx = 0; dx < (e ? 1 : f); dx += 1)
          for (let dy = 0; dy < f; dy += 1)
            cells[leafVoxelIndex(lv, cx * f + dx + 1, ly * f + dy, cz * f + dz + 1)] =
              ((lv.count += 1), 1);
    };
    for (let z = 11; z < 14; z += 1)
      for (let x = 11; x < 14; x += 1) for (let y = 10; y < 13; y += 1) put(x, y, z);
    put(15, 10, 11);
    put(16, 10, 11, 1);
    const m = emitWorldLeafBlocks(oceanWorld, cv, lv, f, undefined)!;
    assert.deepEqual(emitWorldLeafBlocks(oceanWorld, cv, lv, f, undefined), m);
    let [maxX, tilted, seam] = [-Infinity, 0, 0];
    for (let i = 0; i < m.normals.length; i += 3) {
      maxX = Math.max(maxX, m.positions[i]!);
      const ns = m.normals;
      if (Math.abs(ns[i]!) + Math.abs(ns[i + 1]!) + Math.abs(ns[i + 2]!) > 1.01) tilted += 1;
      if (m.positions[i] === nf && ns[i]! > 0.5) seam += 1;
    }
    assert.deepEqual([maxX, tilted > 0, seam], [nf, true, f === 1 ? 4 : 0]);
  }
  pass.dispose();
  pass.dispose();
  assert.equal(pass.uploadBrick(b1!), -1);
  // #3119: exchange and evict voxel GI borders across X, Y (including cy=-1..0) and Z.
  const [fA, fB, keep] = [0, 2, 20].map((o) =>
    [1, 5, 9].map((c) => [c + o, c + o + 1, c + o + 2, c + o + 3]),
  ) as [number[][], number[][], number[][]];
  const blended = fA.map((r, k) => r.map((v, i) => 0.5 * (v + fB[k]![i]!)));
  const zero = [0, 0, 0, 0];
  const axes = [
    [[0, 0, 0], [1, 0, 0], (c: number) => voxelGiCellIndex(c, 2, 3)],
    [[0, -1, 0], [0, 0, 0], (c: number) => voxelGiCellIndex(2, c, 3)],
    [[0, 0, 0], [0, 0, 1], (c: number) => voxelGiCellIndex(2, 3, c)],
  ] as const;
  for (const [lo, hi, cell] of axes) {
    for (const end of [0, 1] as const) {
      const pool = new VoxelGiBrickPool();
      const [a, b] = [lo, hi].map((p) => createVoxelGiBrick(p[0], p[1], p[2], 1)) as [
        ReturnType<typeof createVoxelGiBrick>,
        ReturnType<typeof createVoxelGiBrick>,
      ];
      pool.set(a);
      pool.set(b);
      pool.step('high', [0, 1, 0], [0, 0, 0], 0);
      assert.equal(pool.pendingDirtyCount(), 0);
      const far = voxelGiCellIndex(4, 4, 4);
      const sh = (k: typeof a, i: number) =>
        [k.shR, k.shG, k.shB].map((buf) => [...buf.subarray(i * 4, i * 4 + 4)]);
      [a.shR, a.shG, a.shB].forEach((buf, k) => {
        buf.set(fA[k]!, cell(VOXEL_GI_BRICK_CORE) * 4);
        buf.set(keep[k]!, far * 4);
      });
      [b.shR, b.shG, b.shB].forEach((buf, k) => {
        buf.set(fB[k]!, cell(1) * 4);
        buf.set(keep[k]!, far * 4);
      });
      exchangeBrickBorders(pool.bricks);
      assert.deepEqual(
        [sh(a, cell(9)), sh(b, cell(0)), sh(a, cell(8)), sh(b, cell(1))],
        [fB, fA, blended, blended],
      );
      const [drop, surv, halo, seam] = end ? [hi, a, 9, 8] : [lo, b, 0, 1];
      assert.deepEqual(
        [pool.evict(drop[0], drop[1], drop[2]), pool.pendingDirtyCount(), surv.dirty],
        [true, 1, true],
      );
      assert.deepEqual(
        [sh(surv, cell(halo)), sh(surv, cell(seam)), sh(surv, far)],
        [[zero, zero, zero], blended, keep],
      );
      pool.dispose();
    }
  }
  assert.ok(pass.getVolumeDiagnostics().byteCeiling === VOXEL_GI_VOL_BYTE_CEILING);

  // R3 (#3275): 1 m ARAY export, codec, CPU oracle, residency & WebGL2 DDA parity + sampler <= 16.
  const rDec = decodeVoxelRayPayload(c0.rayBinBytes, { cx: 0, cz: 0 });
  assert.deepEqual(
    [c0.meta.rayBrickCount, c0.rayBinPath],
    [rDec.bricks.length, 'chunks/c_0_0.ray.bin'],
  );
  const rBy = c0.rayBinBytes!;
  for (const b of [undefined, rBy.subarray(0, 8), new Uint8Array(rBy.length + 1)])
    assert.throws(() => decodeVoxelRayPayload(b, { cx: 0, cz: 0 }));
  const [brickA, brickB] = [createVoxelRayBrick(-1, 0, 0), createVoxelRayBrick(0, 0, 0)];
  brickA.albedoOcc.set([220, 40, 20, 255], voxelRayCellIndex(7, 1, 1) * 4);
  brickB.albedoOcc.set([20, 80, 230, 255], voxelRayCellIndex(2, 1, 1) * 4);
  const encR = encodeVoxelRayPayload(0, 0, 0, 0, [brickA, brickB]);
  assert.equal(decodeVoxelRayPayload(encR, { cx: 0, cz: 0 }).bricks.length, 2);
  const byX = new Map<number, typeof brickA | 'empty'>([
    [-1, brickA],
    [0, brickB],
    [1, 'empty'],
  ]);
  const brMap = {
    getBrick: (x: number, y: number, z: number) => (y || z ? 'missing' : (byX.get(x) ?? 'missing')),
  };
  const tr = (x: number, m = 10) => traceVoxelDdaCpu(brMap, [x, 1.5, 1.5], [1, 0, 0], m, 32, 0.02);
  const [hNeg, hCross, hBias, hEmpty, hMiss] = [
    tr(-3.5),
    tr(0.25),
    tr(-0.01),
    tr(8.5, 5),
    tr(14.5),
  ];
  assert.deepEqual([hBias.status, hBias.cell], [2, [2, 1, 1]]);
  assert.deepEqual([hNeg.status, hNeg.cell, hNeg.normal], [2, [-1, 1, 1], [-1, 0, 0]]);
  assert.deepEqual([hCross.status, hCross.cell, hCross.normal], [2, [2, 1, 1], [-1, 0, 0]]);
  assert.deepEqual([hEmpty.status, hMiss.status], [1, 0]);
  const rPass = createThreeVoxelGiPass(mkGl(), 'high');
  const rayC = { cx: 0, cz: 0, minBy: 0, maxBy: 0, bricks: [brickB] },
    rd = () => rPass.getRayDiagnostics?.();
  assert.equal(rPass.commitRayChunk?.('c0', rayC, 64, 0, 0), 1);
  assert.ok(rd()?.activeBricks === 1 && (rd()?.emptyBricks ?? 0) > 0);
  assert.deepEqual([rPass.unloadRayChunk?.('c0'), rd()?.activeBricks], [true, 0]);
  assert.equal(rPass.commitRayChunk?.('c0', rayC, 64, 0, 0), 1);
  // R3 round-2 fixes: fallback 3D texture reset & non-mobile tier switches replay ray bricks.
  const fb3 = createEmptyRay3DTex();
  const rScene = new THREE.Scene();
  const rayDst: Record<string, THREE.IUniform> = { ...createVoxelRayUniforms(fb3) };
  const rb = { cx: 0, cz: 0, boundsMin: [0, 0, 0] as const, boundsMax: [8, 8, 8] as const };
  const rp = 'chunks/c_0_0.ray.bin';
  const rayChunk = {
    key: '0_0',
    ...rb,
    root: root3,
    meta: { ...rb, rayBinPath: rp },
    worldMatrix: mat4,
    rayBinPath: rp,
    readBytes: async () => encodeVoxelRayPayload(0, 0, 0, 0, [brickB]),
  };
  const rCtrl = createPhase2FrameController({
    root: root3,
    tier: 'high',
    getResidentChunks: () => [rayChunk],
  });
  rCtrl.registerVoxelGi(rPass);
  await rCtrl.whenGiSettled(rScene);
  syncRayTraceUniforms(rayDst, rCtrl.rayUniforms, fb3);
  assert.deepEqual(
    [rayDst.uAshfoxRayReady!.value, rayDst.uAshfoxRayIndirection3D!.value],
    [1, rCtrl.rayUniforms.uAshfoxRayIndirection3D.value],
  );
  const ru = rCtrl.rayUniforms;
  for (const inactive of [undefined, { ...ru, uAshfoxRayReady: { value: 0 } }]) {
    syncRayTraceUniforms(rayDst, inactive, fb3);
    const d = rayDst;
    const eq = [d.uAshfoxRayReady!.value, d.uAshfoxAreaLightCount!.value];
    const ts = [d.uAshfoxRayIndirection3D!.value, d.uAshfoxRayGeom3D!.value];
    assert.deepEqual([...eq, ...ts, d.uAshfoxRayEmissive3D!.value], [0, 0, fb3, fb3, fb3]);
  }
  const uq = () => [
    rCtrl.rayUniforms.uAshfoxRayIndirection3D.value,
    rCtrl.rayUniforms.uAshfoxRayGeom3D.value,
    rCtrl.rayUniforms.uAshfoxRayEmissive3D.value,
  ];
  for (const [nextTier, expectReady] of [
    ['ultra', 1],
    ['balanced', 1],
    ['mobile', 0],
    ['high', 1],
  ] as const) {
    const prev = uq();
    rCtrl.setTier(nextTier);
    await rCtrl.whenGiSettled(rScene);
    const next = uq();
    assert.equal(
      rCtrl.rayUniforms.uAshfoxRayReady.value,
      expectReady,
      `tier=${nextTier} ray ready`,
    );
    assert.ok(
      next.every((v, i) => v !== prev[i]),
      `tier=${nextTier} textures replaced`,
    );
    if (expectReady === 1) assert.deepEqual([rd()?.tier, rd()?.activeBricks], [nextTier, 1]);
  }
  rCtrl.dispose();
  // #3313: per-tier budget, aggregate frame writes, recovery, overflow & lifecycle edges.
  const mkB = (n: number, ox = 0) =>
    Array.from({ length: n }, (_, i) => {
      const b = createVoxelRayBrick(ox + (i % 8), i >> 6, (i >> 3) & 7);
      return (b.albedoOcc.set([200, 100, 50, 255], voxelRayCellIndex(0, 0, 0) * 4), b);
    });
  for (const tier of ['balanced', 'high', 'ultra'] as const) {
    const cap = VOXEL_RAY_TIERS[tier].dirtyBricksPerFrame;
    const g = new VoxelRayGridResidency(tier, VOXEL_RAY_TIERS[tier]);
    const n0 = g.commitChunk('c0', { cx: 0, cz: 0, minBy: 0, maxBy: 1, bricks: mkB(65) }, 64, 0, 0);
    while (g.flush() > 0) assert.ok(g.getDiagnostics().lastFrameWrites <= cap);
    const d = g.getDiagnostics();
    assert.deepEqual(
      [n0, d.activeBricks, d.emptyBricks, d.pendingBricks, d.peakDirtyBatch],
      [cap, 65, 63, 0, cap],
    );
    g.dispose();
  }
  const aggPass = createThreeVoxelGiPass(mkGl(), 'balanced');
  const aggCtrl = createPhase2FrameController({ root: root3, tier: 'balanced' });
  aggCtrl.registerVoxelGi(aggPass);
  const rc = (cx: number, readBytes: () => Promise<Uint8Array>) => {
    const p = worldChunkFile(cx, 0, 'ray');
    const b = {
      cx,
      cz: 0,
      boundsMin: [cx * 64, 0, 0] as const,
      boundsMax: [cx * 64 + 64, 64, 64] as const,
    };
    return {
      key: `${cx}_0`,
      ...b,
      root: root3,
      meta: { ...b, rayBinPath: p },
      worldMatrix: mat4,
      rayBinPath: p,
      readBytes,
    };
  };
  const enc = (cx: number, my: number, bs: ReturnType<typeof mkB>) =>
    encodeVoxelRayPayload(cx, 0, 0, my, bs);
  const gd = () => aggPass.getRayDiagnostics!();
  let staleRes!: (v: Uint8Array) => void;
  aggCtrl.onChunkCommit(rc(0, () => new Promise<Uint8Array>((r) => (staleRes = r))));
  aggCtrl.onChunkUnload('0_0');
  staleRes(enc(0, 0, mkB(2)));
  await new Promise((r) => setTimeout(r, 0));
  aggCtrl.syncGi(rScene);
  assert.equal(gd().activeBricks, 0);
  aggCtrl.onChunkCommit(rc(0, async () => enc(0, 0, mkB(10))));
  aggCtrl.onChunkCommit(rc(1, async () => enc(1, 0, mkB(12, 8))));
  await new Promise((r) => setTimeout(r, 0));
  aggCtrl.syncGi(rScene);
  assert.deepEqual([gd().activeBricks, gd().pendingBricks, gd().peakDirtyBatch], [16, 6, 16]);
  aggCtrl.onChunkUnload('1_0');
  aggCtrl.syncGi(rScene);
  assert.deepEqual([gd().activeBricks, gd().pendingBricks], [10, 0]);
  aggCtrl.onChunkCommit(rc(0, async () => enc(0, 7, mkB(512))));
  aggCtrl.onChunkCommit(rc(1, async () => enc(1, 0, mkB(1, 8))));
  await aggCtrl.whenGiSettled(rScene);
  assert.deepEqual([gd().activeBricks, gd().pendingBricks, gd().peakDirtyBatch], [512, 1, 16]);
  aggCtrl.onChunkUnload('0_0');
  await aggCtrl.whenGiSettled(rScene);
  assert.deepEqual([gd().activeBricks, gd().pendingBricks], [1, 0]);
  aggCtrl.dispose();
  // #3327: recenter live ray window on unload across histories, negative coords, overflow & tracker.
  const mkC = (cx: number) => {
    const b = createVoxelRayBrick(cx * 8 + 7, 0, 0);
    return (b.albedoOcc.set([240, 20, 50, 255], 0), { cx, cz: 0, minBy: 0, maxBy: 0, bricks: [b] });
  };
  const checkWin = (g: VoxelRayGridResidency, live: readonly number[]) => {
    const u = createVoxelRayUniforms(g.indirectionTex);
    g.syncUniforms(u);
    const { value: o } = u.uAshfoxRayOriginBrick;
    const [sz, pb] = [u.uAshfoxRayIndirSize.value, u.uAshfoxRayPoolBricks.value];
    let [occ, emp, stale] = [0, 0, 0];
    const map = new Uint8Array(sz.x * sz.y * sz.z);
    for (let i = 0, n = map.length; i < n; i += 1) {
      const [x, y, z] = [i % sz.x, Math.floor(i / sz.x) % sz.y, Math.floor(i / (sz.x * sz.y))];
      const [bx, by, bz, a] = [x + o.x, y + o.y, z + o.z, g.indirectionData[i * 4 + 3]!];
      const inL = by === 0 && bz >= 0 && bz <= 7 && live.some((c) => bx >= c * 8 && bx < c * 8 + 8);
      const isO = inL && live.some((c) => bx === c * 8 + 7 && bz === 0);
      map[i] = a;
      if (a === 255 && isO) {
        const s = g.indirectionData[i * 4]! + g.indirectionData[i * 4 + 1]! * 256;
        const off =
          ((Math.floor(s / (pb.x * pb.y)) * pb.y + (Math.floor(s / pb.x) % pb.y)) * 64 * pb.x +
            (s % pb.x) * 8) *
          4;
        assert.deepEqual([...g.geomData.subarray(off, off + 4)], [240, 20, 50, 255]);
        occ += 1;
      } else if (a === 128 && inL && !isO) emp += 1;
      else if (a !== 0) stale += 1;
    }
    return { ox: o.x, occ, emp, stale, map };
  };
  const runC = (g: VoxelRayGridResidency, cs: readonly number[]) =>
    cs.forEach((c) => (g.commitChunk(`${c}_0`, mkC(c), 64, c * 64, 0), g.flush()));
  const mkG = () => new VoxelRayGridResidency('balanced', VOXEL_RAY_TIERS.balanced);
  for (const [load, drop, live] of [
    [[0, 2], 0, [2]],
    [[2, 0], 2, [0]],
    [[-2, 0], -2, [0]],
    [[0, -2], 0, [-2]],
    [[0, 2, 3], 3, [0, 2]],
  ] as const) {
    const [g, ref] = [mkG(), mkG()];
    (runC(g, load), g.unloadChunk(`${drop}_0`), g.markRestored(), g.flush(), runC(ref, live));
    assert.deepEqual(checkWin(g, live), checkWin(ref, live), `load=${load} drop=${drop}`);
    (g.dispose(), ref.dispose());
  }
  const wg = mkG();
  let fills = 0;
  const oFill = wg.indirectionData.fill.bind(wg.indirectionData);
  wg.indirectionData.fill = (...a: Parameters<Uint8Array['fill']>) => ((fills += 1), oFill(...a));
  (runC(wg, [0]), (fills = 0), runC(wg, [0]), assert.equal(fills, 0, 'single-owner replace'));
  (runC(wg, [1]), (fills = 0), wg.unloadChunk('0_0'), runC(wg, [1]));
  (assert.equal(fills, 0, 'in-window unload/replace'), runC(wg, [2]), (fills = 0), runC(wg, [2]));
  (assert.equal(fills, 0, 'out-of-window replace'), wg.dispose());
  const trPass = createThreeVoxelGiPass(mkGl(), 'balanced');
  const trCtrl = createPhase2FrameController({ root: root3, tier: 'balanced' });
  trCtrl.registerVoxelGi(trPass);
  for (const c of [0, 2])
    trCtrl.onChunkCommit(rc(c, async () => encodeVoxelRayPayload(c, 0, 0, 0, mkC(c).bricks)));
  await trCtrl.whenGiSettled(rScene);
  const vPre = trCtrl.rayUniforms.uAshfoxRayIndirection3D.value.version;
  (trCtrl.onChunkUnload('0_0'), trPass.markRayRestored?.(), trCtrl.syncGi(rScene));
  const tu = trCtrl.rayUniforms;
  const tp = [tu.uAshfoxRayOriginBrick.value.x, trPass.getRayDiagnostics?.().activeBricks];
  assert.deepEqual([...tp, tu.uAshfoxRayIndirection3D.value.version > vPre], [12, 1, true]);
  (trCtrl.dispose(), trPass.dispose(), aggPass.dispose(), fb3.dispose(), rPass.dispose());
  assert.equal(rPass.commitRayChunk?.('c0', rayC, 64, 0, 0), 0);
  const ddaGlsl = (await import('node:fs')).readFileSync(
    'packages/library/sdk/three/adapters/v185/shaders/voxelDda.glsl',
    'utf8',
  );
  const glCheck = await runBrowserModule<
    {
      readonly hits: readonly number[][];
      readonly recHit: readonly number[];
      readonly survHit: readonly number[];
      readonly glErr: number;
      readonly waterSamplers: number;
      readonly waterTexDelta: number;
    },
    { readonly ddaGlsl: string }
  >(
    `
    import * as THREE from 'three';
    import { createAshfoxWaterMaterial } from './packages/library/sdk/three/adapters/v185';
    import { VoxelRayGridResidency } from './packages/library/sdk/three/core/voxelGi/rayGrid';
    import { createVoxelRayUniforms } from './packages/library/sdk/three/core/temporalCamera/frame/contracts';
    import { VOXEL_RAY_TIERS, createVoxelRayBrick, voxelRayCellIndex } from './packages/library/sdk/spec/voxelGi';
    ${THREE_TEST_PRELUDE}
    export function run(p: { ddaGlsl: string }) {
      const r = new THREE.WebGLRenderer({ canvas: document.createElement('canvas'), antialias: false });
      r.setSize(4, 1, false); failOnShaderError(r); const gl = r.getContext() as WebGL2RenderingContext;
      const g = new VoxelRayGridResidency('high', VOXEL_RAY_TIERS.high);
      const a = createVoxelRayBrick(-1, 0, 0), b = createVoxelRayBrick(0, 0, 0);
      a.albedoOcc.set([255, 0, 0, 255], voxelRayCellIndex(7, 1, 1) * 4);
      b.albedoOcc.set([0, 0, 255, 255], voxelRayCellIndex(2, 1, 1) * 4);
      g.commitChunk('cn', { cx: -1, cz: 0, minBy: 0, maxBy: 0, bricks: [a] }, 8, -8, 0);
      g.commitChunk('cp', { cx: 0, cz: 0, minBy: 0, maxBy: 0, bricks: [b] }, 8, 0, 0);
      const u = createVoxelRayUniforms(g.indirectionTex); g.syncUniforms(u);
      const mat = new THREE.ShaderMaterial({
        glslVersion: THREE.GLSL3, uniforms: u as any,
        vertexShader: 'void main(){gl_Position=vec4(position.xy,0.0,1.0);}',
        fragmentShader: p.ddaGlsl + ' out vec4 o; void main(){ int x=int(gl_FragCoord.x); vec3 alb,em,n; float d; int st=0; if(x==0) st=ashfoxTraceVoxelDda(vec3(-3.5,1.5,1.5),vec3(1,0,0),10.0,0.02,alb,em,n,d); else if(x==1) st=ashfoxTraceVoxelDda(vec3(-0.01,1.5,1.5),vec3(1,0,0),10.0,0.02,alb,em,n,d); else if(x==2) st=ashfoxTraceVoxelDda(vec3(14.5,1.5,1.5),vec3(1,0,0),10.0,0.02,alb,em,n,d); else { float sv=ashfoxTraceAreaShadowDda(vec3(0.5,1.5,1.5),vec3(1,0,0),vec3(4.5,1.5,1.5),0.3,4,0.0); o=vec4(sv,0.0,0.0,1.0); return; } o=vec4(float(st)/4.0,alb.r,alb.b,clamp(d/16.0,0.0,1.0)); }',
      });
      const rt = new THREE.WebGLRenderTarget(4, 1); const sc = new THREE.Scene(); const cam = new THREE.OrthographicCamera(-1,1,1,-1,0,1);
      sc.add(new THREE.Mesh(new THREE.PlaneGeometry(2,2), mat)); r.setRenderTarget(rt); r.render(sc, cam);
      const px = new Uint8Array(16); r.readRenderTargetPixels(rt, 0, 0, 4, 1, px);
      const texBeforeWm = r.info.memory.textures;
      const wm = createAshfoxWaterMaterial(new Set());
      const ws = new THREE.Scene(); ws.add(new THREE.Mesh(new THREE.PlaneGeometry(4,4), wm)); r.render(ws, cam);
      const prog = (r.properties.get(wm) as any)?.currentProgram?.program;
      const stypes = [gl.SAMPLER_2D, gl.SAMPLER_3D, gl.SAMPLER_2D_SHADOW, gl.SAMPLER_CUBE, gl.SAMPLER_2D_ARRAY];
      let wCount = 0; for (let i=0,n=gl.getProgramParameter(prog, gl.ACTIVE_UNIFORMS); i<n; i++){ const inf=gl.getActiveUniform(prog,i); if(inf&&stypes.includes(inf.type)) wCount+=inf.size; }
      const hits = [0,1,2,3].map((i) => [px[i*4]!, px[i*4+1]!, px[i*4+2]!, px[i*4+3]!]);
      const sg = new VoxelRayGridResidency('balanced', VOXEL_RAY_TIERS.balanced);
      const mkF = (n: number, ox: number) => Array.from({ length: n }, (_, i) => createVoxelRayBrick(ox + (i % 8), i >> 6, (i >> 3) & 7));
      sg.commitChunk('f', { cx: 0, cz: 0, minBy: 0, maxBy: 7, bricks: mkF(512, 0) }, 64, 0, 0);
      while (sg.flush() > 0) {}
      const rb = createVoxelRayBrick(8, 0, 0); rb.albedoOcc.set([20, 240, 60, 255], voxelRayCellIndex(2, 1, 1) * 4);
      const c1n = sg.commitChunk('adj', { cx: 1, cz: 0, minBy: 0, maxBy: 0, bricks: [rb] }, 64, 64, 0);
      const pre = [c1n, sg.flush(), sg.getDiagnostics().pendingBricks, sg.indirectionData[2083]!];
      sg.commitChunk('ov', { cx: 2, cz: 0, minBy: 0, maxBy: 7, bricks: mkF(520, 16) }, 64, 128, 0);
      const ovd = [sg.getDiagnostics().droppedPendingBricks, sg.getDiagnostics().pendingBytes];
      sg.unloadChunk('f'); sg.unloadChunk('ov');
      const v0 = [sg.indirectionTex.version, sg.geomTex.version, sg.emissiveTex.version]; sg.markRestored();
      const rv = sg.indirectionTex.version > v0[0]! && sg.geomTex.version > v0[1]! && sg.emissiveTex.version > v0[2]!;
      const post = [sg.getDiagnostics().activeBricks, sg.flush(), sg.getDiagnostics().activeBricks, sg.getDiagnostics().emptyBricks];
      sg.syncUniforms(u);
      const rm = new THREE.ShaderMaterial({
        glslVersion: THREE.GLSL3, uniforms: u as any,
        vertexShader: 'void main(){gl_Position=vec4(position.xy,0.0,1.0);}',
        fragmentShader: p.ddaGlsl + ' out vec4 o; void main(){ vec3 alb,em,n; float d; int st=ashfoxTraceVoxelDda(vec3(64.5,1.5,1.5),vec3(1,0,0),8.0,0.02,alb,em,n,d); o=vec4(float(st)/4.0,alb.g,alb.r,1.0); }',
      });
      const rsc = new THREE.Scene(); rsc.add(new THREE.Mesh(new THREE.PlaneGeometry(2,2), rm));
      r.setRenderTarget(rt); r.render(rsc, cam); const rpx = new Uint8Array(4); r.readRenderTargetPixels(rt, 0, 0, 1, 1, rpx);
      const recHit = [rpx[0]!, rpx[1]!, rpx[2]!, ...pre, ...ovd, rv ? 1 : 0, ...post];
      const texB = r.info.memory.textures;
      const runSurv = (ctrl: boolean) => {
        const tg = new VoxelRayGridResidency('balanced', VOXEL_RAY_TIERS.balanced);
        const mkS = (cx: number) => {
          const br = createVoxelRayBrick(cx * 8 + 7, 0, 0);
          br.albedoOcc.set([240, 20, 50, 255], voxelRayCellIndex(0, 0, 0) * 4);
          return { cx, cz: 0, minBy: 0, maxBy: 0, bricks: [br] };
        };
        if (!ctrl) (tg.commitChunk('0_0', mkS(0), 64, 0, 0), tg.flush());
        (tg.commitChunk('2_0', mkS(2), 64, 128, 0), tg.flush());
        if (!ctrl) (tg.unloadChunk('0_0'), tg.markRestored(), tg.flush());
        tg.syncUniforms(u);
        const sm = rm.clone(); sm.uniforms = u as any;
        sm.fragmentShader = p.ddaGlsl + ' out vec4 o; void main(){ vec3 a,e,n; float d; int s=ashfoxTraceVoxelDda(vec3(180.5,0.5,0.5),vec3(1,0,0),8.0,0.02,a,e,n,d); o=vec4(float(s)/4.0,a.r,a.g,a.b); }';
        (rsc.children[0] as THREE.Mesh).material = sm;
        r.setRenderTarget(rt); r.render(rsc, cam); const spx = new Uint8Array(4); r.readRenderTargetPixels(rt, 0, 0, 1, 1, spx);
        (sm.dispose(), tg.dispose()); return [...spx];
      };
      const survHit = [...runSurv(false), ...runSurv(true), r.info.memory.textures - texB];
      rm.dispose(); sg.dispose();
      wm.dispose(); const waterTexDelta = r.info.memory.textures - texBeforeWm;
      mat.dispose(); rt.dispose(); g.dispose(); const err = gl.getError(); r.dispose();
      return { hits, recHit, survHit, glErr: err, waterSamplers: wCount, waterTexDelta };
    }`,
    { ddaGlsl },
  );
  assert.deepEqual(
    [glCheck.glErr, glCheck.waterTexDelta, glCheck.hits[2]![0], glCheck.survHit[8]],
    [0, 0, 0, 0],
  );
  assert.ok(glCheck.waterSamplers <= 16, `water samplers=${glCheck.waterSamplers}`);
  assert.ok(glCheck.hits[0]![0]! > 110 && glCheck.hits[0]![1]! > 200, 'neg brick red hit');
  assert.ok(glCheck.hits[1]![0]! > 110 && glCheck.hits[1]![2]! > 200, 'cross-chunk blue hit');
  assert.ok(
    glCheck.hits[3]![0]! < 10 && glCheck.recHit[0]! > 110 && glCheck.recHit[1]! > 200,
    'shadow/rec',
  );
  assert.deepEqual(glCheck.recHit.slice(3), [0, 0, 1, 0, 9, 512 * 4096, 1, 0, 1, 1, 63]);
  assert.ok(glCheck.survHit[0]! > 110 && glCheck.survHit[1]! > 200, 'surviving brick hit');
  assert.deepEqual(glCheck.survHit.slice(0, 4), glCheck.survHit.slice(4, 8), 'matches control');
};

registerTest(runTests());
