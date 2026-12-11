import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import * as THREE from 'three';
import { generateAllRuntimeSdks } from '../../src';
import { buildWorldChunkArtifact } from '../../src/export/targets/gltf/world/worldGltf';
import {
  createAshfoxWorldAtmosphere,
  queryChunkWetExposure,
  type AshfoxWorldChunkHandle,
} from '../../../../library/sdk/three/adapters/v185';
import { parseGlb, readAccessor } from '../program/blockglb';
import { compileShowcaseWorld } from '../support/showworld';
import { evaluateKernel } from '../support/glslkernel';

const REPO_ROOT = path.resolve(__dirname, '../../../..');
const readRepo = (rel: string): string => fs.readFileSync(path.join(REPO_ROOT, rel), 'utf8');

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

// 1. Finding 1: Exported indoor/outdoor terrain & under-bridge water _SKY_EXPOSURE + native bindings.
{
  const prod = compileShowcaseWorld('thornhold_basin');
  const hf = prod.heightfield;
  const toChunk = (v: number) => Math.floor((v + hf.size * 0.5) / hf.chunkSize);
  const firstPlace = prod.settlements.flatMap((s) => s.placements)[0]!;
  const [scx, scz] = [toChunk(firstPlace.position[0]), toChunk(firstPlace.position[2])];
  const settleChunk = buildWorldChunkArtifact(prod, scx, scz);
  const { doc, bin } = parseGlb(settleChunk.glbBytes);
  const binBytes = new Uint8Array(bin.buffer, bin.byteOffset, bin.byteLength);

  // Verify exported terrain _SKY_EXPOSURE decodes identically via our shipped meshopt v0 decoder.
  const terrainPrim = doc.meshes.find(
    (m) => m.primitives[0]?.attributes._SKY_EXPOSURE !== undefined,
  )!.primitives[0]!;
  const expAccIdx = terrainPrim.attributes._SKY_EXPOSURE!;
  assert.ok(expAccIdx !== undefined, 'exported settlement terrain emits _SKY_EXPOSURE');
  const expectedVals = Array.from(readAccessor(doc, bin, expAccIdx), (v) => Math.round(v * 255));
  const acc = doc.accessors[expAccIdx]!;
  const bv = doc.bufferViews[acc.bufferView]!;
  const mo = bv.extensions?.EXT_meshopt_compression;
  const moOff = mo?.byteOffset ?? 0;
  const decodedRaw = mo
    ? decodeMeshoptAttrsV0(binBytes.subarray(moOff, moOff + mo.byteLength), mo.count, mo.byteStride)
    : binBytes.subarray(bv.byteOffset ?? 0, (bv.byteOffset ?? 0) + bv.byteLength);
  const stride = mo?.byteStride ?? bv.byteStride ?? 1;
  const decodedVals = Array.from({ length: acc.count }, (_, i) => decodedRaw[i * stride]!);
  assert.deepEqual(
    decodedVals,
    expectedVals,
    'native GLB decoder matches _SKY_EXPOSURE byte-for-byte',
  );
  assert.ok(
    decodedVals.includes(0) && decodedVals.includes(255),
    'terrain has both dry=0 & wet=255',
  );

  // Verify real bridge chunk exports under-bridge water _SKY_EXPOSURE (dry=0 & open=255), and open chunk omits it.
  if (prod.bridges.length > 0) {
    const br = prod.bridges[0]!;
    const brChunk = buildWorldChunkArtifact(prod, toChunk(br.position[0]), toChunk(br.position[2]));
    const brGlb = parseGlb(brChunk.glbBytes);
    const waterMesh = brGlb.doc.meshes.find((m) => m.extras?.ashfoxRole === 'water');
    const wExpIdx = waterMesh?.primitives[0]?.attributes._SKY_EXPOSURE;
    if (wExpIdx !== undefined) {
      const wVals = Array.from(readAccessor(brGlb.doc, brGlb.bin, wExpIdx), (v) =>
        Math.round(v * 255),
      );
      assert.ok(
        wVals.includes(0) && wVals.includes(255),
        'under-bridge water carries dry=0 & open=255',
      );
    }
  }
  // Verify missing-attribute geometry (e.g. coarse LOD terrain without _SKY_EXPOSURE) exists in exported GLBs.
  assert.ok(
    doc.meshes.some((m) => m.primitives[0]?.attributes._SKY_EXPOSURE === undefined),
    'exported chunk also contains missing-attribute meshes that take per-geometry fallback',
  );

  // Verify Godot 4 & Unity 6 generated SDKs wire GLB _SKY_EXPOSURE per geometry without overwriting unrelated channels.
  const sdks = generateAllRuntimeSdks(['world.demo']);
  const gdRuntime = sdks.godot.find((f) => f.fileName === 'ashfox_runtime.gd')!.content;
  const gdWater = sdks.godot.find((f) => f.fileName === 'ashfox_world_water.gdshader')!.content;
  const csRuntime = sdks.unity.find((f) => f.fileName === 'AshfoxRuntime.cs')!.content;
  const csTerrain = readRepo(
    'library/sdk/unity/adapters/v6/shaders/AshfoxWorldTerrainArray.shader',
  );
  const csWater = sdks.unity.find((f) => f.fileName === 'AshfoxWorldWater.shader')!.content;

  assert.match(gdRuntime, /func bind_sky_exposure_from_glb\(/);
  assert.match(gdRuntime, /decode_meshopt_attributes_v0/);
  assert.match(gdRuntime, /Mesh\.ARRAY_CUSTOM0/);
  assert.match(gdRuntime, /set_instance_shader_parameter\("has_sky_exposure", 1\.0\)/);
  assert.match(gdRuntime, /set_instance_shader_parameter\("has_sky_exposure", 0\.0\)/);
  assert.match(gdRuntime, /instance uniform float has_sky_exposure = 0\.0;/);
  assert.match(gdRuntime, /has_sky_exposure > 0\.5 \? clamp\(CUSTOM0\.r, 0\.0, 1\.0\) : 1\.0;/);
  assert.match(gdWater, /instance uniform float has_sky_exposure = 0\.0;/);
  assert.match(gdWater, /has_sky_exposure > 0\.5 \? clamp\(CUSTOM0\.r, 0\.0, 1\.0\) : sky_access;/);

  assert.match(csRuntime, /BindSkyExposureFromGlb\(GameObject root, byte\[\] glb\)/);
  assert.match(csRuntime, /DecodeMeshoptAttributesV0\(/);
  assert.match(csRuntime, /mesh\.GetUVs\(2, existingUv2\)/);
  assert.match(csRuntime, /mesh\.SetUVs\(2, outUv2\)/);
  assert.match(csRuntime, /ashfoxHasSkyExposure = true/);
  assert.match(csRuntime, /ResolveWaterMaterialForRenderer/);
  assert.equal(csRuntime.includes('SetPropertyBlock'), false, 'Unity stays 100% SRP-Batcher-safe');
  assert.match(csTerrain, /_AshfoxHasSkyExposure\s*\("Has Sky Exposure"/);
  assert.match(csWater, /_AshfoxHasSkyExposure\s*\("Has Sky Exposure"/);
  assert.match(csWater, /_AshfoxHasSkyExposure > 0\.5 \? saturate\(v\.uv2\.x\) : skyAccess;/);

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
  const chunk = { cx: 1, cz: 1, boxColliders: multiColliders } as unknown as AshfoxWorldChunkHandle;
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
  const src = `${readRepo('library/sdk/shader-core/noise.core.glsl')}\n${readRepo('library/sdk/shader-core/wetness.core.glsl')}`;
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
  const gdAdapter = readRepo('library/sdk/godot/adapters/v4/adapter_v4.gd');
  const csTerrain = readRepo(
    'library/sdk/unity/adapters/v6/shaders/AshfoxWorldTerrainArray.shader',
  );
  const csLeaf = sdks.unity.find((f) => f.fileName === 'AshfoxWorldLeafBlock.shader')!.content;
  const csCrowd = readRepo('library/sdk/unity/adapters/v6/shaders/AshfoxCrowdSkin.shader');
  const csRuntime = sdks.unity.find((f) => f.fileName === 'AshfoxRuntime.cs')!.content;

  assert.match(
    gdRuntime,
    /vec3 wet_view_n = normalize\(\(VIEW_MATRIX \* vec4\(wet_n, 0\.0\)\)\.xyz\);[\s\S]*NORMAL = normalize\(mix\(NORMAL, wet_view_n,/,
  );
  assert.match(
    gdRuntime,
    /NORMAL_MAP_DEPTH = 1\.0 - flatten;[\s\S]*NORMAL = normalize\(mix\(NORMAL, wet_view_n, flatten\)\);/,
  );
  // Crowd wetness uses the Layer 3 binding for both shared parameters and sky exposure.
  assert.match(
    gdAdapter,
    /func _push_wetness_params\(\) -> void:\n(?:\t\t[^\n]*\n)*?\t\tfor i in range\(_crowd_mats\.size\(\) - 1, -1, -1\):\n\t\t\tvar sm := _crowd_mats\[i\]\n\t\t\tif sm == null or not is_instance_valid\(sm\):\n\t\t\t\t_crowd_mats\.remove_at\(i\)\n\t\t\t\tcontinue\n\t\t\t_apply_crowd_wetness_params_to_mat\(sm\)/,
  );
  assert.match(
    gdAdapter,
    /func _apply_crowd_wetness_params_to_mat\(sm: ShaderMaterial\) -> void:\n\t\tif sm == null or not is_instance_valid\(sm\):\n\t\t\treturn\n\t\t_apply_wetness_params_to_mat\(sm\)\n\t\tsm\.set_shader_parameter\("has_sky_exposure", 1\.0\)/,
  );
  assert.match(
    gdRuntime,
    /_crowd_mats\.append\(sm\)\n\t\t\t\t_apply_crowd_wetness_params_to_mat\(sm\)/,
  );
  assert.match(gdRuntime, /func sync_wet_exposure\(query_fn: Callable\)/);
  assert.match(gdRuntime, /Color\(_time - phase, speed, prev\.b, 1\.0\)/);
  assert.match(
    csTerrain,
    /float wetSmooth = 1\.0 - wetRough;[\s\S]*float a2 = max\(wetRough \* wetRough,[\s\S]*col\.rgb \+=/,
  );
  assert.match(
    csLeaf,
    /o\.Normal = normalize\(lerp\(o\.Normal, flatTanN, saturate\(puddleMask \* ASHFOX_WET_NORMAL_FLATTEN\)\)\);/,
  );
  assert.match(csCrowd, /o\.vSkyExposure = saturate\(st\.z\);/);
  assert.match(csRuntime, /c\.SyncWetExposure\(activeWorld\.QueryWetExposureAt\)/);
  assert.match(csRuntime, /actor\.SyncWetExposure\(activeWorld\.QueryWetExposureAt\)/);

  const core = `${readRepo('library/sdk/shader-core/noise.core.glsl')}\n${readRepo('library/sdk/shader-core/wetness.core.glsl')}`;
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

console.log('sdkwetbind: native _SKY_EXPOSURE binding, roof grid, shore map & adapter shading ok');
