import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import * as THREE from 'three';
import { WORLD_WATER_TUNING } from '../../../../packages/library/sdk/spec/water';
import type { ResolvedWater } from '../../../../packages/library/sdk/spec/worldManifest';
import {
  createAshfoxWaterMaterial,
  mountAshfoxWorldWater,
} from '../../../../packages/library/sdk/three/adapters/v185';
import {
  bindChunkWaterMeshes,
  readMeshWaterConfig,
} from '../../../../packages/library/sdk/three/core/worldFlora';
import { buildWorldGltfBundle } from '../../src/export/targets/gltf/world/worldGltf';
import { readWorldManifest } from '../../src/export/targets/gltf/world/worldManifest';
import { countDistinctWaterLooks } from '../../src/export/targets/gltf/world/worldWaterBody';
import { parseWorldSource } from '../../src/project/world';
import { evaluateKernel } from '../support/glslkernel';
import { compileWithStdLook, testWorldWater } from '../support/look';
import { readGlbWaterVertices } from '../support/winding';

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
      doubleSided?: boolean;
      extras?: { ashfoxWater?: { bodyIndex?: number; flowSpeed?: number } };
    }[];
    meshes?: {
      name?: string;
      primitives: { attributes?: Record<string, number>; material?: number }[];
    }[];
  };
};

const multiBodyWorld = (extra = ''): string => `ashfox 1
world multibody_probe {
  terrain { size = 64u; chunk_size = 64u; seed = 7; edge = ocean; hydrology { rivers = 1; lakes = true; } }
  region peak { landform = ridged_spire; at = (0, 0); radius = 24; elevation = 48; climate = tundra; blend = 6; }
  region basin { landform = continent; at = (0, 0); radius = 44; elevation = 4; climate = temperate; blend = 0; }
${extra}}
`;

const waterPrimitives = (doc: ReturnType<typeof parseGlbJson>, meshName: string) => {
  const mesh = doc.meshes?.find((m) => m.name === meshName);
  assert.ok(mesh, meshName);
  return mesh.primitives.map((p) => {
    const material = doc.materials?.[p.material ?? -1];
    assert.ok(material?.extras?.ashfoxWater);
    return { material, attributes: p.attributes ?? {} };
  });
};

const testSharedWaterLookSidedness = (): void => {
  const world = compileWithStdLook(
    parseWorldSource(
      multiBodyWorld('  water { preset = alpine_stream; }\n'),
      'multibody_probe.ashfox',
    ),
  );
  assert.ok(
    world.water.some((body) => body.kind === 'waterfall'),
    'fixture has a waterfall',
  );
  assert.equal(countDistinctWaterLooks(world.water), 1, 'all water bodies share a resolved look');

  const bundle = buildWorldGltfBundle(world);
  for (const [glb, meshName, nodeSuffix] of [
    [bundle.chunks[0]!.glbBytes, 'c_0_0_lod0_water', '_LOD0_water'],
    [bundle.horizonGlbBytes, 'multibody_probe_horizon_water', '_horizon_water'],
  ] as const) {
    const primitives = waterPrimitives(parseGlbJson(glb), meshName);
    assert.deepEqual(
      primitives.map(({ material }) => [
        material.name,
        material.extras!.ashfoxWater!.bodyIndex,
        material.doubleSided,
      ]),
      [
        ['world_water', 0, true],
        ['world_water_cascade', 0, false],
      ],
      `${meshName} preserves surface and cascade sidedness for the same look`,
    );
    assert.ok(
      readGlbWaterVertices(glb, nodeSuffix).some((v) => v.cascY > 0.05),
      `${meshName} contains waterfall geometry`,
    );
  }
};

// 1. Multi-body chunk/horizon GLB export and Three.js water mounting/streaming.
const testMultiBodyExportAndThreeBinding = (): void => {
  const probe = compileWithStdLook(parseWorldSource(multiBodyWorld(), 'multibody_probe.ashfox'));
  const seaIdx = probe.water.findIndex((w) => w.id === 'sea');
  const riverBody = probe.water.find((w) => w.kind === 'stream' || w.kind === 'river');
  const fallBody = probe.water.find((w) => w.kind === 'waterfall');
  assert.ok(
    seaIdx >= 0 && riverBody && fallBody,
    'fixture has sea, feeding river, and real waterfall',
  );

  const tuned = compileWithStdLook(
    parseWorldSource(
      multiBodyWorld(
        `  water sea { preset = deep_ocean; foam_style = surf; choppiness = 0.85; }\n` +
          `  water ${riverBody.id} { preset = swamp; clarity = 0.25; foam_strength = 0.75; }\n` +
          `  water ${fallBody.id} { preset = alpine_stream; foam_style = rapids; foam_strength = 0.9; }\n`,
      ),
      'multibody_probe.ashfox',
    ),
  );
  const bundle = buildWorldGltfBundle(tuned, { water: { flowSpeed: 0 } });
  const manifest = readWorldManifest(JSON.parse(bundle.manifestJson));
  const mSeaIdx = manifest.water!.findIndex((w) => w.id === 'sea');
  const mRiverIdx = manifest.water!.findIndex((w) => w.id === riverBody.id);
  const mFallIdx = manifest.water!.findIndex((w) => w.id === fallBody.id);
  assert.equal(manifest.waterFlowSpeed, 0);
  assert.equal(new Set([mSeaIdx, mRiverIdx, mFallIdx]).size, 3);

  // Chunk GLB carries distinct water materials with distinct bodyIndex values across LODs.
  const chunkGltf = parseGlbJson(bundle.chunks[0]!.glbBytes);
  const chunkWaterBodyIndices = new Set(
    (chunkGltf.materials ?? [])
      .filter((m) => m.name === 'world_water' || m.name === 'world_water_cascade')
      .map((m) => m.extras?.ashfoxWater?.bodyIndex),
  );
  assert.ok(
    chunkWaterBodyIndices.has(mSeaIdx) &&
      chunkWaterBodyIndices.has(mRiverIdx) &&
      chunkWaterBodyIndices.has(mFallIdx),
    `chunk GLB must export sea=${mSeaIdx}, river=${mRiverIdx}, fall=${mFallIdx}, got ${[...chunkWaterBodyIndices]}`,
  );
  for (const lod of ['lod0', 'lod1', 'lod2']) {
    const indices = waterPrimitives(chunkGltf, `c_0_0_${lod}_water`).map(
      (p) => p.material.extras!.ashfoxWater!.bodyIndex,
    );
    assert.ok(indices.includes(mSeaIdx), `chunk ${lod} preserves sea bodyIndex=${mSeaIdx}`);
  }

  const horizonGltf = parseGlbJson(bundle.horizonGlbBytes);
  const makeWaterMesh = ({
    material: { name, extras },
  }: ReturnType<typeof waterPrimitives>[number]): THREE.Mesh => {
    const mat = new THREE.MeshStandardMaterial({ name });
    mat.userData.ashfoxWater = extras!.ashfoxWater;
    return new THREE.Mesh(new THREE.PlaneGeometry(4, 4), mat);
  };
  const findPrim = (
    prims: ReturnType<typeof waterPrimitives>,
    bodyIndex: number,
    matName?: string,
  ) => {
    const found = prims.find(
      (p) =>
        p.material.extras?.ashfoxWater?.bodyIndex === bodyIndex &&
        (!matName || p.material.name === matName),
    );
    assert.ok(found, `water primitive for body ${bodyIndex} (${matName ?? 'any'})`);
    return found;
  };
  const horizon = waterPrimitives(horizonGltf, 'multibody_probe_horizon_water');
  const lod0 = waterPrimitives(chunkGltf, 'c_0_0_lod0_water');
  const horizonFallPrim = findPrim(horizon, mFallIdx, 'world_water_cascade');
  const lod0FallPrim = findPrim(lod0, mFallIdx, 'world_water_cascade');
  assert.ok(
    horizonFallPrim.attributes._WATER_CASCADE !== undefined,
    'horizon waterfall primitive carries _WATER_CASCADE',
  );
  assert.ok(
    lod0FallPrim.attributes._WATER_CASCADE !== undefined,
    'chunk LOD0 waterfall primitive carries _WATER_CASCADE',
  );
  for (const [label, verts] of [
    ['horizon', readGlbWaterVertices(bundle.horizonGlbBytes, '_horizon_water')],
    ['chunk LOD0', readGlbWaterVertices(bundle.chunks[0]!.glbBytes, '_LOD0_water')],
  ] as const) {
    assert.ok(
      verts.some((v) => v.cascY > 0.05),
      `${label} preserves positive cascade fall mask`,
    );
    assert.ok(
      verts.some((v) => v.cascX > 0.05),
      `${label} preserves positive cascade crest mask`,
    );
  }
  const outerOceanVerts = readGlbWaterVertices(bundle.horizonGlbBytes, '_horizon_water').filter(
    (v) => Math.abs(v.x) > 32 || Math.abs(v.z) > 32,
  );
  assert.ok(outerOceanVerts.length > 0, 'horizon includes added outer ocean geometry');
  assert.ok(
    outerOceanVerts.every((v) => v.cascX === 0 && v.cascY === 0),
    'added horizon ocean geometry carries zero cascade masks',
  );

  const root = new THREE.Group();
  root.userData.worldMeta = manifest;
  const horizonSea = makeWaterMesh(findPrim(horizon, mSeaIdx, 'world_water'));
  const horizonRiver = makeWaterMesh(findPrim(horizon, mRiverIdx, 'world_water'));
  const horizonFall = makeWaterMesh(horizonFallPrim);
  root.add(horizonSea, horizonRiver, horizonFall);
  const mounted = mountAshfoxWorldWater(root);
  const seaMat = horizonSea.material as THREE.ShaderMaterial;
  const riverMat = horizonRiver.material as THREE.ShaderMaterial;
  const fallMat = horizonFall.material as THREE.ShaderMaterial;
  assert.notEqual(seaMat, riverMat, 'distinct water bodies receive distinct ShaderMaterials');
  assert.notEqual(fallMat.uniforms, riverMat.uniforms, 'waterfall has its own look uniforms');
  assert.equal(fallMat.name, 'world_water_cascade');
  assert.deepEqual((seaMat.uniforms.uWaterAbsorbCoeff!.value as THREE.Vector3).toArray(), [
    ...manifest.water![mSeaIdx]!.extinctionPerMeter,
  ]);
  assert.deepEqual((riverMat.uniforms.uWaterAbsorbCoeff!.value as THREE.Vector3).toArray(), [
    ...manifest.water![mRiverIdx]!.extinctionPerMeter,
  ]);
  assert.deepEqual((fallMat.uniforms.uWaterAbsorbCoeff!.value as THREE.Vector3).toArray(), [
    ...manifest.water![mFallIdx]!.extinctionPerMeter,
  ]);
  assert.equal(seaMat.uniforms.uFoamStyle!.value, 2, 'sea uses surf foam style');
  assert.equal(riverMat.uniforms.uFoamStyle!.value, 0, 'swamp river uses none foam style');
  assert.equal(fallMat.uniforms.uFoamStyle!.value, 3, 'waterfall uses rapids foam style');
  assert.equal(seaMat.uniforms.uChoppiness!.value, 0.85, 'sea binds authored choppiness');

  assert.equal(seaMat.uniforms.uFlowSpeed!.value, 0, 'horizon honors exported sea flow speed');
  assert.equal(riverMat.uniforms.uFlowSpeed!.value, 0, 'horizon honors exported river flow speed');
  assert.equal(fallMat.uniforms.uFlowSpeed!.value, 0, 'horizon honors exported fall flow speed');

  const streamedChunk = new THREE.Group();
  const lod0Sea = makeWaterMesh(findPrim(lod0, mSeaIdx, 'world_water'));
  const lod0River = makeWaterMesh(findPrim(lod0, mRiverIdx, 'world_water'));
  const lod0Fall = makeWaterMesh(lod0FallPrim);
  streamedChunk.add(lod0Sea, lod0River, lod0Fall);
  root.add(streamedChunk);
  const mountChunk = (root.userData as { __ashfoxWaterMountChunk?: (c: THREE.Object3D) => void })
    .__ashfoxWaterMountChunk;
  assert.ok(mountChunk, 'mountAshfoxWorldWater exposes __ashfoxWaterMountChunk');
  mountChunk(streamedChunk);
  assert.equal(lod0Sea.material, seaMat, 'streamed sea uses the horizon look and flow speed');
  assert.equal(lod0River.material, riverMat, 'streamed river uses the horizon look and flow speed');
  assert.equal(
    lod0Fall.material,
    fallMat,
    'streamed waterfall keeps its exact horizon cascade ShaderMaterial and look',
  );
  assert.equal(seaMat.uniforms.uFlowSpeed!.value, 0);
  assert.equal(riverMat.uniforms.uFlowSpeed!.value, 0);
  assert.equal(fallMat.uniforms.uFlowSpeed!.value, 0);
  mounted.dispose();

  // world.ts loader helper bindChunkWaterMeshes preserves per-mesh bodyIndex across material swaps.
  const chunkForWorld = new THREE.Group();
  const wSea = makeWaterMesh(findPrim(lod0, mSeaIdx, 'world_water'));
  const wRiver = makeWaterMesh(findPrim(lod0, mRiverIdx, 'world_water'));
  const wFall = makeWaterMesh(lod0FallPrim);
  chunkForWorld.add(wSea, wRiver, wFall);
  const set = new Set<THREE.Mesh>();
  bindChunkWaterMeshes(chunkForWorld, set, new THREE.MeshBasicMaterial());
  assert.equal(readMeshWaterConfig(wSea)?.bodyIndex, mSeaIdx);
  assert.equal(readMeshWaterConfig(wRiver)?.bodyIndex, mRiverIdx);
  assert.equal(readMeshWaterConfig(wFall)?.bodyIndex, mFallIdx);
};

// 2. Resolved extinction (marine override + freshwater clarity override) and foamStyle/choppiness shader outputs.
const testResolvedExtinctionAndFoamControls = (): void => {
  const fragSrc = fs.readFileSync(
    path.join(REPO_ROOT, 'packages/library/sdk/three/adapters/v185/shaders/worldWater.frag.glsl'),
    'utf8',
  );
  const vertSrc = fs.readFileSync(
    path.join(REPO_ROOT, 'packages/library/sdk/three/adapters/v185/shaders/worldWater.vert.glsl'),
    'utf8',
  );
  const opticsCore = [
    fs.readFileSync(
      path.join(REPO_ROOT, 'packages/library/sdk/shader-core/noise.core.glsl'),
      'utf8',
    ),
    fs.readFileSync(
      path.join(REPO_ROOT, 'packages/library/sdk/shader-core/waterOptics.core.glsl'),
      'utf8',
    ),
    fs.readFileSync(
      path.join(REPO_ROOT, 'packages/library/sdk/shader-core/waterSurface.core.glsl'),
      'utf8',
    ),
  ].join('\n');
  assert.match(
    fragSrc,
    /vec3 extinction = mix\(uWaterShoreAbsorbCoeff, uWaterAbsorbCoeff, marine\);/,
    'fragment shader blends compiled per-body shore and marine extinction',
  );
  assert.match(vertSrc, /attribute vec3 _water_motion;/);
  assert.match(fragSrc, /uniform float uFoamStyle;/);
  assert.match(fragSrc, /uniform float uFoamBandWidthM;/);
  assert.match(fragSrc, /uniform float uFoamPersistenceS;/);
  assert.match(fragSrc, /uniform float uChoppiness;/);
  assert.match(fragSrc, /uniform float uWaterCausticOctaves;/);

  const lib = testWorldWater('extinction_probe.ashfox');
  const murky: ResolvedWater = {
    id: 'sea',
    kind: 'ocean',
    ...lib.presets.murky_pond,
    godRayStrength: WORLD_WATER_TUNING.defaultGodRayStrength,
    underwaterClarity: WORLD_WATER_TUNING.defaultUnderwaterClarity,
  };
  const marineMat = createAshfoxWaterMaterial(new Set(), undefined, { resolved: murky });
  assert.deepEqual((marineMat.uniforms.uWaterAbsorbCoeff!.value as THREE.Vector3).toArray(), [
    ...murky.extinctionPerMeter,
  ]);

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

  // Exercise the shared v2 foam kernel across styles at contact shore and cascade crests.
  const foamAt = (depthDiffM: number, crest: number, style: number) =>
    Number(
      evaluateKernel(opticsCore, 'ashfoxWaterFoam', [
        depthDiffM,
        [1.2, 0.7],
        0.5,
        crest,
        style,
        baseBody.foamStrength,
        baseBody.foamBandWidthM,
        baseBody.foamPersistenceS,
      ]),
    );
  assert.equal(foamAt(0.03, 0.85, 0), 0, 'none disables shore and crest foam at positive strength');
  assert.ok(foamAt(0.03, 0, 1) > 0, 'contact produces shore foam');
  assert.ok(foamAt(5.0, 0.85, 3) > 0, 'rapids produces crest/cascade foam');
  assert.equal(foamAt(5.0, 0, 1), 0, 'open deep water away from cascades produces zero foam');
  assert.equal(foamAt(5.0, 0, 2), 0, 'surf open deep water away from cascades produces zero foam');
  assert.match(
    fragSrc,
    /ashfoxWaterFoam\(vertDepthM, flowUv, t, foamCrest, uFoamStyle, uFoamStrength, foamBandM, uFoamPersistenceS\)/,
  );
};

testMultiBodyExportAndThreeBinding();
testSharedWaterLookSidedness();
testResolvedExtinctionAndFoamControls();
console.log('worldwaterbind tests ok');
