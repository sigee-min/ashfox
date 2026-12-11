import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import * as THREE from 'three';
import { WORLD_WATER_TUNING } from '../../../../library/sdk/spec/water';
import type { ResolvedWater } from '../../../../library/sdk/spec/worldManifest';
import {
  createAshfoxWaterMaterial,
  mountAshfoxWorldWater,
} from '../../../../library/sdk/three/adapters/v185';
import {
  bindChunkWaterMeshes,
  readMeshWaterConfig,
} from '../../../../library/sdk/three/core/worldFlora';
import { buildWorldGltfBundle } from '../../src/export/targets/gltf/world/worldGltf';
import { readWorldManifest } from '../../src/export/targets/gltf/world/worldManifest';
import { parseWorldSource } from '../../src/project/world';
import { evaluateKernel } from '../support/glslkernel';
import { compileWithStdLook, testWorldWater } from '../support/look';

const REPO_ROOT = path.resolve(__dirname, '../../../..');

const WORLD_BASE = (extra = ''): string => `ashfox 1
world water_probe {
  terrain { size = 128u; chunk_size = 64u; seed = 7; hydrology { rivers = 2; lakes = true; } }
  region peak { landform = ridged_spire; at = (0, 0); radius = 48; elevation = 24; climate = tundra; blend = 16; }
  region basin { landform = continent; at = (0, 0); radius = 90; elevation = 4; climate = temperate; blend = 0; }
${extra}
}
`;

const parseGlbJson = (glb: Uint8Array) => {
  const len = new DataView(glb.buffer, glb.byteOffset, glb.byteLength).getUint32(12, true);
  return JSON.parse(new TextDecoder().decode(glb.subarray(20, 20 + len))) as {
    materials?: {
      name?: string;
      extras?: { ashfoxWater?: { bodyIndex?: number; flowSpeed?: number } };
    }[];
    meshes?: { name?: string; primitives: { material?: number }[] }[];
  };
};

// 1. Multi-body chunk/horizon GLB export and Three.js water mounting/streaming.
const testMultiBodyExportAndThreeBinding = (): void => {
  const baseWorld = (extra = ''): string => `ashfox 1
world multibody_probe {
  terrain { size = 64u; chunk_size = 64u; seed = 7; edge = ocean; hydrology { rivers = 1; lakes = true; } }
  region peak { landform = ridged_spire; at = (0, 0); radius = 28; elevation = 24; climate = tundra; blend = 10; }
  region basin { landform = continent; at = (0, 0); radius = 44; elevation = 4; climate = temperate; blend = 0; }
${extra}}
`;
  const probe = compileWithStdLook(parseWorldSource(baseWorld(), 'multibody_probe.ashfox'));
  const seaIdx = probe.water.findIndex((w) => w.id === 'sea');
  const otherBody = probe.water.find((w) => w.id !== 'sea');
  assert.ok(seaIdx >= 0 && otherBody, 'fixture has sea and at least one inland water body');

  const tuned = compileWithStdLook(
    parseWorldSource(
      baseWorld(
        `  water sea { preset = deep_ocean; foam_style = surf; choppiness = 0.85; }\n` +
          `  water ${otherBody.id} { preset = swamp; clarity = 0.25; foam_strength = 0.75; }\n`,
      ),
      'multibody_probe.ashfox',
    ),
  );
  const bundle = buildWorldGltfBundle(tuned, { water: { flowSpeed: 0 } });
  const manifest = readWorldManifest(JSON.parse(bundle.manifestJson));
  const mSeaIdx = manifest.water!.findIndex((w) => w.id === 'sea');
  const mOtherIdx = manifest.water!.findIndex((w) => w.id === otherBody.id);
  assert.equal(manifest.waterFlowSpeed, 0);
  assert.notEqual(mSeaIdx, mOtherIdx);

  // Chunk GLB carries distinct water materials with distinct bodyIndex values across LODs.
  const chunkGltf = parseGlbJson(bundle.chunks[0]!.glbBytes);
  const chunkWaterBodyIndices = new Set(
    (chunkGltf.materials ?? [])
      .filter((m) => m.name === 'world_water' || m.name === 'world_water_cascade')
      .map((m) => m.extras?.ashfoxWater?.bodyIndex),
  );
  assert.ok(
    chunkWaterBodyIndices.has(mSeaIdx) && chunkWaterBodyIndices.has(mOtherIdx),
    `chunk GLB must export both bodyIndex=${mSeaIdx} and ${mOtherIdx}, got ${[...chunkWaterBodyIndices]}`,
  );
  const waterPrimitiveMaterials = (doc: ReturnType<typeof parseGlbJson>, meshName: string) => {
    const mesh = doc.meshes?.find((m) => m.name === meshName);
    assert.ok(mesh, meshName);
    return mesh.primitives.map((p) => {
      const material = doc.materials?.[p.material ?? -1];
      assert.ok(material?.extras?.ashfoxWater);
      return material;
    });
  };
  for (const lod of ['lod0', 'lod1', 'lod2']) {
    const indices = waterPrimitiveMaterials(chunkGltf, `c_0_0_${lod}_water`).map(
      (m) => m.extras!.ashfoxWater!.bodyIndex,
    );
    assert.ok(indices.includes(mSeaIdx), `chunk ${lod} preserves sea bodyIndex=${mSeaIdx}`);
  }

  const horizonGltf = parseGlbJson(bundle.horizonGlbBytes);
  const makeWaterMesh = ({
    name,
    extras,
  }: ReturnType<typeof waterPrimitiveMaterials>[number]): THREE.Mesh => {
    const mat = new THREE.MeshStandardMaterial({ name });
    mat.userData.ashfoxWater = extras!.ashfoxWater;
    return new THREE.Mesh(new THREE.PlaneGeometry(4, 4), mat);
  };
  const findBody = (materials: ReturnType<typeof waterPrimitiveMaterials>, bodyIndex: number) => {
    const m = materials.find((mat) => mat.extras?.ashfoxWater?.bodyIndex === bodyIndex);
    assert.ok(m, `water mesh for body ${bodyIndex}`);
    return m;
  };
  const horizon = waterPrimitiveMaterials(horizonGltf, 'multibody_probe_horizon_water');
  const root = new THREE.Group();
  root.userData.worldMeta = manifest;
  const horizonSea = makeWaterMesh(findBody(horizon, mSeaIdx));
  const horizonOther = makeWaterMesh(findBody(horizon, mOtherIdx));
  root.add(horizonSea, horizonOther);
  const mounted = mountAshfoxWorldWater(root);
  const seaMat = horizonSea.material as THREE.ShaderMaterial;
  const otherMat = horizonOther.material as THREE.ShaderMaterial;
  assert.notEqual(seaMat, otherMat, 'distinct water bodies receive distinct ShaderMaterials');
  assert.deepEqual((seaMat.uniforms.uWaterAbsorbCoeff!.value as THREE.Vector3).toArray(), [
    ...manifest.water![mSeaIdx]!.extinctionPerMeter,
  ]);
  assert.deepEqual((otherMat.uniforms.uWaterAbsorbCoeff!.value as THREE.Vector3).toArray(), [
    ...manifest.water![mOtherIdx]!.extinctionPerMeter,
  ]);
  assert.equal(seaMat.uniforms.uFoamStyle!.value, 2, 'sea uses surf foam style');
  assert.equal(otherMat.uniforms.uFoamStyle!.value, 0, 'swamp uses none foam style');
  assert.equal(seaMat.uniforms.uChoppiness!.value, 0.85, 'sea binds authored choppiness');

  assert.equal(seaMat.uniforms.uFlowSpeed!.value, 0, 'horizon honors exported sea flow speed');
  assert.equal(otherMat.uniforms.uFlowSpeed!.value, 0, 'horizon honors exported inland flow speed');

  const streamedChunk = new THREE.Group();
  const lod0 = waterPrimitiveMaterials(chunkGltf, 'c_0_0_lod0_water');
  const lod0Sea = makeWaterMesh(findBody(lod0, mSeaIdx));
  const lod0Other = makeWaterMesh(findBody(lod0, mOtherIdx));
  const cascadeMat = findBody(lod0, mOtherIdx);
  const cascade = makeWaterMesh({ ...cascadeMat, name: 'world_water_cascade' });
  streamedChunk.add(lod0Sea, lod0Other, cascade);
  root.add(streamedChunk);
  const mountChunk = (root.userData as { __ashfoxWaterMountChunk?: (c: THREE.Object3D) => void })
    .__ashfoxWaterMountChunk;
  assert.ok(mountChunk, 'mountAshfoxWorldWater exposes __ashfoxWaterMountChunk');
  mountChunk(streamedChunk);
  assert.equal(lod0Sea.material, seaMat, 'streamed sea uses the horizon look and flow speed');
  assert.equal(
    lod0Other.material,
    otherMat,
    'streamed inland water uses the horizon look and flow speed',
  );
  assert.equal(seaMat.uniforms.uFlowSpeed!.value, 0);
  assert.equal(otherMat.uniforms.uFlowSpeed!.value, 0);
  const mountedCascade = cascade.material as THREE.ShaderMaterial;
  assert.equal(mountedCascade.name, 'world_water_cascade');
  assert.equal(mountedCascade.uniforms, otherMat.uniforms);
  mounted.dispose();

  // world.ts loader helper bindChunkWaterMeshes preserves per-mesh bodyIndex across material swaps.
  const chunkForWorld = new THREE.Group();
  const wSea = makeWaterMesh(findBody(lod0, mSeaIdx));
  const wOther = makeWaterMesh(findBody(lod0, mOtherIdx));
  chunkForWorld.add(wSea, wOther);
  const set = new Set<THREE.Mesh>();
  bindChunkWaterMeshes(chunkForWorld, set, new THREE.MeshBasicMaterial());
  assert.equal(readMeshWaterConfig(wSea)?.bodyIndex, mSeaIdx);
  assert.equal(readMeshWaterConfig(wOther)?.bodyIndex, mOtherIdx);
};

// 2. Resolved extinction (marine override + freshwater clarity override) and foamStyle/choppiness shader outputs.
const testResolvedExtinctionAndFoamControls = (): void => {
  const fragSrc = fs.readFileSync(
    path.join(REPO_ROOT, 'library/sdk/three/adapters/v185/shaders/worldWater.frag.glsl'),
    'utf8',
  );
  const vertSrc = fs.readFileSync(
    path.join(REPO_ROOT, 'library/sdk/three/adapters/v185/shaders/worldWater.vert.glsl'),
    'utf8',
  );
  const opticsCore = fs.readFileSync(
    path.join(REPO_ROOT, 'library/sdk/shader-core/waterOptics.core.glsl'),
    'utf8',
  );
  assert.match(
    fragSrc,
    /vec3 extinction = uUseResolvedExtinction > 0\.5\s*\?\s*mix\(uWaterShoreAbsorbCoeff, uWaterAbsorbCoeff, marine\)\s*:\s*ashfoxWaterExtinction\(/,
    'fragment shader blends compiled per-body shore and marine extinction',
  );
  assert.match(vertSrc, /uniform float uChoppiness;/);
  assert.match(fragSrc, /uniform float uFoamStyle;/);
  assert.match(fragSrc, /uniform float uFoamBandWidthM;/);
  assert.match(fragSrc, /uniform float uFoamPersistenceS;/);
  assert.match(fragSrc, /uniform float uChoppiness;/);

  const lib = testWorldWater('extinction_probe.ashfox');
  const murky: ResolvedWater = {
    id: 'sea',
    kind: 'ocean',
    ...lib.presets.murky_pond,
    godRayStrength: WORLD_WATER_TUNING.defaultGodRayStrength,
    underwaterClarity: WORLD_WATER_TUNING.defaultUnderwaterClarity,
  };
  const marineMat = createAshfoxWaterMaterial(new Set(), undefined, { resolved: murky });
  assert.equal(marineMat.uniforms.uUseResolvedExtinction!.value, 1);

  // Marine override: resolved path uses murky extinctionPerMeter directly, NOT fixed marine extinction.
  const bl = (ext: readonly number[]) =>
    evaluateKernel(opticsCore, 'ashfoxBeerLambert', [[...ext], 2]) as readonly number[];
  const legacyExt = (ext: readonly number[], marine: number, clarity: number) =>
    evaluateKernel(opticsCore, 'ashfoxWaterExtinction', [
      [...ext],
      [...WORLD_WATER_TUNING.marineExtinctionPerMeter],
      marine,
      clarity,
    ]) as readonly number[];
  const resolvedMarineTransmit = bl(murky.extinctionPerMeter);
  const legacyMarineTransmit = bl(legacyExt(murky.extinctionPerMeter, 1.0, murky.clarity));
  assert.ok(
    Math.abs(resolvedMarineTransmit[2]! - legacyMarineTransmit[2]!) > 0.5,
    `marine override must use authored extinction (blue transmit ${resolvedMarineTransmit[2]} vs ${legacyMarineTransmit[2]})`,
  );

  // Freshwater clarity override: compiler already scaled extinctionPerMeter; shader does not rescale twice.
  const freshBase = compileWithStdLook(parseWorldSource(WORLD_BASE(), 'water_probe.ashfox'));
  const riverId = freshBase.water[0]!.id;
  const freshClarity = compileWithStdLook(
    parseWorldSource(WORLD_BASE(`  water ${riverId} { clarity = 0.2; }`), 'water_probe.ashfox'),
  );
  const bodyLowClarity = freshClarity.water.find((b) => b.id === riverId)!;
  const singleScaledTransmit = bl(bodyLowClarity.extinctionPerMeter);
  const doubleScaledTransmit = bl(
    legacyExt(bodyLowClarity.extinctionPerMeter, 0.0, bodyLowClarity.clarity),
  );
  assert.ok(
    singleScaledTransmit[1]! > doubleScaledTransmit[1]! + 0.05,
    'resolved freshwater clarity must not double-scale extinction',
  );
  marineMat.dispose();

  // Foam style changes at fixed foamStrength: swamp ('none') suppresses surface foam completely.
  const baseBody: ResolvedWater = {
    id: 'falls_0',
    kind: 'waterfall',
    ...lib.presets.swamp,
    foamStrength: 0.75,
    godRayStrength: WORLD_WATER_TUNING.defaultGodRayStrength,
    underwaterClarity: WORLD_WATER_TUNING.defaultUnderwaterClarity,
  };
  const styles = ['none', 'contact', 'surf', 'rapids'] as const;
  const styleCodes = styles.map((foamStyle) => {
    const m = createAshfoxWaterMaterial(new Set(), undefined, {
      resolved: { ...baseBody, foamStyle },
    });
    const code = m.uniforms.uFoamStyle!.value as number;
    assert.equal(m.uniforms.uFoamStrength!.value, 0.75, 'foamStrength stays fixed');
    assert.equal(m.uniforms.uFoamBandWidthM!.value, baseBody.foamBandWidthM);
    assert.equal(m.uniforms.uFoamPersistenceS!.value, baseBody.foamPersistenceS);
    assert.equal(m.uniforms.uChoppiness!.value, baseBody.choppiness);
    m.dispose();
    return code;
  });
  assert.deepEqual(styleCodes, [0, 1, 2, 3], 'foamStyle encodes distinct shader codes');

  // Exercise the exact shader kernels with positive wisp, crest and impact inputs independently.
  const scale = (style: number) =>
    evaluateKernel(fragSrc, 'ashfoxWaterFoamScale', [style, baseBody.foamStrength, 0.65]);
  const surfaceWeight = (style: number) =>
    Number(
      evaluateKernel(fragSrc, 'ashfoxSurfaceFoamWeight', [0.35, 0.3, 0.2, scale(style), style]),
    );
  assert.equal(surfaceWeight(0), 0);
  assert.ok(surfaceWeight(1) > 0);
  assert.ok(surfaceWeight(2) > surfaceWeight(1) && surfaceWeight(3) > surfaceWeight(1));
  assert.match(fragSrc, /ashfoxCascadeFoamWeight\(fallFoam, crestFoam, impactFoam, foamScale\)/);
  for (const masks of [
    [1, 0, 0],
    [0, 1, 0],
    [0, 0, 1],
  ]) {
    const none = evaluateKernel(fragSrc, 'ashfoxCascadeFoamWeight', [...masks, scale(0)]);
    const rapids = evaluateKernel(fragSrc, 'ashfoxCascadeFoamWeight', [...masks, scale(3)]);
    assert.equal(none, 0, 'none disables waterfall foam at positive strength');
    assert.ok(Number(rapids) > 0, 'rapids retains waterfall foam at the same strength');
  }
};

testMultiBodyExportAndThreeBinding();
testResolvedExtinctionAndFoamControls();
console.log('worldwaterbind tests ok');
