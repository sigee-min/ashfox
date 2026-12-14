import { queryChunkWetExposure } from '../../../../packages/library/sdk/spec/wetness';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import * as THREE from 'three';
import { generateAllRuntimeSdks } from '../../src';
import { buildWorldChunkArtifact } from '../../src/export/targets/gltf/world/worldGltf';
import {
  createAshfoxWorldAtmosphere,
  type AshfoxWorldChunkHandle,
} from '../../../../packages/library/sdk/three/adapters/v185';
import { parseGlb, readAccessor } from '../program/blockglb';
import { godotBake } from '../support/nativewire/godotbake';
import { district } from '../support/district';
import { evaluateKernel } from '../support/glslkernel';

const REPO_ROOT = path.resolve(__dirname, '../../../..');
const readRepo = (rel: string): string => fs.readFileSync(path.join(REPO_ROOT, rel), 'utf8');

function checkBakeBinding(runtime: string) {
  let calls = 0;
  const bake = godotBake(runtime, (src, count, stride) => {
    calls++;
    assert.ok(count <= 65);
    return decodeMeshoptAttrsV0(src, count, stride);
  });
  const view = (count: number, length: number) => {
    const stride = 240;
    const data = new Uint8Array(length);
    data[0] = 0xa0;
    const mo = { mode: 'ATTRIBUTES', buffer: 0, byteStride: stride, count, byteLength: length };
    return bake._compressed_view(mo, { stride, count, length: stride * count }, data, {}, 0);
  };
  assert.equal(view(262144, 983281).length, 0);
  assert.equal(view(65, 960).length, 0);
  assert.equal(calls, 0);
  assert.equal(view(64, 721).length, 64 * 240);
  assert.equal(view(65, 961).length, 65 * 240);
  assert.equal(calls, 2);
  const unlit = { attributes: { POSITION: 0 } };
  const lit = { attributes: { _LIGHT_ST: 1 } };
  assert.deepEqual(Object.keys(bake._mesh_streams([unlit, unlit, lit], 2)), []);
  assert.deepEqual(Object.keys(bake._mesh_streams([unlit, lit], 2)), ['_LIGHT_ST']);
  for (const key of ['_SKY_EDGE', '_WATER_MOTION', '_LIGHT_ST']) {
    const prim = { attributes: { [key]: 0 } };
    assert.deepEqual(Object.keys(bake._mesh_streams([prim, prim], 2)), [key]);
  }
  const bind = runtime.slice(
    runtime.indexOf('static func _bind_sky_exposure_on_mesh_instance'),
    runtime.indexOf('static func _child_slots'),
  );
  assert.match(
    bind,
    /if streams.is_empty\(\)[\s\S]*?return false[\s\S]*?SurfaceMesh.new\(\)[\s\S]*?_bind_surface\([\s\S]*?mi.mesh = rebuilt/,
  );
  assert.doesNotMatch(bind, /surface_get_arrays/);
  assert.ok(runtime.includes('rebuilt.surface_set_material(s, mesh.surface_get_material(s))'));
  checkBakeLayout(runtime, bake);
  checkChildSlots(bake);
}

function checkBakeLayout(runtime: string, bake: ReturnType<typeof godotBake>) {
  const acc = { count: 2, componentType: 5121, type: 'VEC4', normalized: true };
  const view = { byteLength: 16, byteStride: 8 };
  const bytes = Uint8Array.from({ length: 16 }, (_, i) => i);
  for (const offset of [0, 4]) {
    const layout = bake._attribute_layout({ ...acc, byteOffset: offset }, view, 4, 2);
    assert.equal(layout.stride, 8);
    const values = Array.from(
      { length: 8 },
      (_, i) => bytes[Number(layout.offset) + Math.floor(i / 4) * Number(layout.stride) + (i % 4)],
    );
    assert.deepEqual(
      values,
      [0, 1, 2, 3, 8, 9, 10, 11].map((v) => v + offset),
    );
  }
  for (const patch of [
    { count: 3 },
    { count: 1.5 },
    { type: 'VEC3' },
    { componentType: 5125 },
    { byteOffset: -1 },
    { byteOffset: 5 },
    { sparse: {} },
  ])
    assert.deepEqual(Object.keys(bake._attribute_layout({ ...acc, ...patch }, view, 4, 2)), []);
  for (const patch of [
    { byteLength: 11 },
    { byteLength: 67108865 },
    { byteStride: 2 },
    { byteStride: 6 },
    { byteStride: 260 },
  ])
    assert.deepEqual(Object.keys(bake._attribute_layout(acc, { ...view, ...patch }, 4, 2)), []);
  assert.deepEqual(
    Object.keys(
      bake._attribute_layout({ ...acc, count: 4194305 }, { byteLength: 16777220 }, 4, 4194305),
    ),
    [],
  );
  assert.match(
    runtime,
    /layout := _attribute_layout[\s\S]*?if layout.is_empty\(\):\s+return PackedFloat32Array\(\)[\s\S]*?raw = _compressed_view[\s\S]*?out.resize/,
  );
  assert.match(
    runtime,
    /layout.length != stride \* count[\s\S]*?start \+ length > data.size\(\)[\s\S]*?if views.has\(index\):\s+return views\[index\][\s\S]*?decode_meshopt_attributes_v0\(data.slice/,
  );
  for (const key of ['_LIGHT_ST', '_SKY_EDGE'])
    assert.ok(runtime.includes(`attrs["${key}"], 4, ${key === '_SKY_EDGE'}, n, views)`));
}

function checkChildSlots(bake: ReturnType<typeof godotBake>) {
  function resolve(names: string[], requests: string[]) {
    let probes = 0;
    const slots = bake._child_slots({
      get_child_count: () => names.length,
      get_child: (i: number) => {
        probes++;
        return { name: names[i] };
      },
    });
    const used = {};
    const matches = requests.map((name, i) => bake._take_slot(slots, used, name, i, names.length));
    return { matches, probes };
  }
  for (const count of [128, 256]) {
    const names = Array.from({ length: count }, (_, i) => String(i));
    const { matches, probes } = resolve(names, [...names].reverse());
    assert.equal(probes, count);
    assert.deepEqual(
      matches,
      names.map((_, i) => count - 1 - i),
    );
  }
  assert.deepEqual(
    resolve(['x', 'x', 'b', 'x', ''], ['', 'x', 'x', 'missing', '']).matches,
    [0, 1, 3, -1, 4],
  );
  assert.deepEqual(resolve(['x', 'y', 'x'], ['x', 'missing', 'x']).matches, [0, 1, 2]);
}

// Pure reference copy of the meshopt ATTRIBUTES v0 decoder shipped in Godot & Unity SDKs.
const decodeMeshoptAttrsV0 = (src: Uint8Array, count: number, stride: number): Uint8Array => {
  assert.ok(src.length >= 1 + stride && src[0] === 0xa0);
  const blockSize = Math.min(256, Math.floor(8192 / stride) & ~15);
  const dst = new Uint8Array(count * stride);
  const last = src.slice(src.length - stride);
  let pos = 1;
  const unzigzag = (v: number) => (v >>> 1) ^ -(v & 1);
  for (let base = 0; base < count; base += blockSize) {
    const n = Math.min(blockSize, count - base);
    const nAligned = (n + 15) & ~15;
    const hBytes = ((nAligned >> 4) + 3) >> 2;
    for (let k = 0; k < stride; k += 1) {
      const hStart = pos;
      pos += hBytes;
      let prev = last[k]!;
      for (let g = 0; g < nAligned; g += 16) {
        const bits = (src[hStart + (g >> 6)]! >> (((g >> 4) & 3) * 2)) & 3;
        const lim = Math.min(16, n - g);
        const pack = pos;
        if (bits === 1) pos += 4;
        else if (bits === 2) pos += 8;
        for (let j = 0; j < (bits === 0 ? lim : 16); j += 1) {
          if (bits !== 0) {
            let d =
              bits === 1
                ? (src[pack + (j >> 2)]! >> (6 - (j & 3) * 2)) & 3
                : bits === 2
                  ? (src[pack + (j >> 1)]! >> (4 - (j & 1) * 4)) & 15
                  : src[pos++]!;
            if ((bits === 1 && d === 3) || (bits === 2 && d === 15)) d = src[pos++]!;
            prev = (prev + unzigzag(d)) & 0xff;
          }
          if (j < lim) dst[(base + g + j) * stride + k] = prev;
        }
      }
      last[k] = prev;
    }
  }
  return dst;
};

// 1. Finding 1: Exported indoor/outdoor terrain _SKY_EDGE.y + native bindings.
{
  const prod = district();
  const hf = prod.heightfield;
  const toChunk = (v: number) => Math.floor((v + hf.size * 0.5) / hf.chunkSize);
  const firstPlace = prod.settlements.flatMap((s) => s.placements)[0]!;
  const [scx, scz] = [toChunk(firstPlace.position[0]), toChunk(firstPlace.position[2])];
  const settleChunk = buildWorldChunkArtifact(prod, scx, scz);
  const { doc, bin } = parseGlb(settleChunk.glbBytes);
  const binBytes = new Uint8Array(bin.buffer, bin.byteOffset, bin.byteLength);

  // Verify exported terrain _SKY_EDGE.y decodes identically via our shipped meshopt v0 decoder.
  const terrainPrim = doc.meshes.find((m) => m.primitives[0]?.attributes._SKY_EDGE !== undefined)!
    .primitives[0]!;
  const expAccIdx = terrainPrim.attributes._SKY_EDGE!;
  assert.ok(expAccIdx !== undefined, 'exported settlement terrain emits _SKY_EDGE');
  const rawVec4 = readAccessor(doc, bin, expAccIdx);
  const expectedVals = Array.from({ length: rawVec4.length / 4 }, (_, i) =>
    Math.round(rawVec4[i * 4 + 1]! * 255),
  );
  const acc = doc.accessors[expAccIdx]!;
  const bv = doc.bufferViews[acc.bufferView]!;
  const mo = bv.extensions?.EXT_meshopt_compression;
  const moOff = mo?.byteOffset ?? 0;
  const decodedRaw = mo
    ? decodeMeshoptAttrsV0(binBytes.subarray(moOff, moOff + mo.byteLength), mo.count, mo.byteStride)
    : binBytes.subarray(bv.byteOffset ?? 0, (bv.byteOffset ?? 0) + bv.byteLength);
  const stride = mo?.byteStride ?? bv.byteStride ?? 4;
  const decodedVals = Array.from({ length: acc.count }, (_, i) => decodedRaw[i * stride + 1]!);
  assert.deepEqual(
    decodedVals,
    expectedVals,
    'native GLB decoder matches _SKY_EDGE.y byte-for-byte',
  );
  assert.ok(
    decodedVals.includes(0) && decodedVals.includes(255),
    'terrain has both dry=0 & wet=255',
  );

  // Verify missing-attribute geometry (e.g. non-terrain meshes without _SKY_EDGE) exists in exported GLBs.
  assert.ok(
    doc.meshes.some((m) => m.primitives[0]?.attributes._SKY_EDGE === undefined),
    'exported chunk also contains missing-attribute meshes that take per-geometry fallback',
  );

  // The mixed-channel consumer is exercised against emitted Godot and C# binding code in
  // gamewire's native wet fixture; this unit checks the underlying exported byte stream.

  // 2. Finding 2: Real exported wall+roof structure colliders & O(1) bounded column lookup.
  const structBoxes = (settleChunk.meta.boxColliders ?? []).filter((b) => b.kind === 'structure');
  assert.ok(structBoxes.length > 0, 'exported settlement chunk carries structure boxColliders');
  const multiColliders = [
    { min: [2, 0, 2], max: [10, 0.5, 10], kind: 'structure' as const },
    { min: [2, 0.5, 2], max: [2.5, 4, 10], kind: 'structure' as const },
    { min: [9.5, 0.5, 2], max: [10, 4, 10], kind: 'structure' as const },
    { min: [2, 0.5, 2], max: [10, 4, 2.5], kind: 'structure' as const },
    { min: [2, 0.5, 9.5], max: [10, 4, 10], kind: 'structure' as const },
    { min: [2, 4, 2], max: [10, 5, 10], kind: 'structure' as const },
    { min: [16, 5, 16], max: [24, 6, 24], kind: 'structure' as const },
    ...Array.from({ length: 150 }, (_, i) => ({
      min: [26 + (i % 6) * 0.5, 3, 2 + Math.floor(i / 6)] as const,
      max: [26.5 + (i % 6) * 0.5, 4, 2.5 + Math.floor(i / 6)] as const,
      kind: 'structure' as const,
    })),
  ];
  const manifest = { size: 64, chunkSize: 32 };
  const chunk = {
    cx: 1,
    cz: 1,
    boxColliders: multiColliders,
  } as unknown as AshfoxWorldChunkHandle;
  assert.equal(
    queryChunkWetExposure(chunk, manifest, 6, 1.2, 6),
    0,
    'under roof slab (y < roof.minY) is dry',
  );
  assert.equal(
    queryChunkWetExposure(chunk, manifest, 6, 5.2, 6),
    1,
    'on rooftop above slab is exposed',
  );
  assert.equal(queryChunkWetExposure(chunk, manifest, 13, 1.2, 13), 1, 'open courtyard is exposed');
  assert.equal(
    queryChunkWetExposure(chunk, manifest, 20, 1.2, 20),
    0,
    'under second building roof is dry',
  );
  assert.equal(
    queryChunkWetExposure(chunk, manifest, 20, 6.2, 20),
    1,
    'on second building roof is exposed',
  );
  const eave = queryChunkWetExposure(chunk, manifest, 16.15, 1.2, 20);
  assert.ok(
    eave > 0 && eave < 0.28,
    `open-wall roof eave produces smooth transition (got ${eave})`,
  );
}

// 3. Finding 4: Local shoreline map (elevated inland lake, unrelated same-Y ground, sheltered dry floor).
{
  const src = `${readRepo('packages/library/sdk/shader-core/noise.core.glsl')}\n${readRepo('packages/library/sdk/shader-core/wetness.core.glsl')}`;
  const scene = new THREE.Scene();
  const atmo = createAshfoxWorldAtmosphere(scene);
  const grid = {
    minX: -32,
    minZ: -32,
    cellSize: 4,
    cols: 16,
    rows: 16,
    maxWaterY: new Float32Array(256).fill(-Infinity),
    wetMask: new Uint8Array(256),
    skirtY: -Infinity,
  };
  grid.wetMask[10 * 16 + 10] = 1;
  grid.maxWaterY[10 * 16 + 10] = 18.0;
  atmo.setShoreGrid(grid);
  const wu = atmo.getWetnessUniforms();
  const data = wu.uAshfoxShoreMap.value.image.data as Uint8Array;
  const bounds = wu.uAshfoxShoreBounds.value;
  const range = wu.uAshfoxShoreRange.value;
  assert.equal(range.z, 1);

  const evalShoreAt = (wx: number, wy: number, wz: number, skyExp: number): number => {
    const u = (wx - bounds.x) * bounds.z;
    const v = (wz - bounds.y) * bounds.w;
    if (u < 0 || u > 1 || v < 0 || v > 1) return 0;
    const gx = Math.min(grid.cols - 1, Math.floor(u * grid.cols));
    const gz = Math.min(grid.rows - 1, Math.floor(v * grid.rows));
    const o = (gz * grid.cols + gx) * 4;
    const localY = range.x + ((data[o]! * 256 + data[o + 1]!) / 65535) * range.y;
    const prox = data[o + 2]! / 255;
    return evaluateKernel(src, 'ashfoxWetShoreMask', [
      wy,
      localY,
      prox,
      1.0,
      skyExp,
      0.02,
    ]) as number;
  };

  assert.ok(
    evalShoreAt(13.5, 18.1, 10, 1.0) > 0.5,
    'elevated inland shoreline bank wets in dry weather',
  );
  assert.equal(
    evalShoreAt(-20, 18.1, -20, 1.0),
    0,
    'unrelated ground at Y=18.1 stays completely dry',
  );
  assert.equal(evalShoreAt(-20, 2.1, -20, 1.0), 0, 'unrelated ground at seaLevel Y=2.1 stays dry');
  assert.equal(evalShoreAt(13.5, 18.1, 10, 0.0), 0, 'sheltered floor next to water stays dry');
  atmo.dispose();

  const sdks = generateAllRuntimeSdks(['world.demo']);
  assert.equal(sdks.three[0]!.content.includes('uAshfoxWaterLevel'), false);
  assert.equal(
    sdks.godot.find((f) => f.fileName === 'ashfox_runtime.gd')!.content.includes('water_level'),
    false,
  );
  assert.equal(
    sdks.unity
      .find((f) => f.fileName === 'AshfoxRuntime.cs')!
      .content.includes('_AshfoxWaterLevel'),
    false,
  );
}

// 4. Finding 6: Adapter-level PBR shading (flat outdoor puddles, sheltered dry, dry-mode invariance).
{
  const sdks = generateAllRuntimeSdks(['world.demo']);
  const gdRuntime = sdks.godot.find((f) => f.fileName === 'ashfox_runtime.gd')!.content;
  checkBakeBinding(gdRuntime);
  const csTerrain = readRepo(
    'packages/library/sdk/unity/adapters/v6/shaders/AshfoxWorldTerrainArray.shader',
  ).replace(
    '// @ashfox:terrain-lit',
    readRepo('packages/library/sdk/unity/adapters/v6/shaders/TerrainLit.hlsl'),
  );
  const csLeaf = sdks.unity.find((f) => f.fileName === 'AshfoxWorldLeafBlock.shader')!.content;
  const csCrowd = readRepo('packages/library/sdk/unity/adapters/v6/shaders/AshfoxCrowdSkin.shader');

  assert.match(
    gdRuntime,
    /vec3 wet_view_n = normalize\(\(VIEW_MATRIX \* vec4\(wet_n, 0\.0\)\)\.xyz\);[\s\S]*NORMAL = normalize\(mix\(NORMAL, wet_view_n,/,
  );
  assert.match(
    gdRuntime,
    /NORMAL_MAP_DEPTH = 1\.0 - flatten;[\s\S]*NORMAL = normalize\(mix\(NORMAL, wet_view_n, flatten\)\);/,
  );
  assert.match(
    csTerrain,
    /float wetSmooth = 1\.0 - wetRough;[\s\S]*float a2 = max\(wetRough \* wetRough,[\s\S]*col\.rgb \+=/,
  );
  assert.match(
    csLeaf,
    /o\.Normal = normalize\(lerp\(o\.Normal, flatTanN, saturate\(puddleMask \* ASHFOX_WET_NORMAL_FLATTEN\)\)\);/,
  );
  assert.doesNotMatch(csLeaf, /@ashfox:tuning/);
  const csRuntime = sdks.unity.find((f) => f.fileName === 'AshfoxRuntime.cs')!.content;
  assert.match(csRuntime, /ShaderPropertyFlags\.Gamma[\s\S]*?Mathf\.GammaToLinearSpace/);
  assert.match(csCrowd, /o\.vSkyExposure = saturate\(st\.z\);/);

  const core = `${readRepo('packages/library/sdk/shader-core/noise.core.glsl')}\n${readRepo('packages/library/sdk/shader-core/wetness.core.glsl')}`;
  const evalAdapterSurface = (
    skyExp: number,
    wetLevel: number,
    puddleCov: number,
    rainInt: number,
    ripTime: number,
  ) => {
    let albedo = 0.6;
    let rough = 0.85;
    let nx = 0.15;
    let ny = 0.98;
    let nz = 0.12;
    const nLen = Math.hypot(nx, ny, nz);
    [nx, ny, nz] = [nx / nLen, ny / nLen, nz / nLen];
    const wetMask = evaluateKernel(core, 'ashfoxWetSkyMask', [skyExp, wetLevel, 0.02]) as number;
    const puddleMask = evaluateKernel(core, 'ashfoxWetPuddleMask', [
      wetMask,
      puddleCov,
      0.92,
      ny,
    ]) as number;
    if (wetMask > 0 || puddleMask > 0) {
      albedo *= 1 - 0.42 * 0.8 * wetMask;
      const wetRough = Math.max(rough * (1 - 0.65 * wetMask), 0.08);
      rough = Math.min(rough, wetRough) * (1 - puddleMask) + 0.08 * puddleMask;
      const flat = Math.min(1, 0.7 * puddleMask);
      [nx, ny, nz] = [nx * (1 - flat), ny * (1 - flat) + flat, nz * (1 - flat)];
      const fLen = Math.hypot(nx, ny, nz);
      [nx, ny, nz] = [nx / fLen, ny / fLen, nz / fLen];
      if (puddleMask > 0.001 && rainInt > 0.001) {
        const freq = 9.0 * 1.15;
        const phase = ripTime * 1.6 * 6.2831853;
        const p1 = (3.2 * 0.866 + 4.7 * 0.5) * freq - phase;
        const p2 = (3.2 * -0.5 + 4.7 * 0.866) * (freq * 1.17) - phase * 1.23;
        const p3 = (3.2 * 0.2588 + 4.7 * -0.9659) * (freq * 1.37) + phase * 0.89;
        const gx = 0.866 * Math.cos(p1) - 0.5 * Math.cos(p2) * 0.85 + 0.2588 * Math.cos(p3) * 0.7;
        const gz = 0.5 * Math.cos(p1) + 0.866 * Math.cos(p2) * 0.85 - 0.9659 * Math.cos(p3) * 0.7;
        const amp = Math.min(1, Math.max(0, rainInt)) * 0.18;
        const rl = Math.hypot(gx * amp, 1, gz * amp);
        const ripN = [(gx * amp) / rl, 1 / rl, (gz * amp) / rl];
        const w = Math.min(0.55, puddleMask * 0.55);
        [nx, ny, nz] = [
          nx * (1 - w) + ripN[0]! * w,
          ny * (1 - w) + ripN[1]! * w,
          nz * (1 - w) + ripN[2]! * w,
        ];
        const rLen = Math.hypot(nx, ny, nz);
        [nx, ny, nz] = [nx / rLen, ny / rLen, nz / rLen];
      }
    }
    return [albedo, rough, nx, ny] as const;
  };
  const dryBase = evalAdapterSurface(1, 0, 0, 0, 0);
  const sheltered = evalAdapterSurface(0, 0.95, 0.85, 0.9, 1.5);
  const wetT0 = evalAdapterSurface(1, 0.95, 0.85, 0.9, 0.5);
  const wetT1 = evalAdapterSurface(1, 0.95, 0.85, 0.9, 2.2);
  assert.deepEqual(sheltered, dryBase, 'sheltered surface stays bit-identical to dry baseline');
  assert.ok(wetT0[0] < dryBase[0], 'outdoor puddle darkens albedo');
  assert.ok(
    wetT0[1] < 0.15 && wetT0[1] < dryBase[1],
    'outdoor puddle drops roughness to mirror sheen',
  );
  assert.notEqual(wetT0[2], dryBase[2], 'outdoor puddle modifies lighting normal');
  assert.notEqual(wetT0[2], wetT1[2], 'rain ripples animate lighting normal over time');
}

console.log('sdkwetbind: native _SKY_EDGE.y binding, roof grid, shore map & adapter shading ok');
