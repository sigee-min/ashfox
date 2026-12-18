import assert from 'node:assert/strict';
import * as THREE from 'three';
import {
  DEFAULT_WETNESS_STATE,
  WetnessController,
  weatherRainTarget,
  weatherSnowTarget,
} from '../../../../packages/library/sdk/spec';
import { queryChunkWetExposure } from '../../../../packages/library/sdk/spec/wetness';
import {
  createAshfoxWorldAtmosphere,
  type AshfoxWorldChunkHandle,
} from '../../../../packages/library/sdk/three/adapters/v185';
import { environment } from '../../src/compiler/world/weather';
import { buildWorldChunkArtifact } from '../../src/export/targets/gltf/world/worldGltf';
import { parseGlb, readAccessor } from '../support/glb';
import { emitGlslCore, gf, probeSwitch, runWebgl2Probes } from '../support/chromeHarness';
import { district } from '../support/district';
import { registerTest } from '../support/pending';

// Reference meshopt ATTRIBUTES v0 decoder matching Godot & Unity SDKs.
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

// 1. Pure data: WetnessController physics & weather targets + _SKY_EDGE meshopt decode & roof lookup.
{
  assert.equal(weatherRainTarget({ ...environment.profiles.rain, precipIntensity: 0.72 }), 0.72);
  assert.equal(weatherRainTarget({ precipKind: environment.profiles.rain.precipKind }), 1);
  assert.equal(weatherRainTarget({ ...environment.profiles.rain, precipIntensity: 0 }), 0);
  assert.equal(
    weatherSnowTarget({ ...environment.profiles.snowstorm, precipIntensity: 0.85 }),
    0.85,
  );
  assert.equal(weatherSnowTarget({ precipKind: environment.profiles.snowstorm.precipKind }), 1);
  assert.equal(weatherSnowTarget({ ...environment.profiles.snowstorm, precipIntensity: 0 }), 0);
  assert.deepEqual(
    [environment.profiles.clear, environment.profiles.snowstorm, environment.profiles.ashfall].map(
      (p) => weatherRainTarget({ ...p, precipIntensity: 0.7 }),
    ),
    [0, 0, 0],
  );

  const ctrl = new WetnessController();
  assert.deepEqual(ctrl.getState(), DEFAULT_WETNESS_STATE);
  assert.equal(ctrl.getRippleTime(), 0);
  ctrl.setTargetRain(weatherRainTarget({ ...environment.profiles.rain, precipIntensity: 0.72 }));
  const early = ctrl.update(12);
  assert.ok(early.rainIntensity > 0.65 && early.surfaceWetness > 0.25 && ctrl.getRippleTime() > 0);
  const soaked = ctrl.update(240);
  assert.ok(soaked.surfaceWetness > 0.95 && soaked.puddleCoverage > 0.5);
  ctrl.setTargetRain(weatherRainTarget({ ...environment.profiles.clear, precipIntensity: 0 }));
  const drying = ctrl.update(45);
  assert.ok(
    drying.rainIntensity < 0.01 &&
      drying.surfaceWetness < soaked.surfaceWetness &&
      drying.surfaceWetness > 0.4,
  );
  assert.ok(drying.puddleCoverage > 0.4);
  const cl = ctrl.setWetness({ rainIntensity: 9, surfaceWetness: -4, puddleCoverage: NaN });
  assert.deepEqual(
    [cl.rainIntensity, cl.surfaceWetness, cl.puddleCoverage],
    [1, 0, drying.puddleCoverage],
  );

  const stepRamp = (partial: Partial<typeof DEFAULT_WETNESS_STATE>) => {
    const c = new WetnessController();
    c.setTargetRain(1, 0.7);
    c.update(0.25);
    const applied = c.setWetness(partial);
    const next = c.update(0.25);
    return { applied, next, drops: c.getDropIntensity() };
  };
  const control = stepRamp({ surfaceWetness: 0.4 });
  assert.equal(control.applied.surfaceWetness, 0.4);
  assert.ok(control.next.rainIntensity > control.drops && control.drops > 0);
  for (const rainIntensity of [NaN, Infinity, -Infinity]) {
    assert.deepEqual(stepRamp({ rainIntensity, surfaceWetness: 0.4 }), control);
  }
  for (const rainIntensity of [0, 0.4]) {
    const res = stepRamp({ rainIntensity });
    assert.deepEqual(
      [res.applied.rainIntensity, res.next.rainIntensity, res.drops],
      [rainIntensity, rainIntensity, rainIntensity],
    );
  }

  const prod = district();
  const hf = prod.heightfield;
  const toChunk = (v: number) => Math.floor((v + hf.size * 0.5) / hf.chunkSize);
  const firstPlace = prod.settlements.flatMap((s) => s.placements)[0]!;
  const settleChunk = buildWorldChunkArtifact(
    prod,
    toChunk(firstPlace.position[0]),
    toChunk(firstPlace.position[2]),
  );
  const { doc, bin, binBytes } = parseGlb(settleChunk.glbBytes);
  const expAccIdx = doc.meshes.find((m) => m.primitives[0]?.attributes._SKY_EDGE !== undefined)!
    .primitives[0]!.attributes._SKY_EDGE!;
  const rawVec4 = readAccessor(doc, bin, expAccIdx);
  const expectedVals = Array.from({ length: rawVec4.length / 4 }, (_, i) =>
    Math.round(rawVec4[i * 4 + 1]! * 255),
  );
  const acc = doc.accessors[expAccIdx]!;
  const bv = doc.bufferViews[acc.bufferView!]!;
  const mo = bv.extensions?.EXT_meshopt_compression;
  const decodedRaw = mo
    ? decodeMeshoptAttrsV0(
        binBytes.subarray(mo.byteOffset ?? 0, (mo.byteOffset ?? 0) + mo.byteLength),
        mo.count,
        mo.byteStride,
      )
    : binBytes.subarray(bv.byteOffset ?? 0, (bv.byteOffset ?? 0) + bv.byteLength);
  const stride = mo?.byteStride ?? bv.byteStride ?? 4;
  const decodedVals = Array.from({ length: acc.count }, (_, i) => decodedRaw[i * stride + 1]!);
  assert.deepEqual(decodedVals, expectedVals);
  assert.ok(decodedVals.includes(0) && decodedVals.includes(255));
  assert.ok(doc.meshes.some((m) => m.primitives[0]?.attributes._SKY_EDGE === undefined));

  assert.ok((settleChunk.meta.boxColliders ?? []).some((b) => b.kind === 'structure'));
  const chunk = {
    cx: 1,
    cz: 1,
    boxColliders: [
      { min: [2, 0, 2], max: [10, 0.5, 10], kind: 'structure' as const },
      { min: [2, 4, 2], max: [10, 5, 10], kind: 'structure' as const },
      { min: [16, 5, 16], max: [24, 6, 24], kind: 'structure' as const },
    ],
  } as unknown as AshfoxWorldChunkHandle;
  const manifest = { size: 64, chunkSize: 32 };
  assert.equal(queryChunkWetExposure(chunk, manifest, 6, 1.2, 6), 0);
  assert.equal(queryChunkWetExposure(chunk, manifest, 6, 5.2, 6), 1);
  assert.equal(queryChunkWetExposure(chunk, manifest, 13, 1.2, 13), 1);
  assert.equal(queryChunkWetExposure(chunk, manifest, 20, 1.2, 20), 0);
  assert.equal(queryChunkWetExposure(chunk, manifest, 20, 6.2, 20), 1);
  const eave = queryChunkWetExposure(chunk, manifest, 16.15, 1.2, 20);
  assert.ok(eave > 0 && eave < 0.28);
}

// 2. Real Chrome WebGL2 execution of wetness, waterOptics extinction, shore-wetness & PBR ripple kernels.
const runWetnessWebgl = async (): Promise<void> => {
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

  const sampleShore = (wx: number, wy: number, wz: number, skyExp: number): string => {
    const u = (wx - bounds.x) * bounds.z;
    const v = (wz - bounds.y) * bounds.w;
    const gx = Math.min(grid.cols - 1, Math.max(0, Math.floor(u * grid.cols)));
    const gz = Math.min(grid.rows - 1, Math.max(0, Math.floor(v * grid.rows)));
    const o = (gz * grid.cols + gx) * 4;
    const localY = range.x + ((data[o]! * 256 + data[o + 1]!) / 65535) * range.y;
    const prox = data[o + 2]! / 255;
    return `ashfoxWetShoreMask(${gf(wy)}, ${gf(localY)}, ${gf(prox)}, 1.0, ${gf(skyExp)}, 0.02)`;
  };
  atmo.dispose();

  const helper = `
vec4 evalPbrSurface(float skyExp, float wetLevel, float puddleCov, float rainInt, float ripTime) {
  vec3 albedo = vec3(0.6);
  float rough = 0.85;
  vec3 n = normalize(vec3(0.15, 0.98, 0.12));
  float wetMask = ashfoxWetSkyMask(skyExp, wetLevel, 0.02);
  float puddleMask = ashfoxWetPuddleMask(wetMask, puddleCov, 0.92, n.y);
  ashfoxApplyWetnessPbr(albedo, rough, n, wetMask, puddleMask, 0.8, vec4(0.42, 0.65, 0.08, 0.7));
  if (puddleMask > 0.001 && rainInt > 0.001) {
    vec3 ripN = ashfoxWetRippleNormal(vec2(3.2, 4.7), ripTime, rainInt, vec2(9.0, 1.6));
    n = normalize(mix(n, ripN, min(0.55, puddleMask * 0.55)));
  }
  return vec4(albedo.r, rough, n.x, n.y);
}`;

  const coreProbes = [
    `vec4(ashfoxWaterExtinction(vec3(0.8, 0.4, 0.2), vec3(0.2, 0.1, 0.05), 0.5, 0.0), 1.0)`,
    `vec4(ashfoxWaterExtinction(vec3(0.8, 0.4, 0.2), vec3(0.2, 0.1, 0.05), 0.5, 1.0), 1.0)`,
    `vec4(ashfoxWetSkyMask(1.0, 0.0, 0.02), ashfoxWetSkyMask(0.0, 1.0, 0.02), ashfoxWetSkyMask(2.0 / 7.0, 1.0, 0.02), ashfoxWetSkyMask(1.0, 1.0, 0.02))`,
    `vec4(ashfoxWetPuddleMask(0.0, 0.85, 0.9, 1.0), ashfoxWetPuddleMask(1.0, 0.85, 0.9, 0.0), ashfoxWetPuddleMask(1.0, 0.85, 0.9, 1.0), 0.0)`,
  ];
  const bindProbes = [
    `vec4(${sampleShore(13.5, 18.1, 10, 1.0)}, ${sampleShore(-20, 18.1, -20, 1.0)}, ${sampleShore(-20, 2.1, -20, 1.0)}, ${sampleShore(13.5, 18.1, 10, 0.0)})`,
    `evalPbrSurface(1.0, 0.0, 0.0, 0.0, 0.0)`,
    `evalPbrSurface(0.0, 0.95, 0.85, 0.9, 1.5)`,
    `evalPbrSurface(1.0, 0.95, 0.85, 0.9, 0.5)`,
    `evalPbrSurface(1.0, 0.95, 0.85, 0.9, 2.2)`,
  ];
  const [coreRows, bindRows] = await runWebgl2Probes([
    {
      label: 'wetness-core',
      glsl: emitGlslCore('noise', 'wetness', 'waterOptics'),
      main: probeSwitch(coreProbes),
      count: coreProbes.length,
    },
    {
      label: 'wet-bind',
      glsl: `${emitGlslCore('noise', 'wetness')}\n${helper}`,
      main: probeSwitch(bindProbes),
      count: bindProbes.length,
    },
  ]);

  const baseA = [0.8, 0.4, 0.2];
  const baseB = [0.2, 0.1, 0.05];
  for (let c = 0; c < 3; c += 1) {
    assert.ok(Math.abs(coreRows![0]![c]! - (baseA[c]! + baseB[c]!) * 0.5 * 1.35) < 1e-5);
    assert.ok(Math.abs(coreRows![1]![c]! - (baseA[c]! + baseB[c]!) * 0.5 * 0.5) < 1e-5);
  }
  assert.equal(coreRows![2]![0], 0);
  assert.equal(coreRows![2]![1], 0);
  assert.ok(coreRows![2]![2] > 0 && coreRows![2]![2] < coreRows![2]![3]);
  assert.equal(coreRows![2]![3], 1);
  assert.equal(coreRows![3]![0], 0);
  assert.equal(coreRows![3]![1], 0);
  assert.ok(coreRows![3]![2] > 0.9);

  const [shore, dryBase, sheltered, wetT0, wetT1] = bindRows!;
  assert.ok(shore![0] > 0.5);
  assert.equal(shore![1], 0);
  assert.equal(shore![2], 0);
  assert.equal(shore![3], 0);
  assert.deepEqual([...sheltered!], [...dryBase!]);
  assert.ok(wetT0![0] < dryBase![0]);
  assert.ok(wetT0![1] < 0.15 && wetT0![1] < dryBase![1]);
  assert.notEqual(wetT0![2], dryBase![2]);
  assert.notEqual(wetT0![2], wetT1![2]);
  console.log('sdkwetness: physics, _SKY_EDGE meshopt decode & real WebGL2 wetness/shore verified');
};

registerTest(runWetnessWebgl());
