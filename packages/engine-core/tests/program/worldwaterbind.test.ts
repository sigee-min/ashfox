import assert from 'node:assert/strict';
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
import { readWorldManifest } from '../../../../packages/library/sdk/spec/worldManifest';
import { countDistinctWaterLooks } from '../../src/export/targets/gltf/world/worldWaterBody';
import { parseWorldSource } from '../../src/project/world';
import { emitGlslCore, gf, gv, probeSwitch, runWebgl2Probes } from '../support/chromeHarness';
import { compileWithStdLook, testWorldWater } from '../support/look';
import { registerTest } from '../support/pending';
import { readGlbWaterVertices } from '../support/winding';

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
  assert.ok(world.water.some((body) => body.kind === 'waterfall'));
  assert.equal(countDistinctWaterLooks(world.water), 1);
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
    );
    assert.ok(readGlbWaterVertices(glb, nodeSuffix).some((v) => v.cascY > 0.05));
  }
};

const testMultiBodyExportAndThreeBinding = (): void => {
  const probe = compileWithStdLook(parseWorldSource(multiBodyWorld(), 'multibody_probe.ashfox'));
  const riverBody = probe.water.find((w) => w.kind === 'stream' || w.kind === 'river')!;
  const fallBody = probe.water.find((w) => w.kind === 'waterfall')!;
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

  const chunkGltf = parseGlbJson(bundle.chunks[0]!.glbBytes);
  const horizonGltf = parseGlbJson(bundle.horizonGlbBytes);
  for (const lod of ['lod0', 'lod1', 'lod2']) {
    const indices = waterPrimitives(chunkGltf, `c_0_0_${lod}_water`).map(
      (p) => p.material.extras!.ashfoxWater!.bodyIndex,
    );
    assert.ok(indices.includes(mSeaIdx));
  }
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
    assert.ok(found);
    return found;
  };
  const makeWaterMesh = ({
    material: { name, extras },
  }: ReturnType<typeof waterPrimitives>[number]): THREE.Mesh => {
    const mat = new THREE.MeshStandardMaterial({ name });
    mat.userData.ashfoxWater = extras!.ashfoxWater;
    return new THREE.Mesh(new THREE.PlaneGeometry(4, 4), mat);
  };
  const horizon = waterPrimitives(horizonGltf, 'multibody_probe_horizon_water');
  const lod0 = waterPrimitives(chunkGltf, 'c_0_0_lod0_water');
  const horizonFallPrim = findPrim(horizon, mFallIdx, 'world_water_cascade');
  const lod0FallPrim = findPrim(lod0, mFallIdx, 'world_water_cascade');
  assert.ok(horizonFallPrim.attributes._WATER_CASCADE !== undefined);
  assert.ok(lod0FallPrim.attributes._WATER_CASCADE !== undefined);
  const outerOceanVerts = readGlbWaterVertices(bundle.horizonGlbBytes, '_horizon_water').filter(
    (v) => Math.abs(v.x) > 32 || Math.abs(v.z) > 32,
  );
  assert.ok(
    outerOceanVerts.length > 0 && outerOceanVerts.every((v) => v.cascX === 0 && v.cascY === 0),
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
  assert.notEqual(seaMat, riverMat);
  assert.equal(fallMat.name, 'world_water_cascade');
  assert.deepEqual((seaMat.uniforms.uWaterAbsorbCoeff!.value as THREE.Vector3).toArray(), [
    ...manifest.water![mSeaIdx]!.extinctionPerMeter,
  ]);
  assert.equal(seaMat.uniforms.uFoamStyle!.value, 2);
  assert.equal(riverMat.uniforms.uFoamStyle!.value, 0);
  assert.equal(fallMat.uniforms.uFoamStyle!.value, 3);
  assert.equal(seaMat.uniforms.uChoppiness!.value, 0.85);
  assert.equal(seaMat.uniforms.uFlowSpeed!.value, 0);

  const streamedChunk = new THREE.Group();
  const lod0Sea = makeWaterMesh(findPrim(lod0, mSeaIdx, 'world_water'));
  const lod0River = makeWaterMesh(findPrim(lod0, mRiverIdx, 'world_water'));
  const lod0Fall = makeWaterMesh(lod0FallPrim);
  streamedChunk.add(lod0Sea, lod0River, lod0Fall);
  root.add(streamedChunk);
  (
    root.userData as { __ashfoxWaterMountChunk: (c: THREE.Object3D) => void }
  ).__ashfoxWaterMountChunk(streamedChunk);
  assert.equal(lod0Sea.material, seaMat);
  assert.equal(lod0River.material, riverMat);
  assert.equal(lod0Fall.material, fallMat);
  mounted.dispose();

  const chunkForWorld = new THREE.Group();
  const [wSea, wRiver, wFall] = [
    makeWaterMesh(findPrim(lod0, mSeaIdx, 'world_water')),
    makeWaterMesh(findPrim(lod0, mRiverIdx, 'world_water')),
    makeWaterMesh(lod0FallPrim),
  ];
  chunkForWorld.add(wSea, wRiver, wFall);
  bindChunkWaterMeshes(chunkForWorld, new Set<THREE.Mesh>(), new THREE.MeshBasicMaterial());
  assert.equal(readMeshWaterConfig(wSea)?.bodyIndex, mSeaIdx);
  assert.equal(readMeshWaterConfig(wRiver)?.bodyIndex, mRiverIdx);
  assert.equal(readMeshWaterConfig(wFall)?.bodyIndex, mFallIdx);
};

const testResolvedExtinctionAndFoamControls = async (): Promise<void> => {
  const lib = testWorldWater('extinction_probe.ashfox');
  const murky: ResolvedWater = {
    id: 'sea',
    kind: 'ocean',
    ...lib.presets.murky_pond,
    godRayStrength: WORLD_WATER_TUNING.defaultGodRayStrength,
    underwaterClarity: WORLD_WATER_TUNING.defaultUnderwaterClarity,
  };
  const marineMat = createAshfoxWaterMaterial(new Set(), undefined, {
    resolved: murky,
  });
  assert.deepEqual((marineMat.uniforms.uWaterAbsorbCoeff!.value as THREE.Vector3).toArray(), [
    ...murky.extinctionPerMeter,
  ]);
  marineMat.dispose();

  const freshBase = compileWithStdLook(parseWorldSource(WORLD_BASE(), 'water_probe.ashfox'));
  const riverId = freshBase.water[0]!.id;
  const freshClarity = compileWithStdLook(
    parseWorldSource(WORLD_BASE(`  water ${riverId} { clarity = 0.2; }`), 'water_probe.ashfox'),
  );
  const bodyLowClarity = freshClarity.water.find((b) => b.id === riverId)!;

  const baseBody: ResolvedWater = {
    id: 'falls_0',
    kind: 'waterfall',
    ...lib.presets.swamp,
    foamStrength: 0.75,
    godRayStrength: WORLD_WATER_TUNING.defaultGodRayStrength,
    underwaterClarity: WORLD_WATER_TUNING.defaultUnderwaterClarity,
  };
  const styleCodes = (['none', 'contact', 'surf', 'rapids'] as const).map((foamStyle) => {
    const m = createAshfoxWaterMaterial(new Set(), undefined, {
      resolved: { ...baseBody, foamStyle },
    });
    const code = m.uniforms.uFoamStyle!.value as number;
    assert.equal(m.uniforms.uFoamStrength!.value, 0.75);
    assert.equal(m.uniforms.uFoamBandWidthM!.value, baseBody.foamBandWidthM);
    assert.equal(m.uniforms.uFoamPersistenceS!.value, baseBody.foamPersistenceS);
    m.dispose();
    return code;
  });
  assert.deepEqual(styleCodes, [0, 1, 2, 3]);

  const glsl = emitGlslCore('noise', 'waterOptics', 'waterSurface');
  const marExt = WORLD_WATER_TUNING.marineExtinctionPerMeter;
  const probes = [
    `vec4(ashfoxBeerLambert(${gv(murky.extinctionPerMeter)}, 2.0), 1.0)`,
    `vec4(ashfoxBeerLambert(ashfoxWaterExtinction(${gv(murky.extinctionPerMeter)}, ${gv(marExt)}, 1.0, ${gf(murky.clarity)}), 2.0), 1.0)`,
    `vec4(ashfoxBeerLambert(${gv(bodyLowClarity.extinctionPerMeter)}, 2.0), 1.0)`,
    `vec4(ashfoxBeerLambert(ashfoxWaterExtinction(${gv(bodyLowClarity.extinctionPerMeter)}, ${gv(marExt)}, 0.0, ${gf(bodyLowClarity.clarity)}), 2.0), 1.0)`,
    `vec4(ashfoxWaterFoam(0.03, vec2(1.2, 0.7), 0.5, 0.85, 0.0, ${gf(baseBody.foamStrength)}, ${gf(baseBody.foamBandWidthM)}, ${gf(baseBody.foamPersistenceS)}), ashfoxWaterFoam(0.03, vec2(1.2, 0.7), 0.5, 0.0, 1.0, ${gf(baseBody.foamStrength)}, ${gf(baseBody.foamBandWidthM)}, ${gf(baseBody.foamPersistenceS)}), ashfoxWaterFoam(5.0, vec2(1.2, 0.7), 0.5, 0.85, 3.0, ${gf(baseBody.foamStrength)}, ${gf(baseBody.foamBandWidthM)}, ${gf(baseBody.foamPersistenceS)}), ashfoxWaterFoam(5.0, vec2(1.2, 0.7), 0.5, 0.0, 2.0, ${gf(baseBody.foamStrength)}, ${gf(baseBody.foamBandWidthM)}, ${gf(baseBody.foamPersistenceS)}))`,
  ];
  const [rows] = await runWebgl2Probes([
    {
      label: 'water-bind',
      glsl,
      main: probeSwitch(probes),
      count: probes.length,
    },
  ]);
  assert.ok(
    Math.abs(rows![0]![2] - rows![1]![2]) > 0.5,
    'marine override uses authored extinction',
  );
  assert.ok(rows![2]![1] > rows![3]![1] + 0.05, 'freshwater clarity does not double-scale');
  assert.equal(rows![4]![0], 0, 'none disables foam');
  assert.ok(rows![4]![1] > 0, 'contact shore foam > 0');
  assert.ok(rows![4]![2] > 0, 'rapids cascade foam > 0');
  assert.equal(rows![4]![3], 0, 'open deep water foam = 0');
};

testMultiBodyExportAndThreeBinding();
testSharedWaterLookSidedness();
registerTest(
  testResolvedExtinctionAndFoamControls().then(() => {
    console.log('worldwaterbind tests ok');
  }),
);
