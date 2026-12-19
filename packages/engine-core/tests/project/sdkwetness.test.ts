import assert from 'node:assert/strict';
import * as THREE from 'three';
import {
  DEFAULT_WETNESS_STATE,
  WetnessController,
  weatherRainTarget,
} from '../../../../packages/library/sdk/spec';
import { queryChunkWetExposure } from '../../../../packages/library/sdk/spec/wetness';
import {
  createAshfoxWorldAtmosphere,
  type AshfoxWorldChunkHandle,
} from '../../../../packages/library/sdk/three/adapters/v185';
import { environment } from '../../src/compiler/world/weather';
import { buildWorldChunkArtifact } from '../../src/export/targets/gltf/world/worldGltf';
import { emitGlslCore, gf, probeSwitch, runWebgl2Probes } from '../support/chromeHarness';
import { district } from '../support/district';
import { parseGlb, readAccessor } from '../support/glb';
import { registerTest } from '../support/pending';

// 1. WetnessController physics + _SKY_EDGE GLB attribute + roof occlusion lookup.
{
  const ctrl = new WetnessController();
  assert.deepEqual(ctrl.getState(), DEFAULT_WETNESS_STATE);
  ctrl.setTargetRain(weatherRainTarget({ ...environment.profiles.rain, precipIntensity: 0.72 }));
  const soaked = ctrl.update(240);
  assert.ok(soaked.surfaceWetness > 0.95 && soaked.puddleCoverage > 0.5);
  ctrl.setTargetRain(0);
  const drying = ctrl.update(45);
  assert.ok(drying.rainIntensity < 0.01 && drying.surfaceWetness < soaked.surfaceWetness);
  const cl = ctrl.setWetness({ rainIntensity: 9, surfaceWetness: -4, puddleCoverage: NaN });
  assert.deepEqual([cl.rainIntensity, cl.surfaceWetness], [1, 0]);

  const prod = district();
  const hf = prod.heightfield;
  const toChunk = (v: number) => Math.floor((v + hf.size * 0.5) / hf.chunkSize);
  const firstPlace = prod.settlements.flatMap((s) => s.placements)[0]!;
  const settleChunk = buildWorldChunkArtifact(
    prod,
    toChunk(firstPlace.position[0]),
    toChunk(firstPlace.position[2]),
  );
  const { doc, bin } = parseGlb(settleChunk.glbBytes);
  const expAccIdx = doc.meshes.find((m) => m.primitives[0]?.attributes._SKY_EDGE !== undefined)!
    .primitives[0]!.attributes._SKY_EDGE!;
  const rawVec4 = readAccessor(doc, bin, expAccIdx);
  const vals = Array.from({ length: rawVec4.length / 4 }, (_, i) =>
    Math.round(rawVec4[i * 4 + 1]! * 255),
  );
  assert.ok(vals.includes(0) && vals.includes(255));

  const chunk = {
    cx: 1,
    cz: 1,
    boxColliders: [{ min: [2, 4, 2], max: [10, 5, 10], kind: 'structure' as const }],
  } as unknown as AshfoxWorldChunkHandle;
  const manifest = { size: 64, chunkSize: 32 };
  assert.equal(queryChunkWetExposure(chunk, manifest, 6, 1.2, 6), 0);
  assert.equal(queryChunkWetExposure(chunk, manifest, 6, 5.2, 6), 1);
  assert.equal(queryChunkWetExposure(chunk, manifest, 13, 1.2, 13), 1);
}

// 2. Real Chrome WebGL2 execution of wetness, shore-wetness & PBR ripple kernels.
registerTest(
  (async () => {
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
    const sampleShore = (wx: number, wy: number, wz: number, skyExp: number): string => {
      const gx = Math.min(
        grid.cols - 1,
        Math.max(0, Math.floor((wx - bounds.x) * bounds.z * grid.cols)),
      );
      const gz = Math.min(
        grid.rows - 1,
        Math.max(0, Math.floor((wz - bounds.y) * bounds.w * grid.rows)),
      );
      const o = (gz * grid.cols + gx) * 4;
      const localY = range.x + ((data[o]! * 256 + data[o + 1]!) / 65535) * range.y;
      return `ashfoxWetShoreMask(${gf(wy)}, ${gf(localY)}, ${gf(data[o + 2]! / 255)}, 1.0, ${gf(skyExp)}, 0.02)`;
    };
    atmo.dispose();

    const helper = `
vec4 evalPbrSurface(float skyExp, float wetLevel, float puddleCov, float rainInt, float ripTime) {
  vec3 albedo = vec3(0.6); float rough = 0.85; vec3 n = normalize(vec3(0.15, 0.98, 0.12));
  float wetMask = ashfoxWetSkyMask(skyExp, wetLevel, 0.02);
  float puddleMask = ashfoxWetPuddleMask(wetMask, puddleCov, 0.92, n.y);
  ashfoxApplyWetnessPbr(albedo, rough, n, wetMask, puddleMask, 0.8, vec4(0.42, 0.65, 0.08, 0.7));
  if (puddleMask > 0.001 && rainInt > 0.001) {
    n = normalize(mix(n, ashfoxWetRippleNormal(vec2(3.2, 4.7), ripTime, rainInt, vec2(9.0, 1.6)), min(0.55, puddleMask * 0.55)));
  }
  return vec4(albedo.r, rough, n.x, n.y);
}`;
    const bindProbes = [
      `vec4(${sampleShore(13.5, 18.1, 10, 1.0)}, ${sampleShore(-20, 18.1, -20, 1.0)}, ${sampleShore(-20, 2.1, -20, 1.0)}, ${sampleShore(13.5, 18.1, 10, 0.0)})`,
      `evalPbrSurface(1.0, 0.0, 0.0, 0.0, 0.0)`,
      `evalPbrSurface(0.0, 0.95, 0.85, 0.9, 1.5)`,
      `evalPbrSurface(1.0, 0.95, 0.85, 0.9, 0.5)`,
      `evalPbrSurface(1.0, 0.95, 0.85, 0.9, 2.2)`,
    ];
    const [bindRows] = await runWebgl2Probes([
      {
        label: 'wet-bind',
        glsl: `${emitGlslCore('noise', 'wetness')}\n${helper}`,
        main: probeSwitch(bindProbes),
        count: bindProbes.length,
      },
    ]);
    const [shore, dryBase, sheltered, wetT0, wetT1] = bindRows!;
    assert.ok(shore![0] > 0.5 && shore![1] === 0 && shore![2] === 0 && shore![3] === 0);
    assert.deepEqual([...sheltered!], [...dryBase!]);
    assert.ok(wetT0![0] < dryBase![0] && wetT0![1] < 0.15 && wetT0![2] !== wetT1![2]);
    console.log('sdkwetness: physics, _SKY_EDGE & real WebGL2 wetness/shore verified');
  })(),
);
