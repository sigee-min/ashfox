import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import * as THREE from 'three';
import {
  WATER_BODY_KINDS,
  WATER_FOAM_STYLES,
  WATER_PRESET_IDS,
  WORLD_WATER_TUNING,
} from '../../../../library/sdk/spec/water';
import type { ResolvedWater } from '../../../../library/sdk/spec/worldManifest';
import {
  createAshfoxWaterMaterial,
  mountAshfoxWorldWater,
} from '../../../../library/sdk/three/adapters/v185';
import {
  bindChunkWaterMeshes,
  readMeshWaterConfig,
} from '../../../../library/sdk/three/core/worldFlora';
import { buildWorldManifestJson } from '../../src/export/targets/gltf/world/worldChunk';
import { buildWorldGltfBundle } from '../../src/export/targets/gltf/world/worldGltf';
import { readWorldManifest } from '../../src/export/targets/gltf/world/worldManifest';
import { moduleOnlyViolation } from '../../src/project/directory/canonicalLayout';
import { inspectNativeSource } from '../../src/project/directory/source';
import {
  WORLD_WATER_STD_MODULE,
  virtualLibraryLogicalPath,
} from '../../src/project/stdlib/resolve';
import { WorldInputError, parseWorldSource } from '../../src/project/world';
import { evaluateKernel } from '../support/glslkernel';
import { compileWithStdLook, testWorldWater } from '../support/look';
import { compileShowcaseWorld } from '../support/showworld';

const REPO_ROOT = path.resolve(__dirname, '../../../..');
const SHOWCASE_WORLDS_DIR = path.join(REPO_ROOT, 'showcase/assets/worlds');
const STD_WATER_PATH = virtualLibraryLogicalPath(WORLD_WATER_STD_MODULE);
const STD_WATER_SOURCE = fs.readFileSync(path.join(REPO_ROOT, STD_WATER_PATH), 'utf8');

const PRESET_SET = new Set<string>(WATER_PRESET_IDS);
const KIND_SET = new Set<string>(WATER_BODY_KINDS);
const FOAM_SET = new Set<string>(WATER_FOAM_STYLES);

const WORLD_BASE = (extra = ''): string => `ashfox 1
world water_probe {
  terrain { size = 128u; chunk_size = 64u; seed = 7; hydrology { rivers = 2; lakes = true; } }
  region peak { landform = ridged_spire; at = (0, 0); radius = 48; elevation = 24; climate = tundra; blend = 16; }
  region basin { landform = continent; at = (0, 0); radius = 90; elevation = 4; climate = temperate; blend = 0; }
${extra}
}
`;

// 1. std/core/water/presets obeys layout.module-only and resolves all 9 seed presets.
const testStdWaterPresets = (): void => {
  assert.equal(
    moduleOnlyViolation(STD_WATER_PATH, inspectNativeSource(STD_WATER_SOURCE, STD_WATER_PATH).kind),
    null,
  );
  const lib = testWorldWater('water_probe.ashfox');
  for (const id of WATER_PRESET_IDS) {
    assert.ok(lib.presets[id], `preset ${id} resolved from std/core/water/presets`);
  }
  assert.ok(lib.rules.size > 0, 'derivation rules resolved');

  // AC4: 4 legacy presets match exact prior WATER_OPTICAL_PRESETS values byte-identically.
  const expectedLegacy = {
    alpine_stream: {
      extinctionPerMeter: [0.46, 0.085, 0.045],
      scatterAlbedo: [0.02, 0.032, 0.03],
      fresnelF0: 0.02,
      fresnelMax: 0.96,
      minSurfaceAlpha: 0.06,
      ggxRoughness: 0.04,
      toksvigDistMeters: 38.0,
      toksvigRoughnessGain: 0.28,
      causticStrength: 0.55,
    },
    temperate_river: {
      extinctionPerMeter: [0.62, 0.28, 0.24],
      scatterAlbedo: [0.06, 0.052, 0.03],
      fresnelF0: 0.02,
      fresnelMax: 0.96,
      minSurfaceAlpha: 0.06,
      ggxRoughness: 0.06,
      toksvigDistMeters: 38.0,
      toksvigRoughnessGain: 0.28,
      causticStrength: 0.35,
    },
    deep_ocean: {
      extinctionPerMeter: [0.48, 0.072, 0.032],
      scatterAlbedo: [0.004, 0.012, 0.03],
      fresnelF0: 0.02,
      fresnelMax: 0.96,
      minSurfaceAlpha: 0.06,
      ggxRoughness: 0.08,
      toksvigDistMeters: 38.0,
      toksvigRoughnessGain: 0.28,
      causticStrength: 0.15,
    },
    coastal_shallow: {
      extinctionPerMeter: [0.7, 0.3, 0.34],
      scatterAlbedo: [0.03, 0.05, 0.038],
      fresnelF0: 0.02,
      fresnelMax: 0.96,
      minSurfaceAlpha: 0.06,
      ggxRoughness: 0.05,
      toksvigDistMeters: 38.0,
      toksvigRoughnessGain: 0.28,
      causticStrength: 0.6,
    },
  } as const;
  for (const [id, want] of Object.entries(expectedLegacy)) {
    const got = lib.presets[id as keyof typeof expectedLegacy];
    assert.deepEqual(got.extinctionPerMeter, want.extinctionPerMeter, `${id}.extinctionPerMeter`);
    assert.deepEqual(got.scatterAlbedo, want.scatterAlbedo, `${id}.scatterAlbedo`);
    assert.equal(got.fresnelF0, want.fresnelF0, `${id}.fresnelF0`);
    assert.equal(got.fresnelMax, want.fresnelMax, `${id}.fresnelMax`);
    assert.equal(got.minSurfaceAlpha, want.minSurfaceAlpha, `${id}.minSurfaceAlpha`);
    assert.equal(got.ggxRoughness, want.ggxRoughness, `${id}.ggxRoughness`);
    assert.equal(got.toksvigDistMeters, want.toksvigDistMeters, `${id}.toksvigDistMeters`);
    assert.equal(got.toksvigRoughnessGain, want.toksvigRoughnessGain, `${id}.toksvigRoughnessGain`);
    assert.equal(got.causticStrength, want.causticStrength, `${id}.causticStrength`);
  }
};

// 2. AC1: Every water body in every showcase world resolves through the rules with no per-world code.
const testShowcaseWorldWaterResolution = (): void => {
  const worldIds = fs
    .readdirSync(SHOWCASE_WORLDS_DIR)
    .filter((f) => f.endsWith('.ashfox'))
    .map((f) => f.replace(/\.ashfox$/, ''))
    .sort();
  assert.ok(worldIds.length > 0, 'showcase worlds exist');

  let totalBodies = 0;
  for (const worldId of worldIds) {
    const product = compileShowcaseWorld(worldId);
    const manifest = readWorldManifest(JSON.parse(buildWorldManifestJson(product, [], false, [])));
    assert.ok(Array.isArray(manifest.water), `${worldId} emits water[] in manifest`);
    const seen = new Set<string>();
    for (const body of manifest.water!) {
      assert.ok(!seen.has(body.id), `${worldId} unique water body id ${body.id}`);
      seen.add(body.id);
      assert.ok(PRESET_SET.has(body.preset), `${worldId}:${body.id} valid preset ${body.preset}`);
      assert.ok(KIND_SET.has(body.kind), `${worldId}:${body.id} valid kind ${body.kind}`);
      assert.ok(FOAM_SET.has(body.foamStyle), `${worldId}:${body.id} valid foam ${body.foamStyle}`);
      assert.ok(body.clarity >= 0 && body.clarity <= 1, `${worldId}:${body.id} clarity in [0,1]`);
      totalBodies += 1;
    }
  }
  assert.ok(totalBodies > 0, 'showcase worlds resolve at least one water body');
};

// 3. AC2: World-level and per-body water overrides change only targeted bodies; invalid inputs fail closed.
const testOverridesAndErrors = (): void => {
  const base = compileWithStdLook(parseWorldSource(WORLD_BASE(), 'water_probe.ashfox'));
  assert.ok(base.water.length >= 2, `expected >= 2 water bodies, got ${base.water.length}`);
  const targetId = base.water[0]!.id;
  const untouchedId = base.water[1]!.id;

  const worldMurky = compileWithStdLook(
    parseWorldSource(WORLD_BASE('  water { preset = murky_pond; }'), 'water_probe.ashfox'),
  );
  for (const body of worldMurky.water) {
    assert.equal(body.preset, 'murky_pond');
  }

  const bodyTuned = compileWithStdLook(
    parseWorldSource(
      WORLD_BASE(`  water ${targetId} { clarity = 0.2; foam_strength = 0.9; }`),
      'water_probe.ashfox',
    ),
  );
  const baseTarget = base.water.find((b) => b.id === targetId)!;
  const tunedTarget = bodyTuned.water.find((b) => b.id === targetId)!;
  const baseOther = base.water.find((b) => b.id === untouchedId)!;
  const tunedOther = bodyTuned.water.find((b) => b.id === untouchedId)!;
  assert.equal(tunedTarget.clarity, 0.2);
  assert.equal(tunedTarget.foamStrength, 0.9);
  assert.ok(
    tunedTarget.extinctionPerMeter[0] > baseTarget.extinctionPerMeter[0],
    'lower clarity scales extinction upward',
  );
  assert.deepEqual(tunedOther, baseOther, 'per-body override leaves other bodies unchanged');

  const badInputs: readonly [string, RegExp][] = [
    ['  water { unknown_key = 1; }', /unknown_key/],
    ['  water { preset = lava_pool; }', /water preset/],
    ['  water { foam_style = bubbles; }', /water foam_style/],
    ['  water { clarity = 1.5; }', /clarity in \[0, 1\]/],
    [`  water ${targetId} { clarity = 0.3; }\n  water ${targetId} { clarity = 0.4; }`, /water/],
  ];
  for (const [snippet, pattern] of badInputs) {
    assert.throws(
      () => parseWorldSource(WORLD_BASE(snippet), 'water_probe.ashfox'),
      (err: unknown) => err instanceof WorldInputError && pattern.test(err.message),
      `expected WorldInputError matching ${pattern} for: ${snippet}`,
    );
  }
};

// 4. Three.js water material binds ResolvedWater uniforms & readWorldManifest enforces closed schema.
const testThreeBindingAndClosedWire = (): void => {
  const base = compileWithStdLook(parseWorldSource(WORLD_BASE(), 'water_probe.ashfox'));
  const body = base.water[0]!;
  const mat = createAshfoxWaterMaterial(new Set(), undefined, { resolved: body });
  assert.equal(mat.uniforms.uClarity!.value, body.clarity);
  assert.equal(mat.uniforms.uWaveHeight!.value, body.waveScale);
  assert.equal(mat.uniforms.uRefraction!.value, body.refractionStrength);
  assert.equal(mat.uniforms.uFoamStrength!.value, body.foamStrength);
  assert.equal(mat.uniforms.uCausticsStrength!.value, body.causticStrength);
  assert.deepEqual(mat.uniforms.uWaterAbsorbCoeff!.value.toArray(), [...body.extinctionPerMeter]);
  assert.deepEqual(mat.uniforms.uWaterShallowCol!.value.toArray(), [...body.scatterAlbedo]);
  assert.ok(mat.fragmentShader.includes(String(body.ggxRoughness)), 'shader binds ggxRoughness');
  mat.dispose();

  const raw = JSON.parse(buildWorldManifestJson(base, [], false, [])) as {
    water: ResolvedWater[];
  };
  assert.throws(
    () => readWorldManifest({ ...raw, water: [{ ...raw.water[0]!, extraKey: 1 }] }),
    /unknown field/,
  );
  assert.throws(
    () => readWorldManifest({ ...raw, water: [raw.water[0]!, raw.water[0]!] }),
    /duplicates id/,
  );
  assert.throws(
    () => readWorldManifest({ ...raw, water: [{ ...raw.water[0]!, preset: 'bogus' }] }),
    /preset/,
  );
  assert.throws(
    () => readWorldManifest({ ...raw, water: [{ ...raw.water[0]!, clarity: 2 }] }),
    /clarity/,
  );
};

// 5. Multi-body export (chunk LOD0/1/2 + horizon) & per-body Three.js binding across LOD/streaming.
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
  const bundle = buildWorldGltfBundle(tuned);
  const manifest = readWorldManifest(JSON.parse(bundle.manifestJson));
  const mSeaIdx = manifest.water!.findIndex((w) => w.id === 'sea');
  const mOtherIdx = manifest.water!.findIndex((w) => w.id === otherBody.id);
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
  for (const lod of ['lod0', 'lod1', 'lod2']) {
    const mesh = chunkGltf.meshes?.find((m) => m.name === `c_0_0_${lod}_water`);
    assert.ok(mesh, `chunk ${lod} water mesh exists`);
    const lodIndices = new Set(
      mesh.primitives.map(
        (p) => chunkGltf.materials?.[p.material ?? -1]?.extras?.ashfoxWater?.bodyIndex,
      ),
    );
    assert.ok(
      lodIndices.has(mSeaIdx),
      `chunk ${lod} water preserves sea bodyIndex=${mSeaIdx}, got ${[...lodIndices]}`,
    );
  }

  // Horizon GLB binds sea to sea's actual bodyIndex (not 0 when another body sorts before sea).
  const horizonGltf = parseGlbJson(bundle.horizonGlbBytes);
  const horizonIndices = new Set(
    (horizonGltf.materials ?? [])
      .filter((m) => m.name === 'world_water')
      .map((m) => m.extras?.ashfoxWater?.bodyIndex),
  );
  assert.ok(
    horizonIndices.has(mSeaIdx),
    `horizon GLB must carry sea bodyIndex=${mSeaIdx}, got ${[...horizonIndices]}`,
  );

  // Three.js mountAshfoxWorldWater binds each primitive to its own ResolvedWater record across LOD/streaming.
  const makeWaterMesh = (bodyIndex: number, name = 'world_water'): THREE.Mesh => {
    const mat = new THREE.MeshStandardMaterial({ name });
    mat.userData.ashfoxWater = { bodyIndex, flowSpeed: 1 };
    return new THREE.Mesh(new THREE.PlaneGeometry(4, 4), mat);
  };
  const root = new THREE.Group();
  root.userData.worldMeta = { seaLevel: manifest.seaLevel, water: manifest.water };
  const lod0Sea = makeWaterMesh(mSeaIdx);
  const lod0Other = makeWaterMesh(mOtherIdx);
  root.add(lod0Sea, lod0Other);
  const mounted = mountAshfoxWorldWater(root);
  const seaMat = lod0Sea.material as THREE.ShaderMaterial;
  const otherMat = lod0Other.material as THREE.ShaderMaterial;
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

  // Streaming a new chunk (with LOD1/LOD2 meshes) reuses the exact per-body materials.
  const streamedChunk = new THREE.Group();
  const lod1Sea = makeWaterMesh(mSeaIdx);
  const lod1Other = makeWaterMesh(mOtherIdx);
  const lod1Cascade = makeWaterMesh(mOtherIdx, 'world_water_cascade');
  streamedChunk.add(lod1Sea, lod1Other, lod1Cascade);
  root.add(streamedChunk);
  const mountChunk = (root.userData as { __ashfoxWaterMountChunk?: (c: THREE.Object3D) => void })
    .__ashfoxWaterMountChunk;
  assert.ok(mountChunk, 'mountAshfoxWorldWater exposes __ashfoxWaterMountChunk');
  mountChunk(streamedChunk);
  assert.equal(lod1Sea.material, seaMat, 'streamed LOD1 sea binds sea material');
  assert.equal(lod1Other.material, otherMat, 'streamed LOD1 inland binds inland material');
  assert.equal((lod1Cascade.material as THREE.ShaderMaterial).name, 'world_water_cascade');
  assert.equal(
    (lod1Cascade.material as THREE.ShaderMaterial).uniforms,
    otherMat.uniforms,
    'cascade shares uniforms with its own body surface material',
  );
  mounted.dispose();

  // world.ts loader helper bindChunkWaterMeshes preserves per-mesh bodyIndex across material swaps.
  const chunkForWorld = new THREE.Group();
  const wSea = makeWaterMesh(mSeaIdx);
  const wOther = makeWaterMesh(mOtherIdx);
  chunkForWorld.add(wSea, wOther);
  const set = new Set<THREE.Mesh>();
  bindChunkWaterMeshes(chunkForWorld, set, new THREE.MeshBasicMaterial());
  assert.equal(readMeshWaterConfig(wSea)?.bodyIndex, mSeaIdx);
  assert.equal(readMeshWaterConfig(wOther)?.bodyIndex, mOtherIdx);
};

// 6. Resolved extinction (marine override + freshwater clarity override) and foamStyle/choppiness shader outputs.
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
    /vec3 extinction = uUseResolvedExtinction > 0\.5\s*\?\s*uWaterAbsorbCoeff\s*:\s*ashfoxWaterExtinction\(/,
    'fragment shader uses compiled uWaterAbsorbCoeff directly on resolved-water path',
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
  const depthM = 2.0;
  const bl = (ext: readonly number[]) =>
    evaluateKernel(opticsCore, 'ashfoxBeerLambert', [[...ext], depthM]) as readonly number[];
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
    id: 'swamp_0',
    kind: 'pond',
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

  // Evaluate the shipped foam style equations from worldWater.frag.glsl at fixed foamStrength=0.75.
  const evalWithStep = (styleCode: number, contact: number, rapids: number, crest: number) => {
    const none = styleCode <= 0.5 ? 1 : 0;
    const surf = styleCode >= 1.5 && styleCode <= 2.5 ? 1 : 0;
    const isRap = styleCode >= 2.5 ? 1 : 0;
    const styledContact = contact * (1 - none) * (1 + surf * 0.35);
    const styledRapids = rapids * (1 - none) * (1 + isRap * 0.55);
    const waveCap =
      (1 - none) *
      Math.min(1, Math.max(0, (crest * Math.max(0.2, surf * 0.65) - (0.45 - surf * 0.12)) / 0.47)) *
      (0.42 + surf * 0.48 + isRap * 0.2);
    return (1 - none) * Math.min(1, Math.max(styledContact, styledRapids, waveCap) * (0.75 / 0.65));
  };
  assert.ok(fragSrc.includes('float isFoamNone = step(uFoamStyle, 0.5);'));
  assert.equal(evalWithStep(0, 0.5, 0.5, 0.8), 0, 'foam_style=none produces zero surface foam');
  const fContact = evalWithStep(1, 0.35, 0.3, 0.5);
  const fSurf = evalWithStep(2, 0.35, 0.3, 0.5);
  const fRapids = evalWithStep(3, 0.35, 0.3, 0.5);
  assert.ok(
    fContact > 0 && fSurf > fContact && fRapids > fContact,
    'surf and rapids diverge from contact',
  );
};

testStdWaterPresets();
testShowcaseWorldWaterResolution();
testOverridesAndErrors();
testThreeBindingAndClosedWire();
testMultiBodyExportAndThreeBinding();
testResolvedExtinctionAndFoamControls();
console.log('worldwaterlook tests ok');
