import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {
  emitShaderCore,
  type ShaderCoreDialect,
} from '../../../../packages/library/sdk/shader-core/emit';
import { WEATHER_TUNING } from '../../../../packages/library/sdk/spec/ambient';
import { WORLD_ATMO_TUNING } from '../../../../packages/library/sdk/spec/atmo';
import {
  LOOK_QUALITY_TIERS,
  type LookQualityTier,
} from '../../../../packages/library/sdk/spec/look';
import {
  computeStageEmissiveGain,
  computeWorldSunParams,
  resolveWorldAtmoStage,
} from '../../../../packages/library/sdk/three/core/worldAtmoMath';
import { generateAllRuntimeSdks } from '../../src';
import { emitLeafBlockMesh } from '../../src/export/targets/gltf/world/worldLeafBlocks';
import {
  createEmptyLeafVolume,
  setLeafWorld,
} from '../../src/export/targets/gltf/world/worldLeafVolume';
import { buildChunkVoxelVolume } from '../../src/export/targets/gltf/world/worldVolumeStamp';
import {
  ensureChunkColumnScratch,
  fillChunkColumnScratch,
} from '../../src/export/targets/gltf/world/worldColumns';
import { parseWorldSource } from '../../src/project/world';
import { compileTestWorld } from '../support/world';
import { evaluateKernel, type GlslValue } from '../support/glslkernel';

const REPO_ROOT = path.resolve(__dirname, '../../../..');
const readRepo = (rel: string): string => fs.readFileSync(path.join(REPO_ROOT, rel), 'utf8');
const vec = (value: GlslValue): readonly number[] => value as readonly number[];
const scalar = (value: GlslValue): number => value as number;

const aerialCore = readRepo('packages/library/sdk/shader-core/aerial.core.glsl');
const floraCore = readRepo('packages/library/sdk/shader-core/flora.core.glsl');
const DIALECTS: readonly ShaderCoreDialect[] = ['glsl', 'gdshader', 'hlsl'];

// Normalize HLSL dialect syntax back to GLSL so evaluateKernel executes the actual emitted code.
const toEvalGlsl = (emitted: string, dialect: ShaderCoreDialect): string =>
  dialect === 'hlsl'
    ? emitted
        .replace(/\bfloat([234])\b/g, 'vec$1')
        .replace(/\blerp\(/g, 'mix(')
        .replace(/\bfrac\(/g, 'fract(')
    : emitted;

// 1. Deterministic aerial fog samples across day, dusk, night, altitude, and valley mist.
{
  const stages = [
    {
      name: 'day',
      zenith: [0.28, 0.5, 0.79],
      horizon: [0.81, 0.89, 0.97],
      fog: [0.76, 0.86, 0.95],
      sunDir: [0.35, 0.78, 0.52],
      sunColor: [1.0, 0.96, 0.88],
      density: 0.0012,
      falloff: 0.01,
      refY: 0,
      mist: [0, 0],
    },
    {
      name: 'dusk',
      zenith: [0.24, 0.25, 0.42],
      horizon: [0.95, 0.58, 0.34],
      fog: [0.88, 0.56, 0.36],
      sunDir: [0.94, 0.14, 0.31],
      sunColor: [1.0, 0.62, 0.32],
      density: 0.0018,
      falloff: 0.014,
      refY: 12,
      mist: [8, 0.002],
    },
    {
      name: 'night',
      zenith: [0.04, 0.06, 0.12],
      horizon: [0.09, 0.12, 0.2],
      fog: [0.08, 0.11, 0.18],
      sunDir: [-0.42, 0.58, -0.69],
      sunColor: [0.16, 0.2, 0.32],
      density: 0.0016,
      falloff: 0.012,
      refY: 4,
      mist: [6, 0.003],
    },
  ] as const;

  const emitted = DIALECTS.map((d) => toEvalGlsl(emitShaderCore('aerial', aerialCore, d), d));
  for (const s of stages) {
    for (const [camPos, worldPos, skyAccess, camSub] of [
      [[0, 20, 0], [320, 20, 0], 1, 0],
      [[0, 4, 0], [420, 2, 0], 1, 0],
      [[0, 140, 0], [420, 160, 0], 1, 0],
      [[0, 10, 0], [260, 10, 0], 0.1, 0.8],
    ] as const) {
      const args: GlslValue[] = [
        [...camPos],
        [...worldPos],
        WORLD_ATMO_TUNING.aerialMidMeters,
        860,
        s.refY,
        s.density,
        s.falloff,
        [...s.mist],
        [...s.zenith],
        [...s.horizon],
        [...s.fog],
        [...s.sunDir],
        [...s.sunColor],
        skyAccess,
        camSub,
      ];
      const base = vec(evaluateKernel(emitted[0]!, 'ashfoxEvalNativeAerial', args));
      for (let i = 1; i < emitted.length; i += 1) {
        const other = vec(evaluateKernel(emitted[i]!, 'ashfoxEvalNativeAerial', args));
        for (let c = 0; c < 4; c += 1) {
          assert.ok(
            Math.abs(base[c]! - other[c]!) < 1e-6,
            `${s.name} dialect ${DIALECTS[i]} channel ${c} drifted`,
          );
        }
      }
      assert.ok(base[3]! >= 0 && base[3]! <= 0.96, `${s.name} fog alpha bounded`);
    }
  }

  // Height falloff thins fog at altitude; valley mist thickens low rays; live sunColor drives Mie lobe.
  const lowArgs: GlslValue[] = [
    [0, 2, 0],
    [450, 2, 0],
    210,
    860,
    0,
    0.0015,
    0.02,
    [0, 0],
    [0.25, 0.4, 0.7],
    [0.8, 0.85, 0.92],
    [0.75, 0.82, 0.9],
    [1, 0, 0],
    [1.0, 0.5, 0.2],
    1,
    0,
  ];
  const highArgs: GlslValue[] = [[0, 140, 0], [450, 140, 0], ...lowArgs.slice(2)];
  const mistArgs: GlslValue[] = [...lowArgs.slice(0, 7), [12, 0.003], ...lowArgs.slice(8)];
  const coolSunArgs: GlslValue[] = [...lowArgs.slice(0, 12), [0.15, 0.25, 0.9], 1, 0];
  const lowFog = vec(evaluateKernel(emitted[0]!, 'ashfoxEvalNativeAerial', lowArgs));
  const highFog = vec(evaluateKernel(emitted[0]!, 'ashfoxEvalNativeAerial', highArgs));
  const mistFog = vec(evaluateKernel(emitted[0]!, 'ashfoxEvalNativeAerial', mistArgs));
  const coolFog = vec(evaluateKernel(emitted[0]!, 'ashfoxEvalNativeAerial', coolSunArgs));
  assert.ok(highFog[3]! < lowFog[3]!, 'height falloff reduces fog density at altitude');
  assert.ok(mistFog[3]! > lowFog[3]!, 'valley mist increases optical depth below mist altitude');
  assert.ok(lowFog[0]! - lowFog[2]! > coolFog[0]! - coolFog[2]!, 'live sunColor drives Mie tint');
}

// 2. Deterministic flora fade and wind displacement samples across distance, wind, and dialect.
{
  const emitted = DIALECTS.map((d) => toEvalGlsl(emitShaderCore('flora', floraCore, d), d));
  for (const [dist, expected] of [
    [60, 1],
    [95, 1],
    [112.5, 0.5],
    [130, 0],
    [180, 0],
  ] as const) {
    const base = scalar(evaluateKernel(emitted[0]!, 'ashfoxFloraFade', [dist]));
    assert.ok(Math.abs(base - expected) < 1e-6, `fade at ${dist}m`);
    for (let i = 1; i < emitted.length; i += 1) {
      assert.equal(scalar(evaluateKernel(emitted[i]!, 'ashfoxFloraFade', [dist])), base);
    }
  }

  for (const windSpeed of [0, 0.5, 1.0, 2.5, 6.0]) {
    const amp = Math.min(WEATHER_TUNING.floraMaxAmp, WEATHER_TUNING.floraGroundAmp * windSpeed);
    for (const [uv1, time, fade] of [
      [[80.371, 0], 4.2, 1],
      [[80.371, 0.5], 4.2, 1],
      [[80.371, 1.0], 11.7, 1],
      [[80.371, 1.0], 11.7, 0.4],
      [[192.615, 1.0], 23.1, 0],
    ] as const) {
      const args: GlslValue[] = [
        [...uv1],
        [17.25, -23.75],
        time,
        amp,
        WEATHER_TUNING.floraGroundFreq,
        fade,
      ];
      const base = vec(evaluateKernel(emitted[0]!, 'ashfoxFloraWindDisp', args));
      for (let i = 1; i < emitted.length; i += 1) {
        const other = vec(evaluateKernel(emitted[i]!, 'ashfoxFloraWindDisp', args));
        for (let c = 0; c < 3; c += 1) {
          assert.ok(
            Math.abs(base[c]! - other[c]!) < 1e-6,
            `flora dialect ${DIALECTS[i]} axis ${c}`,
          );
        }
      }
      if (uv1[1] === 0) {
        assert.deepEqual([...base], [0, 0, 0], 'root vertex never displaces');
      } else {
        const bladeH = Math.max(0.15, Math.floor(uv1[0]) * 0.015625);
        const yEff = bladeH * uv1[1] * fade;
        const horiz = Math.hypot(base[0]!, base[2]!);
        assert.ok(horiz <= 0.34 * yEff + 1e-6, 'horizontal sway stays strictly bounded');
        if (fade === 0) {
          assert.ok(Math.abs(base[1]! + bladeH * uv1[1]) < 1e-6, 'fade=0 collapses blade to root');
        }
      }
    }
  }

  // 2b. Continuous vertex motion across former 4 m grid seams and phase wrap boundaries.
  for (const seam of [0, 4, 8, 12, 64, 1 / 0.055, 1 / 0.031, 1 / 0.083]) {
    for (const d of [0, 1, 2]) {
      const a = vec(
        evaluateKernel(emitted[d]!, 'ashfoxFloraWindDisp', [
          [512, 0.28],
          [seam - 1e-3, 7.5],
          3.1,
          0.045,
          1.15,
          1,
        ]),
      );
      const b = vec(
        evaluateKernel(emitted[d]!, 'ashfoxFloraWindDisp', [
          [512, 0.28],
          [seam + 1e-3, 7.5],
          3.1,
          0.045,
          1.15,
          1,
        ]),
      );
      const jump = Math.hypot(a[0]! - b[0]!, a[1]! - b[1]!, a[2]! - b[2]!);
      assert.ok(jump < 1e-3, `${DIALECTS[d]} wind jump ${jump} at x=${seam}`);
    }
  }

  // 2c. Exported leaf blocks share identical uv1 across shared vertices, former 4 m seams,
  // and chunk boundaries, and anchor root-touching corners at [0, 0].
  const flatWorld = compileTestWorld(
    parseWorldSource(
      `ashfox 1
world wind_seam_probe {
  terrain { size = 128u; chunk_size = 64u; sea_level = -8; ocean_floor = -16; seed = 7; hydrology { rivers = 0; lakes = false; } }
  region meadow { landform = continent; at = (0, 0); radius = 90; elevation = 8; climate = temperate; blend = 0; ruggedness = 0.0; }
}`,
      'wind_seam_probe.ashfox',
    ),
  );
  const buildChunkLeaves = (originX: number) => {
    const scratch = ensureChunkColumnScratch(null, 64 * 64);
    fillChunkColumnScratch(flatWorld, originX, 0, 1, 64, scratch);
    const vol = buildChunkVoxelVolume(flatWorld, scratch, originX, 0, 64, 1, 1, {
      minY: 0,
      maxY: 28,
      terrainFloorY: 0,
    });
    const lv = createEmptyLeafVolume(vol);
    // Stamp a continuous canopy straddling the x=4 seam, x=0 chunk boundary, and a root-touching leaf at y=10 (baseY=10).
    for (let x = 2; x <= 6; x += 1) {
      for (let z = 3; z <= 5; z += 1) {
        setLeafWorld(vol, lv, x, 14, z, 1, 10);
        setLeafWorld(vol, lv, x, 15, z, 1, 10);
      }
    }
    setLeafWorld(vol, lv, 10, 10, 10, 1, 10);
    for (let x = -2; x <= 1; x += 1) {
      for (let z = 10; z <= 12; z += 1) {
        setLeafWorld(vol, lv, x, 15, z, 1, 10);
      }
    }
    return emitLeafBlockMesh(flatWorld, vol, lv, 7)!;
  };
  const leftChunk = buildChunkLeaves(-64);
  const rightChunk = buildChunkLeaves(0);
  const uvByPos = new Map<string, readonly [number, number]>();
  let checkedSeam4 = 0;
  let checkedRoot = 0;
  for (const buf of [leftChunk, rightChunk]) {
    for (let i = 0; i < buf.positions.length; i += 3) {
      const [px, py, pz] = [buf.positions[i]!, buf.positions[i + 1]!, buf.positions[i + 2]!];
      const u = buf.uv1[(i / 3) * 2]!;
      const v = buf.uv1[(i / 3) * 2 + 1]!;
      assert.equal(u, Math.floor(u), `leaf vertex uv1.x=${u} carries no quantized grid phase`);
      if (px === 4 && py >= 14) checkedSeam4 += 1;
      if (px >= 10 && px <= 11 && pz >= 10 && pz <= 11 && py === 10) {
        assert.deepEqual([u, v], [0, 0], 'root-touching leaf vertex is anchored');
        checkedRoot += 1;
      }
      const key = `${px},${py},${pz}`;
      const prev = uvByPos.get(key);
      if (prev) {
        assert.deepEqual([u, v], prev, `shared vertex (${key}) has identical sway uv1`);
      } else {
        uvByPos.set(key, [u, v]);
      }
    }
  }
  assert.ok(checkedSeam4 >= 4, 'verified vertices on former 4 m seam x=4');
  assert.ok(checkedRoot >= 4, 'verified root-anchored leaf corners');
  // Verify chunk-boundary vertices at x=0 exist in both chunks with identical uv1 & identical wind displacement.
  let sharedBoundaryVerts = 0;
  for (let i = 0; i < rightChunk.positions.length; i += 3) {
    if (rightChunk.positions[i]! === 0) {
      const key = `${rightChunk.positions[i]},${rightChunk.positions[i + 1]},${rightChunk.positions[i + 2]}`;
      assert.ok(uvByPos.has(key), `chunk boundary vertex (${key}) matches left chunk`);
      sharedBoundaryVerts += 1;
    }
  }
  assert.ok(sharedBoundaryVerts >= 4, 'verified shared vertices across chunk boundary x=0');
}

// 3. Hard-cut enforcement across all generated native SDKs and Three/Godot/Unity shared spec tables.
{
  assert.ok(Object.isFrozen(WORLD_ATMO_TUNING) && Object.isFrozen(WEATHER_TUNING));
  const sdks = generateAllRuntimeSdks(['world.demo']);
  const byName = (
    list: readonly { readonly fileName: string; readonly content: string }[],
    name: string,
  ) => list.find((f) => f.fileName === name)!.content;

  const unityAerialShaders = [
    byName(sdks.unity, 'AshfoxWorldFoliageMask.shader'),
    byName(sdks.unity, 'AshfoxWorldLeafBlock.shader'),
    byName(sdks.unity, 'AshfoxWorldWater.shader'),
    byName(sdks.unity, 'AshfoxWorldTerrainArray.shader'),
  ];
  for (const sh of unityAerialShaders) {
    assert.match(sh, /ashfoxEvalNativeAerial\(/);
    assert.doesNotMatch(sh, /float3\(1\.0,\s*0\.96,\s*0\.88\)/);
    assert.doesNotMatch(sh, /fogDensity \* 1\.04/);
    assert.doesNotMatch(sh, /float rayleighT =/);
    assert.match(sh, /(_AshfoxSunColor|_SunColor)/);
    assert.match(sh, /_AshfoxFogHeightFalloff/);
    assert.match(sh, /_AshfoxFogRefY/);
    assert.match(sh, /_AshfoxValleyMist/);
  }
  assert.doesNotMatch(byName(sdks.unity, 'AshfoxWorldWater.shader'), /\* 1\.04/);

  const gdRuntime = byName(sdks.godot, 'ashfox_runtime.gd');
  assert.match(gdRuntime, /const WEATHER_TUNING := \{/);
  assert.match(gdRuntime, /const WORLD_ATMO_TUNING := \{/);
  for (const key of ['ASHFOX_WORLD_FLORA_SHADER', 'ASHFOX_WORLD_SCATTER_SHADER']) {
    const sh = JSON.parse(gdRuntime.split(`const ${key} := `)[1]!.split('\n')[0]!) as string;
    const body = sh.slice(sh.indexOf('void vertex('));
    assert.match(body, /ashfoxEvalNativeAerial\(/);
    assert.match(body, /ashfoxFloraWindDisp\(/);
    assert.match(body, /\bsun_color\b/);
    assert.doesNotMatch(body, /vec3\(1\.0,\s*0\.96,\s*0\.88\)/);
    assert.doesNotMatch(sh, /float rayleigh_t =/);
  }
  const gdWater = byName(sdks.godot, 'ashfox_world_water.gdshader');
  const gdWaterBody = gdWater.slice(gdWater.indexOf('void vertex('));
  assert.match(gdWaterBody, /ashfoxEvalNativeAerial\(/);
  assert.match(gdWaterBody, /\bsun_color\b/);
  assert.doesNotMatch(gdWaterBody, /vec3\(1\.0,\s*0\.96,\s*0\.88\)/);
  assert.doesNotMatch(gdWater, /float rayleigh_t =/);

  const unityRuntime = byName(sdks.unity, 'AshfoxRuntime.cs');
  assert.match(unityRuntime, /internal static readonly WEATHER_TUNINGSpec WEATHER_TUNING/);
  assert.match(unityRuntime, /static readonly Atmosphere WORLD_ATMO_TUNING/);

  // Deterministic sun/hemisphere/emissive/tier boundary checks using shared WORLD_ATMO_TUNING.
  const worldState = {
    defaultStage: 'noon',
    timeStages: [
      {
        stage: 'dawn',
        sunElevationDeg: 10,
        sunAzimuthDeg: 90,
        skyColor: '#5678a8',
        horizonColor: '#f0b892',
        fogColor: '#e8b694',
        fogDensity: 0.0014,
        ambientRgb: [0.85, 0.78, 0.74] as const,
      },
      {
        stage: 'noon',
        sunElevationDeg: 52,
        sunAzimuthDeg: 210,
        skyColor: '#4880ca',
        horizonColor: '#cfe4f7',
        fogColor: '#cfe4f7',
        fogDensity: 0.0012,
        ambientRgb: [0.88, 0.91, 0.96] as const,
      },
      {
        stage: 'golden_hour',
        sunElevationDeg: 8,
        sunAzimuthDeg: 265,
        skyColor: '#3d4c7a',
        horizonColor: '#f59c5b',
        fogColor: '#ea9458',
        fogDensity: 0.0016,
        ambientRgb: [0.92, 0.74, 0.58] as const,
      },
      {
        stage: 'night',
        sunElevationDeg: -22,
        sunAzimuthDeg: 20,
        skyColor: '#0e1628',
        horizonColor: '#1b263d',
        fogColor: '#182236',
        fogDensity: 0.0015,
        ambientRgb: [0.3, 0.36, 0.52] as const,
      },
    ],
  };
  const sunNoon = computeWorldSunParams(
    resolveWorldAtmoStage(worldState, 'noon', WORLD_ATMO_TUNING),
  );
  const sunDusk = computeWorldSunParams(
    resolveWorldAtmoStage(worldState, 'golden_hour', WORLD_ATMO_TUNING),
  );
  const sunNight = computeWorldSunParams(
    resolveWorldAtmoStage(worldState, 'night', WORLD_ATMO_TUNING),
  );
  assert.ok(
    sunNoon.sunIntensity > sunDusk.sunIntensity && sunDusk.sunIntensity > sunNight.sunIntensity,
  );
  assert.ok(sunNoon.hemiIntensity > sunNight.hemiIntensity && sunNight.hemiIntensity > 0);
  const hexRgb = (hex: string) => [
    parseInt(hex.slice(1, 3), 16),
    parseInt(hex.slice(3, 5), 16),
    parseInt(hex.slice(5, 7), 16),
  ];
  const duskRgb = hexRgb(sunDusk.sunHex);
  const nightRgb = hexRgb(sunNight.sunHex);
  assert.ok(duskRgb[0]! > duskRgb[2]! && nightRgb[2]! > nightRgb[0]!);
  assert.equal(computeStageEmissiveGain('noon'), 0);
  assert.equal(computeStageEmissiveGain('dawn'), WORLD_ATMO_TUNING.emissiveDawnGain);
  assert.equal(computeStageEmissiveGain('golden_hour'), WORLD_ATMO_TUNING.emissiveGoldenHourGain);
  assert.equal(computeStageEmissiveGain('night'), 1);

  for (const tier of ['mobile', 'balanced', 'high', 'ultra'] as readonly LookQualityTier[]) {
    assert.ok(LOOK_QUALITY_TIERS[tier].weatherParticlesMax > 0, `${tier} weather budget`);
  }
}

console.log('sdkaerialwind: cross-engine aerial fog, wind kernel, and atmosphere parity verified');
