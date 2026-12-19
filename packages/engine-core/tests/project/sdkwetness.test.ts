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
  type AshfoxWorldManifest,
} from '../../../../packages/library/sdk/three/adapters/v185';
import { environment } from '../../src/compiler/world/weather';
import {
  buildWorldChunkArtifact,
  buildWorldGltfBundle,
} from '../../src/export/targets/gltf/world/worldGltf';
import { readWorldManifest } from '../../../../packages/library/sdk/spec/worldManifest';
import { parseWorldSource } from '../../src/project/world';
import {
  emitGlslCore,
  gf,
  probeSwitch,
  runBrowserModule,
  runWebgl2Probes,
  THREE_TEST_PRELUDE,
} from '../support/chromeHarness';
import { district } from '../support/district';
import { parseGlb, readAccessor } from '../support/glb';
import { compileWithStdLook, testWorldAmbient } from '../support/look';
import { registerTest } from '../support/pending';
import { STD_AMBIENT_PATH, STD_AMBIENT_SOURCE } from '../support/worldparticles';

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

// 2. Real Chrome WebGL2 execution of wetness, shore-wetness & PBR ripple kernels + compiled puddle targets.
const compilePuddle = (ambSrc: string) => {
  const f = 'puddle_targets.ashfox';
  const u = parseWorldSource(
    `ashfox 1\nworld p {\n  terrain { size = 64u; chunk_size = 64u; seed = 7; hydrology { rivers = 0; lakes = false; } }\n  region c { landform = continent; at = (0, 0); radius = 28; elevation = 8; climate = temperate; blend = 6; }\n}`,
    f,
  );
  const b = buildWorldGltfBundle(
    compileWithStdLook(
      u,
      { file: f, structures: new Map() },
      testWorldAmbient(f, new Map([[STD_AMBIENT_PATH, ambSrc]])),
    ),
  );
  return {
    manifest: readWorldManifest(JSON.parse(b.manifestJson)) as AshfoxWorldManifest,
    horizonB64: Buffer.from(b.horizonGlbBytes).toString('base64'),
  };
};
const puddleCfg = (id: string, extra: string) =>
  `export design ${id} : weather_preset { label = ${id}; climates = [temperate]; fog = 1; wind = 1; cloud = 1; precipitation = rain; intensity = 1; wetness = 1; ripple_rate = 1; ${extra} }`;
const puddleRes = compilePuddle(
  STD_AMBIENT_SOURCE.replace(
    /}\s*$/,
    `${puddleCfg('p_dry', 'puddle_level = 0;')}\n${puddleCfg('p_high', 'puddle_level = 0.8;')}\n${puddleCfg('p_omit', '')}\n}`,
  ),
);
const defRain = compilePuddle(
  STD_AMBIENT_SOURCE.replace(
    'effect = rain; impact = splash;',
    'effect = rain; impact = splash; puddle_level = 0.321111111111111;',
  ),
);
const presetOf = (m: typeof puddleRes.manifest, id: string) =>
  m.worldState!.weatherPresets.find((w) => w.preset === id)!;
assert.deepEqual(
  [
    presetOf(puddleRes.manifest, 'p_dry').response?.puddleLevel,
    presetOf(puddleRes.manifest, 'p_high').response?.puddleLevel,
    'puddleLevel' in presetOf(puddleRes.manifest, 'p_omit').response!,
    presetOf(defRain.manifest, 'rain').response?.puddleLevel,
  ],
  [0, 0.8, false, 0.321111111111111],
);

registerTest(
  (async () => {
    const loaderRes = await runBrowserModule<
      {
        dry: number;
        high: number;
        highSplit: number;
        omit: number;
        rain: number;
        drain: number;
        restored: number;
        refRestored: number;
        glErr: number;
      },
      unknown
    >(
      `
      import * as THREE from 'three';
      import { GLTFLoader } from 'three/examples/jsm/loaders/GLTFLoader.js';
      import { MeshoptDecoder } from 'meshoptimizer';
      import { WetnessController } from './packages/library/sdk/spec/wetness';
      import { createAshfoxRuntime } from './packages/library/sdk/three/adapters/v185';
      ${THREE_TEST_PRELUDE}
      export async function run(p: { manifest: Record<string, unknown>; horizonB64: string }) {
        await MeshoptDecoder.ready;
        const horizonUrl = b64Blob(p.horizonB64), renderer = new THREE.WebGLRenderer({ antialias: false });
        const cam = new THREE.PerspectiveCamera(60, 1, 0.1, 200), loader = new GLTFLoader().setMeshoptDecoder(MeshoptDecoder);
        const runSeq = async (seq: [string, number][]) => {
          const rt = createAshfoxRuntime({ scene: new THREE.Scene(), loader, renderer });
          const w = await rt.loadWorld('p', { manifest: { ...p.manifest, horizonFile: horizonUrl, chunks: [] } as never, enableAtmosphere: true, streamSidecars: false });
          let pre = w.getWetness();
          for (const [id, dt] of seq) { pre = w.getWetness(); w.setWeather(id); w.update(dt, cam); }
          const v = w.atmosphere!.getWetnessUniforms().uAshfoxPuddleCoverage.value;
          w.dispose(); rt.dispose(); return { pre, v };
        };
        try {
          const [dry, high, highSplit, omit, rain, drain, rest] = await Promise.all([
            runSeq([['p_dry', 120]]), runSeq([['p_high', 120]]), runSeq([['p_high', 60], ['p_high', 60]]),
            runSeq([['p_omit', 120]]), runSeq([['rain', 240]]), runSeq([['p_high', 120], ['p_dry', 60]]), runSeq([['p_high', 120], ['p_omit', 60]]),
          ]);
          const ref = new WetnessController(rest.pre);
          const rows = (p.manifest.worldState as { weatherPresets: { preset: string; precipKind: 'rain'; precipIntensity?: number; response?: { wetness: number; rain?: number; puddleLevel?: number; rippleRate?: number } }[] }).weatherPresets;
          ref.applyProfile(rows.find((r) => r.preset === 'p_omit')!);
          return { dry: dry.v, high: high.v, highSplit: highSplit.v, omit: omit.v, rain: rain.v, drain: drain.v, restored: rest.v, refRestored: ref.update(60).puddleCoverage, glErr: renderer.getContext().getError() };
        } finally { URL.revokeObjectURL(horizonUrl); renderer.dispose(); renderer.forceContextLoss(); }
      }
      `,
      puddleRes,
    );
    const expHigh = 0.8 * (1 - Math.exp(-2));
    assert.ok(loaderRes.glErr === 0 && loaderRes.dry === 0 && loaderRes.rain > 0.5);
    assert.ok(
      Math.abs(loaderRes.high - expHigh) < 1e-12 &&
        Math.abs(loaderRes.highSplit - loaderRes.high) < 1e-12,
    );
    assert.ok(
      Math.abs(loaderRes.omit - 0.6389423960552447) < 1e-12 &&
        Math.abs(loaderRes.drain - expHigh * Math.exp(-0.25)) < 1e-12 &&
        Math.abs(loaderRes.restored - loaderRes.refRestored) < 1e-12,
    );
    console.log(
      `sdkwetness: loader puddle dry=${loaderRes.dry} high=${loaderRes.high} split=${loaderRes.highSplit} omit=${loaderRes.omit} rain=${loaderRes.rain} drain=${loaderRes.drain} restored=${loaderRes.restored}`,
    );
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
