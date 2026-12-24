import assert from 'node:assert/strict';
import * as THREE from 'three';
import { WORLD_WATER_TUNING } from '../../../../packages/library/sdk/spec/water';
import * as ds from '../../../../packages/library/sdk/spec/depthSurface';
import {
  readWorldManifest,
  type ResolvedWater,
} from '../../../../packages/library/sdk/spec/worldManifest';
import {
  createAshfoxWaterMaterial,
  mountAshfoxWorldWater,
} from '../../../../packages/library/sdk/three/adapters/v185';
import { SettingsInputError, type AshfoxSettingsOverride } from '../../src/settings';
import {
  buildWorldGltfBundle,
  prepareWorldChunk,
} from '../../src/export/targets/gltf/world/worldGltf';
import { packWorldSurfaces } from '../../src/export/targets/gltf/world/surfacePacking';
import { encodeChunkDraft } from '../../src/export/targets/gltf/world/worldChunkGlb';
import { buildWorldHorizonGlb } from '../../src/export/targets/gltf/world/worldHorizon';
import { buildWorldManifestJson } from '../../src/export/targets/gltf/world/worldChunk';
import { parseWorldSource, WorldInputError } from '../../src/project/world';
import {
  emitGlslCore,
  gf,
  gv,
  probeSwitch,
  runBrowserModule,
  runWebgl2Probes,
  THREE_TEST_PRELUDE,
} from '../support/chromeHarness';
import { parseGlb, parseGlbJson, readAccessor, type GlbDoc } from '../support/glb';
import { compileWithStdLook, testWorldWater } from '../support/look';
import { registerTest } from '../support/pending';
import { readGlbWaterVertices } from '../support/winding';

const multiBodyWorld = (extra = ''): string => `ashfox 1
world multibody_probe {
  terrain { size = 64u; chunk_size = 64u; seed = 7; edge = ocean; hydrology { rivers = 1; lakes = true; } }
  region peak { landform = ridged_spire; at = (0, 0); radius = 24; elevation = 48; climate = tundra; blend = 6; }
  region basin { landform = continent; at = (0, 0); radius = 44; elevation = 4; climate = temperate; blend = 0; }
${extra}}`;

const waterPrimitives = (doc: GlbDoc, meshName: string) =>
  doc
    .meshes!.find((m) => m.name === meshName)!
    .primitives.map((p) => {
      const material = doc.materials![p.material ?? -1]!;
      assert.ok(material.extras?.ashfoxWater);
      return { material, attributes: p.attributes ?? {} };
    });

const baseProd = compileWithStdLook(parseWorldSource(multiBodyWorld(), 'multibody_probe.ashfox'));
const manifestFor = (prod: typeof baseProd, settings?: AshfoxSettingsOverride) =>
  readWorldManifest(JSON.parse(buildWorldManifestJson(prod, [], false, [], settings)));

/** The four values a water material holds of a body in one of its arrays. */
const bodyOf = (material: unknown, name: string, slot = 0): number[] =>
  ((material as THREE.ShaderMaterial).uniforms[name]!.value as THREE.Vector4[])[slot]!.toArray();

const assertBody = (material: unknown, slot: number, body: ResolvedWater, clock: number): void => {
  for (const [name, values] of [
    ['uBodyMotion', [clock, body.flowSpeedMps, body.rippleSlope, body.refractionStrength]],
    ['uBodyFoam', [body.foamStrength, body.foamBandWidthM, body.foamPersistenceS]],
    [
      'uBodyLight',
      [body.clarity, body.causticStrength, body.godRayStrength, body.underwaterClarity],
    ],
    ['uBodyFoamColor', [...body.foamColor, body.ggxRoughness]],
    ['uBodyAbsorb', [...body.extinctionPerMeter, body.toksvigDistMeters]],
    ['uBodyShoreAbsorb', [...body.shoreExtinctionPerMeter, body.toksvigRoughnessGain]],
  ] as const) {
    const held = bodyOf(material, name, slot);
    // The foam style is a code of the shader, checked on its own.
    if (name === 'uBodyFoam') held.splice(1, 1);
    assert.deepEqual(held, values, `${name} of ${body.id}`);
  }
};

// 1. Multi-body water GLB export, manifest validation, and mountAshfoxWorldWater binding.
{
  const riverBody = baseProd.water.find((w) => w.kind === 'stream' || w.kind === 'river')!;
  const fallBody = baseProd.water.find((w) => w.kind === 'waterfall')!;
  const tuned = compileWithStdLook(
    parseWorldSource(
      multiBodyWorld(
        `  water sea { preset = deep_ocean; foam_style = surf; wave_steepness = 0.85; }\n` +
          `  water ${riverBody.id} { preset = swamp; clarity = 0.25; foam_strength = 0.75; }\n` +
          `  water ${fallBody.id} { preset = alpine_stream; foam_style = rapids; foam_strength = 0.9; }\n`,
      ),
      'multibody_probe.ashfox',
    ),
  );
  const manifest = manifestFor(tuned, { water: { flowSpeed: 0 } });
  assert.equal(manifest.waterFlowSpeed, 0);
  const mSeaIdx = manifest.water!.findIndex((w) => w.id === 'sea');
  const mFallIdx = manifest.water!.findIndex((w) => w.id === fallBody.id);
  const horizonGlb = buildWorldHorizonGlb(tuned, { water: { flowSpeed: 0 } });
  const horizon = waterPrimitives(parseGlbJson(horizonGlb), 'multibody_probe_horizon_water');
  const seaPrim = horizon.find(
    (p) =>
      p.material.extras?.ashfoxWater?.bodyIndex === mSeaIdx && p.material.name === 'world_water',
  )!;
  const fallPrim = horizon.find(
    (p) =>
      p.material.extras?.ashfoxWater?.bodyIndex === mFallIdx &&
      p.material.name === 'world_water_cascade',
  )!;
  assert.ok(fallPrim.attributes._WATER_CASCADE !== undefined);
  assert.ok(readGlbWaterVertices(horizonGlb, '_horizon_water').some((v) => v.cascY > 0.05));

  const root = new THREE.Group();
  root.userData.worldMeta = manifest;
  const mk = (prim: (typeof horizon)[number]): THREE.Mesh => {
    const mat = new THREE.MeshStandardMaterial({ name: prim.material.name });
    mat.userData.ashfoxWater = prim.material.extras!.ashfoxWater;
    return new THREE.Mesh(new THREE.PlaneGeometry(4, 4), mat);
  };
  const seaMesh = mk(seaPrim);
  const fallMesh = mk(fallPrim);
  root.add(seaMesh, fallMesh);
  const mounted = mountAshfoxWorldWater(root);
  assert.equal(bodyOf(seaMesh.material, 'uBodyFoam')[1], 2);
  assert.equal(bodyOf(fallMesh.material, 'uBodyFoam')[1], 3);
  assert.equal(bodyOf(seaMesh.material, 'uBodyMotion')[0], 0);
  assert.equal(seaPrim.material.extras?.ashfoxWater?.flowSpeed, 0);
  mounted.dispose();
}

// 1b. Standalone water mount ownership across scene move, detach, direct handoff, null fog, and disposal.
{
  const makeAerial = (uw = 0, density = 0) => ({
    uAshfoxUnderwater: { value: uw },
    uAshfoxUnderwaterDensity: { value: density },
    uAshfoxUnderwaterTint: { value: new THREE.Vector3() },
  });
  const makeWaterMount = (seaLevel = 10) => {
    const root = new THREE.Group();
    root.userData.worldMeta = { seaLevel };
    const geo = new THREE.PlaneGeometry(32, 32);
    geo.rotateX(-Math.PI / 2);
    const mesh: THREE.Mesh = new THREE.Mesh(
      geo,
      new THREE.MeshStandardMaterial({ name: 'world_water' }),
    );
    mesh.position.set(0, seaLevel, 0);
    mesh.userData.ashfoxRole = 'water';
    root.add(mesh);
    return { root, mesh, disposeGeo: () => geo.dispose() };
  };
  const cam = new THREE.PerspectiveCamera(60, 1, 0.1, 200);
  const hooksOf = (s: THREE.Scene) =>
    ((s.userData as { __ashfoxBeforeRender?: unknown[] }).__ashfoxBeforeRender ?? []).length;

  // Move A -> B: restore A immediately, transfer hook, preserve material and B's independent state.
  {
    const fogA = new THREE.FogExp2(0x88aacc, 0.002);
    const fogB = new THREE.FogExp2(0xff3333, 0.01);
    const sceneA = new THREE.Scene();
    const sceneB = new THREE.Scene();
    sceneA.fog = fogA;
    sceneB.fog = fogB;
    const aerialA = makeAerial();
    const aerialB = makeAerial(0.4, 0.03);
    sceneA.userData.__ashfoxAerial = aerialA;
    sceneB.userData.__ashfoxAerial = aerialB;
    const { root, mesh, disposeGeo } = makeWaterMount(10);
    sceneA.add(root);
    const mounted = mountAshfoxWorldWater(root);
    const matBefore = mesh.material as THREE.ShaderMaterial;

    cam.position.set(0, 6, 0);
    mounted.prepareCamera(sceneA, cam);
    assert.notEqual(sceneA.fog, fogA);
    assert.equal(aerialA.uAshfoxUnderwater.value, 1);
    assert.equal(sceneA.userData.__ashfoxUnderwater, 1);
    assert.equal(hooksOf(sceneA), 1);

    sceneB.add(root);
    mounted.update(0.016);
    assert.equal(sceneA.fog, fogA);
    assert.equal(aerialA.uAshfoxUnderwater.value, 0);
    assert.equal(aerialA.uAshfoxUnderwaterDensity.value, 0);
    assert.equal(sceneA.userData.__ashfoxUnderwater, 0);
    assert.equal(hooksOf(sceneA), 0);
    assert.equal(hooksOf(sceneB), 1);
    assert.equal(mesh.material, matBefore);
    assert.equal(matBefore.uniforms.uIsUnderwater!.value, 0);
    assert.equal(sceneB.fog, fogB);
    assert.equal(aerialB.uAshfoxUnderwater.value, 0.4);
    assert.equal(aerialB.uAshfoxUnderwaterDensity.value, 0.03);

    cam.position.set(0, 20, 0);
    mounted.prepareCamera(sceneB, cam);
    assert.equal(sceneA.fog, fogA);
    assert.equal(sceneB.fog, fogB);
    assert.equal(aerialB.uAshfoxUnderwater.value, 0.4);

    mounted.dispose();
    mounted.dispose();
    assert.equal(sceneA.fog, fogA);
    assert.equal(sceneB.fog, fogB);
    assert.equal(hooksOf(sceneB), 0);
    disposeGeo();
  }

  // Detach (removeFromParent): release A's fog, aerial, underwater flag, hook, and uniform.
  {
    const fogA = new THREE.FogExp2(0x88aacc, 0.002);
    const sceneA = new THREE.Scene();
    sceneA.fog = fogA;
    const aerialA = makeAerial();
    sceneA.userData.__ashfoxAerial = aerialA;
    const { root, mesh, disposeGeo } = makeWaterMount(10);
    sceneA.add(root);
    const mounted = mountAshfoxWorldWater(root);

    cam.position.set(0, 6, 0);
    mounted.prepareCamera(sceneA, cam);
    assert.notEqual(sceneA.fog, fogA);
    assert.equal(aerialA.uAshfoxUnderwater.value, 1);

    root.removeFromParent();
    mounted.update(0.016);
    assert.equal(sceneA.fog, fogA);
    assert.equal(aerialA.uAshfoxUnderwater.value, 0);
    assert.equal(sceneA.userData.__ashfoxUnderwater, 0);
    assert.equal(hooksOf(sceneA), 0);
    assert.equal((mesh.material as THREE.ShaderMaterial).uniforms.uIsUnderwater!.value, 0);

    mounted.dispose();
    mounted.dispose();
    assert.equal(sceneA.fog, fogA);
    disposeGeo();
  }

  // Direct camera handoff with null starting fog and repeated disposal.
  {
    const fogB = new THREE.FogExp2(0xff3333, 0.01);
    const sceneA = new THREE.Scene();
    const sceneB = new THREE.Scene();
    sceneA.fog = null;
    sceneB.fog = fogB;
    const { root, disposeGeo } = makeWaterMount(10);
    sceneA.add(root);
    const mounted = mountAshfoxWorldWater(root);

    cam.position.set(0, 6, 0);
    mounted.prepareCamera(sceneA, cam);
    assert.notEqual(sceneA.fog, null);
    assert.equal(sceneA.userData.__ashfoxUnderwater, 1);

    mounted.prepareCamera(sceneB, cam);
    assert.equal(sceneA.fog, null);
    assert.equal(sceneA.userData.__ashfoxUnderwater, 0);
    assert.notEqual(sceneB.fog, fogB);
    assert.equal(sceneB.userData.__ashfoxUnderwater, 1);

    mounted.dispose();
    mounted.dispose();
    assert.equal(sceneA.fog, null);
    assert.equal(sceneB.fog, fogB);
    assert.equal(sceneB.userData.__ashfoxUnderwater, 0);
    disposeGeo();
  }

  // Same-scene control and external fog replacement preservation.
  {
    const fogA = new THREE.FogExp2(0x88aacc, 0.002);
    const customFog = new THREE.FogExp2(0x223344, 0.02);
    const sceneA = new THREE.Scene();
    sceneA.fog = fogA;
    const aerialA = makeAerial();
    sceneA.userData.__ashfoxAerial = aerialA;
    const { root, disposeGeo } = makeWaterMount(10);
    sceneA.add(root);
    const mounted = mountAshfoxWorldWater(root);

    cam.position.set(0, 6, 0);
    mounted.prepareCamera(sceneA, cam);
    assert.notEqual(sceneA.fog, fogA);
    cam.position.set(0, 20, 0);
    mounted.prepareCamera(sceneA, cam);
    assert.equal(sceneA.fog, fogA);
    assert.equal(aerialA.uAshfoxUnderwater.value, 0);

    cam.position.set(0, 6, 0);
    mounted.prepareCamera(sceneA, cam);
    sceneA.fog = customFog;
    mounted.dispose();
    assert.equal(sceneA.fog, customFog);
    assert.equal(aerialA.uAshfoxUnderwater.value, 0);
    assert.equal(hooksOf(sceneA), 0);
    disposeGeo();
  }
}

// 2. Named water body override binding and unmatched-ID diagnostics.
{
  const baseWater = baseProd.water;
  const baseIds = baseWater.map((w) => w.id);
  const riverId = baseWater.find((w) => w.kind === 'stream' || w.kind === 'river')!.id;
  assert.deepEqual(baseIds, ['river_1', 'river_1_fall_1', 'sea']);
  const byId = (water: readonly ResolvedWater[], id: string) => water.find((w) => w.id === id)!;
  const declLineCol = (src: string, needle: string) => {
    const offset = src.indexOf(needle);
    assert.ok(offset >= 0, `missing needle: ${needle}`);
    const before = src.slice(0, offset).split('\n');
    return { offset, line: before.length, column: before[before.length - 1]!.length + 1 };
  };

  const validCases = [
    {
      label: 'matched sea control',
      decls: ['  water sea { preset = deep_ocean; clarity = 0.2; foam_strength = 0.95; }'],
      check: (water: readonly ResolvedWater[]) => {
        const sea = byId(water, 'sea');
        assert.equal(sea.preset, 'deep_ocean');
        assert.equal(sea.clarity, 0.2);
        assert.equal(sea.foamStrength, 0.95);
        assert.deepEqual(byId(water, riverId), byId(baseWater, riverId));
      },
    },
    {
      label: 'valid generated river_1',
      decls: [`  water ${riverId} { preset = swamp; clarity = 0.25; foam_strength = 0.75; }`],
      check: (water: readonly ResolvedWater[]) => {
        const river = byId(water, riverId);
        assert.equal(river.preset, 'swamp');
        assert.equal(river.clarity, 0.25);
        assert.equal(river.foamStrength, 0.75);
        assert.deepEqual(byId(water, 'sea'), byId(baseWater, 'sea'));
      },
    },
  ];
  for (const tc of validCases) {
    const compiled = compileWithStdLook(
      parseWorldSource(multiBodyWorld(`${tc.decls.join('\n')}\n`), 'multibody_probe.ashfox'),
    );
    assert.deepEqual(
      compiled.water.map((w) => w.id),
      baseIds,
      tc.label,
    );
    tc.check(compiled.water);
  }

  const invalidCases = [
    {
      label: 'unmatched water ocean',
      decls: ['  water ocean { preset = deep_ocean; clarity = 0.2; foam_strength = 0.95; }'],
      expectedIds: ['ocean'],
    },
    {
      label: 'mixed valid sea and unmatched ocean',
      decls: [
        '  water sea { preset = deep_ocean; clarity = 0.2; foam_strength = 0.95; }',
        '  water ocean { preset = deep_ocean; clarity = 0.2; }',
        '  water lagoon { preset = murky_pond; }',
      ],
      expectedIds: ['ocean', 'lagoon'],
    },
  ];
  for (const tc of invalidCases) {
    const src = multiBodyWorld(`${tc.decls.join('\n')}\n`);
    let caught: unknown;
    try {
      compileWithStdLook(parseWorldSource(src, 'multibody_probe.ashfox'));
    } catch (err) {
      caught = err;
    }
    assert.ok(caught instanceof WorldInputError, `${tc.label}: expected WorldInputError`);
    const { diagnostics } = caught;
    assert.equal(diagnostics.length, tc.expectedIds.length, tc.label);
    for (let i = 0; i < tc.expectedIds.length; i += 1) {
      const id = tc.expectedIds[i]!;
      const diag = diagnostics[i]!;
      const needle = `water ${id} {`;
      const pos = declLineCol(src, needle);
      assert.equal(diag.code, 'world.syntax', tc.label);
      assert.equal(diag.actual, id, tc.label);
      assert.match(diag.message, new RegExp(`water body id.*${id}`), tc.label);
      assert.deepEqual(diag.expected, { type: 'water body id', fields: baseIds }, tc.label);
      assert.equal(diag.location?.file, 'multibody_probe.ashfox', tc.label);
      assert.equal(diag.location?.line, pos.line, tc.label);
      assert.equal(diag.location?.column, pos.column, tc.label);
      assert.equal(diag.location?.span?.start.offset, pos.offset, tc.label);
    }
  }

  // Existing preset diagnostics remain intact for valid water body IDs.
  assert.throws(
    () =>
      compileWithStdLook(
        parseWorldSource(
          multiBodyWorld('  water sea { preset = no_such_preset; }\n'),
          'multibody_probe.ashfox',
        ),
      ),
    (err: unknown) =>
      err instanceof WorldInputError &&
      err.diagnostics.some(
        (d) =>
          d.code === 'world.syntax' &&
          d.actual === 'no_such_preset' &&
          /water preset/.test(d.message),
      ),
  );
}

// 2b. Table-driven water settings overrides, isolated fields, zeroes, source precedence, and validation.
{
  const riverId = baseProd.water.find((w) => w.kind === 'stream' || w.kind === 'river')!.id;
  const srcProd = compileWithStdLook(
    parseWorldSource(
      multiBodyWorld(
        `  water { refraction_strength = 0.3; }\n` +
          `  water ${riverId} { clarity = 0.25; foam_strength = 0; }\n`,
      ),
      'multibody_probe.ashfox',
    ),
  );
  const defBundle = buildWorldGltfBundle(baseProd);
  const defManifest = readWorldManifest(JSON.parse(defBundle.manifestJson));
  const defTexPaths = defBundle.textures.map((t) => t.path);
  for (const emptySettings of [undefined, {}, { water: {} }] as (
    AshfoxSettingsOverride | undefined
  )[]) {
    const drafts = [prepareWorldChunk(baseProd, 0, 0, emptySettings)];
    packWorldSurfaces(baseProd, drafts);
    const glbs = drafts.map((d) => encodeChunkDraft(d.draft));
    const horizon = buildWorldHorizonGlb(baseProd, emptySettings);
    const manifestJson = buildWorldManifestJson(
      baseProd,
      drafts.map((d) => d.meta),
      defBundle.canopyGlbBytes !== undefined,
      defTexPaths,
      emptySettings,
    );
    assert.equal(manifestJson, defBundle.manifestJson);
    assert.deepEqual(horizon, defBundle.horizonGlbBytes);
    assert.deepEqual(
      glbs,
      defBundle.chunks.map((c) => c.glbBytes),
    );
  }
  const blocksOnly = buildWorldGltfBundle(baseProd, { blocks: { maxColors: 3 } });
  const blocksManifest = readWorldManifest(JSON.parse(blocksOnly.manifestJson));
  assert.deepEqual(blocksManifest.water, defManifest.water);
  assert.equal(blocksManifest.waterFlowSpeed, defManifest.waterFlowSpeed);
  assert.deepEqual(blocksOnly.horizonGlbBytes, defBundle.horizonGlbBytes);
  const isolatedCases = [
    ['clarity', 0.99, 'clarity'],
    ['waveAmplitude', 3, 'waveAmplitudeM'],
    ['refraction', 2, 'refractionStrength'],
    ['foamStrength', 2, 'foamStrength'],
    ['causticsStrength', 2, 'causticStrength'],
    ['godRayStrength', 1.5, 'godRayStrength'],
    ['underwaterClarity', 0.2, 'underwaterClarity'],
  ] as const;
  for (const [settingKey, val, manifestKey] of isolatedCases) {
    const opts: AshfoxSettingsOverride = { water: { [settingKey]: val } };
    const m = manifestFor(baseProd, opts);
    assert.equal(m.waterFlowSpeed, 1);
    for (let i = 0; i < m.water!.length; i += 1) {
      const actual = m.water![i]!;
      const expected = defManifest.water![i]!;
      assert.equal(actual[manifestKey], val, `${settingKey} -> ${manifestKey}`);
      for (const [, , otherKey] of isolatedCases) {
        if (otherKey !== manifestKey) assert.equal(actual[otherKey], expected[otherKey]);
      }
      if (settingKey === 'clarity') {
        assert.notDeepEqual(actual.extinctionPerMeter, expected.extinctionPerMeter);
      } else {
        assert.deepEqual(actual.extinctionPerMeter, expected.extinctionPerMeter);
      }
    }
    if (settingKey === 'waveAmplitude') {
      const verts = readGlbWaterVertices(buildWorldHorizonGlb(baseProd, opts), '_horizon_water');
      assert.ok(verts.some((v) => v.motion[1] === 3));
    }
  }

  const zeroSettings: AshfoxSettingsOverride = {
    water: {
      clarity: 0,
      waveAmplitude: 0,
      refraction: 0,
      foamStrength: 0,
      causticsStrength: 0,
      godRayStrength: 0,
      underwaterClarity: 0,
      flowSpeed: 0,
    },
  };
  const zeroManifest = manifestFor(baseProd, zeroSettings);
  assert.equal(zeroManifest.waterFlowSpeed, 0);
  for (const w of zeroManifest.water!) {
    assert.equal(w.clarity, 0);
    assert.equal(w.waveAmplitudeM, 0);
    assert.equal(w.refractionStrength, 0);
    assert.equal(w.foamStrength, 0);
    assert.equal(w.causticStrength, 0);
    assert.equal(w.godRayStrength, 0);
    assert.equal(w.underwaterClarity, 0);
  }
  const zeroHorizon = waterPrimitives(
    parseGlbJson(buildWorldHorizonGlb(baseProd, zeroSettings)),
    'multibody_probe_horizon_water',
  );
  for (const p of zeroHorizon) {
    assert.equal(p.material.pbrMetallicRoughness?.baseColorFactor?.[3], 0.99);
    assert.equal(p.material.extras?.ashfoxWater?.flowSpeed, 0);
  }

  const precSettings: AshfoxSettingsOverride = {
    water: {
      clarity: 0.99,
      waveAmplitude: 3,
      refraction: 2,
      foamStrength: 2,
      causticsStrength: 2,
      godRayStrength: 1.5,
      underwaterClarity: 0.2,
      flowSpeed: 5,
    },
  };
  const precManifest = manifestFor(srcProd, precSettings);
  assert.equal(precManifest.waterFlowSpeed, 5);
  const seaIdx = precManifest.water!.findIndex((w) => w.id === 'sea');
  const riverIdx = precManifest.water!.findIndex((w) => w.id === riverId);
  const sea = precManifest.water![seaIdx]!;
  const river = precManifest.water![riverIdx]!;
  assert.equal(sea.clarity, 0.99);
  assert.equal(sea.refractionStrength, 0.3);
  assert.equal(sea.waveAmplitudeM, 3);
  assert.equal(sea.foamStrength, 2);
  assert.equal(sea.causticStrength, 2);
  assert.equal(river.clarity, 0.25);
  assert.equal(river.refractionStrength, 0.3);
  assert.equal(river.foamStrength, 0);
  assert.equal(river.waveAmplitudeM, 3);
  assert.equal(river.causticStrength, 2);
  const precHorizon = waterPrimitives(
    parseGlbJson(buildWorldHorizonGlb(srcProd, precSettings)),
    'multibody_probe_horizon_water',
  );
  const findMat = (idx: number) =>
    precHorizon.find((p) => p.material.extras?.ashfoxWater?.bodyIndex === idx)!.material;
  assert.equal(findMat(seaIdx).pbrMetallicRoughness?.baseColorFactor?.[3], 0.693);
  assert.equal(findMat(riverIdx).pbrMetallicRoughness?.baseColorFactor?.[3], 0.915);
  assert.equal(findMat(seaIdx).extras?.ashfoxWater?.flowSpeed, 5);

  const root = new THREE.Group();
  // A body that states a clock for its waves goes by it.
  const clocked = precManifest.water!.map((b) => (b.id === river.id ? { ...b, waveClock: 0 } : b));
  root.userData.worldMeta = { ...precManifest, water: clocked };
  const meshes: THREE.Mesh[] = [seaIdx, riverIdx].map((idx) => {
    const mat = new THREE.MeshStandardMaterial({ name: 'world_water' });
    mat.userData.ashfoxWater = findMat(idx).extras!.ashfoxWater;
    return new THREE.Mesh(new THREE.PlaneGeometry(4, 4), mat);
  });
  root.add(...meshes);
  const mounted = mountAshfoxWorldWater(root);
  for (const [mesh, body, clock] of [
    [meshes[0]!, sea, 5],
    [meshes[1]!, river, 0],
  ] as const) {
    assertBody(mesh.material, 0, body, clock);
    const u = (mesh.material as THREE.ShaderMaterial).uniforms;
    assert.equal(u.uHasBodyIndex!.value, 0);
    assert.equal(u.uWaveAmplitude!.value, body.waveAmplitudeM);
  }
  mounted.dispose();

  // Water that names no body is one draw: each vertex names it, and the slots follow the records.
  const indexed = new THREE.Group();
  indexed.userData.worldMeta = { ...precManifest, water: clocked };
  const shared = [0, 1].map(
    (): THREE.Mesh =>
      new THREE.Mesh(
        new THREE.PlaneGeometry(4, 4),
        new THREE.MeshStandardMaterial({ name: 'world_water' }),
      ),
  );
  indexed.add(...shared);
  const one = mountAshfoxWorldWater(indexed);
  assert.equal(shared[0]!.material, shared[1]!.material);
  assert.equal((shared[0]!.material as THREE.ShaderMaterial).uniforms.uHasBodyIndex!.value, 1);
  clocked.forEach((body, slot) =>
    assertBody(shared[0]!.material, slot, body, body.id === river.id ? 0 : 5),
  );
  one.dispose();

  for (const [key, bad] of [
    ['clarity', 1.1],
    ['clarity', -0.1],
    ['waveAmplitude', 3.5],
    ['refraction', 2.5],
    ['foamStrength', -0.5],
    ['causticsStrength', 2.1],
    ['godRayStrength', 2.1],
    ['underwaterClarity', 1.1],
    ['flowSpeed', 11],
  ] as const) {
    assert.throws(
      () => buildWorldGltfBundle(baseProd, { water: { [key]: bad } }),
      (err: unknown) => err instanceof SettingsInputError && err.pointer === `/water/${key}`,
    );
  }
}

// 3. Real Chrome WebGL2 extinction and foam controls.
registerTest(
  (async () => {
    // Import readRepo helper lazily for shader contract checks.
    const { readFileSync } = await import('node:fs');
    const { resolve } = await import('node:path');
    const readRepo = (rel: string) => readFileSync(resolve(__dirname, '../../../../', rel), 'utf8');
    const lib = testWorldWater('extinction_probe.ashfox');
    const murky: ResolvedWater = {
      id: 'sea',
      kind: 'ocean',
      ...lib.presets.murky_pond,
    };
    const mat = createAshfoxWaterMaterial(new Set(), undefined, { resolved: murky });
    assert.deepEqual(bodyOf(mat, 'uBodyAbsorb').slice(0, 3), [...murky.extinctionPerMeter]);
    mat.dispose();

    const glsl = emitGlslCore('noise', 'waterMotion', 'waterOptics', 'waterSurface');
    const marExt = WORLD_WATER_TUNING.marineExtinctionPerMeter;
    const clearSea = manifestFor(baseProd, {
      water: { clarity: 0.99, waveAmplitude: 3, refraction: 2, foamStrength: 2 },
    }).water!.find((w) => w.id === 'sea')!;
    const zeroSea = manifestFor(baseProd, {
      water: { clarity: 0, waveAmplitude: 0, refraction: 0, foamStrength: 0 },
    }).water!.find((w) => w.id === 'sea')!;
    const probes = [
      `vec4(ashfoxBeerLambert(${gv(murky.extinctionPerMeter)}, 2.0), 1.0)`,
      `vec4(ashfoxBeerLambert(ashfoxWaterExtinction(${gv(murky.extinctionPerMeter)}, ${gv(marExt)}, 1.0, ${gf(murky.clarity)}), 2.0), 1.0)`,
      `vec4(ashfoxWaterFoam(0.03, vec2(1.2, 0.7), 0.5, 0.85, 0.0, 0.75, 0.38, 1.8), ashfoxWaterFoam(0.03, vec2(1.2, 0.7), 0.5, 0.0, 1.0, 0.75, 0.38, 1.8), ashfoxWaterFoam(5.0, vec2(1.2, 0.7), 0.5, 0.85, 3.0, 0.75, 0.38, 1.8), ashfoxWaterFoam(5.0, vec2(1.2, 0.7), 0.5, 0.0, 2.0, 0.75, 0.38, 1.8))`,
      `vec4(ashfoxBeerLambert(${gv(clearSea.extinctionPerMeter)}, 2.0), ashfoxWaterFoam(0.03, vec2(1.2, 0.7), 0.5, 0.0, 1.0, ${gf(clearSea.foamStrength)}, 0.38, 1.8))`,
      `vec4(ashfoxBeerLambert(${gv(zeroSea.extinctionPerMeter)}, 2.0), ashfoxWaterFoam(0.03, vec2(1.2, 0.7), 0.5, 0.0, 1.0, ${gf(zeroSea.foamStrength)}, 0.38, 1.8))`,
      `vec4(ashfoxWaterRefractOffset(vec3(0.5, 0.2, 0.8), 1.0, ${gf(clearSea.refractionStrength)}, 24.0), ashfoxWaterRefractOffset(vec3(0.5, 0.2, 0.8), 1.0, ${gf(zeroSea.refractionStrength)}, 24.0))`,
      `vec4(ashfoxWaterMotion(vec2(2.0, 1.0), vec2(0.0), 128.5, vec2(0.0), vec4(13.5, ${gf(clearSea.waveAmplitudeM)}, 0.5, 0.065), 1.2, vec3(1.0, 0.0, 0.0)), ashfoxWaterMotion(vec2(2.0, 1.0), vec2(0.0), 128.5, vec2(0.0), vec4(13.5, ${gf(zeroSea.waveAmplitudeM)}, 0.5, 0.065), 1.2, vec3(1.0, 0.0, 0.0)).y)`,
    ];
    const dsProbes = [
      'vec4(ashfoxPomEffectiveSteps(0.0),ashfoxPomEffectiveSteps(6.0),ashfoxPomEffectiveSteps(8.0),ashfoxPomEffectiveSteps(16.0))',
      'vec4(ashfoxPomDepthOffsetM(0.5,0.04,0.5),ashfoxPomDepthOffsetM(0.5,0.04,0.05),ashfoxPomProjectedDepth(4.0,0.04,-1.002002,-0.2002002,0,0),ashfoxPomProjectedDepth(4.0,0.04,0.001001,0.1001001,1,0))',
      'vec4(ashfoxPomHeightGradient(0.8,0.2,0.6,0.4,0.004,0.04,1.0),ashfoxPomExposedBevel(vec4(0.0,0.5,0.5,0.5),uvec4(1u,0u,2u,3u),1u,0.035,0.65))',
      'vec4(ashfoxPomExposedBevel(vec4(0.0),uvec4(0u,2u,3u,4u),1u,0.035,0.65),ashfoxPomContactShadow(0.9,0.5,0.4,0.02,1.0),ashfoxPomContactShadow(0.9,0.5,-0.1,0.02,1.0))',
    ];
    const waterFragGlsl = readRepo(
      'packages/library/sdk/three/adapters/v185/shaders/worldWater.frag.glsl',
    );
    const refrGlsl = waterFragGlsl.match(
      /bool ashfoxWaterUvInside[\s\S]*?bool ashfoxWaterRefrDepthValid[\s\S]*?\n\}/,
    )![0];
    const v2Probes = [
      'vec4(ashfoxWaterUvInside(vec2(0.5),0.002)?1.:0.,ashfoxWaterUvInside(vec2(0.001,0.5),0.002)?1.:0.,ashfoxWaterRefrDepthValid(5.2,5.0,0.002)?1.:0.,ashfoxWaterRefrDepthValid(4.99,5.0,0.002)?1.:0.)',
      'vec4(ashfoxWaterTransmittance(vec3(0.45,0.12,0.045),0.1,0.1).r,ashfoxWaterTransmittance(vec3(0.45,0.12,0.045),1.0,1.0).r,ashfoxWaterTransmittance(vec3(0.45,0.12,0.045),4.0,4.0).r,ashfoxWaterComposite(vec3(0.4,0.5,0.6),vec3(0.7,0.8,0.9),vec3(0.5),0.3,1.0,1.0).r)',
    ];
    const [rows, dsR, v2R] = await runWebgl2Probes([
      { label: 'water-bind', glsl, main: probeSwitch(probes), count: probes.length },
      {
        label: 'depth',
        glsl: emitGlslCore('noise', 'surface', 'terrainCrevice', 'terrainPom'),
        main: probeSwitch(dsProbes),
        count: 4,
      },
      {
        label: 'v2-optics',
        glsl: `${emitGlslCore('waterOptics')}\n${refrGlsl}`,
        main: probeSwitch(v2Probes),
        count: v2Probes.length,
      },
    ]);
    assert.deepEqual([...v2R![0]!], [1, 0, 1, 0], 'water UV & foreground leak rejection');
    assert.ok(
      v2R![1]![0]! > v2R![1]![1]! && v2R![1]![1]! > v2R![1]![2]! && v2R![1]![3]! <= 0.7 + 1e-5,
      `monotone transmission & bounded energy: ${v2R![1]}`,
    );
    const readShd = (p: string) =>
      readRepo(`packages/library/sdk/three/adapters/v185/shaders/${p}`);
    assert.ok(
      !readShd('worldAerial.glsl').includes('uAshfoxWetTuning.z') &&
        !readShd('worldAerial.glsl').includes('uAshfoxWetTuning.w') &&
        !readShd('worldPom.glsl').includes('uAshfoxWetRoughnessFloor') &&
        !/ashfoxTerrainDirect[\s\S]*?ashfoxSunTransmission/.test(
          readShd('worldPom.glsl').split('// @section arr_physical_frag')[0]!,
        ) &&
        !readShd('worldWater.frag.glsl').includes('chromaBed') &&
        !readShd('post.glsl')
          .split('// @section gtaoFrag')[0]!
          .match(/ashfoxWetSurfaceRoughness\([\s\S]*?0\.02\s*\)/),
      'legacy wet floor override, double shadow/flatten, and cyan bed gain deleted',
    );
    assert.ok(Math.abs(rows![0]![2] - rows![1]![2]) > 0.5);
    assert.equal(rows![2]![0], 0);
    assert.ok(rows![2]![1] > 0 && rows![2]![2] > 0);
    assert.equal(rows![2]![3], 0);
    assert.ok(rows![3]![0] > rows![4]![0], 'higher clarity transmits more light');
    assert.ok(rows![3]![3] > 0 && rows![4]![3] === 0, 'foamStrength 0 disables foam');
    assert.ok(Math.abs(rows![5]![0]) > 0 && rows![5]![2] === 0, 'refraction 0 disables offset');
    assert.ok(
      Math.abs(rows![6]![1]) > 0 && rows![6]![3] === 0,
      'waveAmplitude 0 flattens the swell',
    );
    const dsIn: ds.DepthSurfaceFrameInput = {
      version: 1,
      tier: 'high',
      width: 1920,
      height: 1080,
      nearM: 0.1,
      farM: 100,
      depthConvention: 'ndc-gl',
      pomDepthM: 0.04,
    };
    const tv = (['balanced', 'high', 'ultra'] as const).map(
      (t) => ds.DEPTH_SURFACE_TIERS[t].pomSteps,
    );
    assert.deepEqual(
      [
        ds.validateDepthSurfaceInput(dsIn).ok,
        ds.validateDepthSurfaceInput({ ...dsIn, pomDepthM: 0.08 }).ok,
        ds.validateDepthSurfaceInput({ ...dsIn, farM: 0.05 }).ok,
        ...tv,
        ...[0, 6, 8, 16].map(ds.resolvePomEffectiveSteps),
        ...dsR![0]!,
        dsR![3]![0],
        dsR![3]![1],
        dsR![3]![3],
      ],
      [true, false, false, 12, 20, 32, 0, 12, 20, 32, 0, 12, 20, 32, 0, 0, 1],
    );
    assert.deepEqual(
      [
        ds.shouldUseDepthWritePom(4, 0.04, 1080, 1.732),
        ds.shouldUseDepthWritePom(10, 0.04, 1080, 1.732),
        ds.shouldUseDepthWritePom(4, 0.002, 1080, 1.732),
        ds.evalPomDispFade(4, 0.002, 935),
        ds.selectPomDepthVariant(3, 0.03, 1080, 1.732),
        ds.selectPomDepthVariant(9.2, 0.02, 1080, 1.732),
        ds.selectPomDepthVariant(10, 0.05, 1080, 1.732),
      ],
      [true, false, false, 0, 'near', 'mid', 'far'],
    );
    for (const [a, b, tol] of [
      [dsR![1]![0]!, ds.evalPomDepthOffsetM(0.5, 0.04, 0.5), 1e-5],
      [dsR![1]![1]!, ds.evalPomDepthOffsetM(0.5, 0.04, 0.05), 1e-5],
      [dsR![1]![2]!, ds.evalPomProjectedDepth(4, 0.04, -1.002002, -0.2002002, 0, false), 1e-5],
      [dsR![1]![3]!, ds.evalPomProjectedDepth(4, 0.04, 0.001001, 0.1001001, 1, false), 1e-5],
      [dsR![2]![0]!, ds.evalPomHeightGradient(0.8, 0.2, 0.6, 0.4, 0.004, 0.04, 1)[0]!, 1e-4],
      [dsR![2]![2]!, ds.evalPomExposedBevel([0, 0.5, 0.5, 0.5], [1, 0, 2, 3], 1)[0]!, 1e-5],
      [dsR![3]![2]!, ds.evalPomContactShadow(0.9, 0.5, 0.4, 0.02, 1), 1e-5],
    ] as const) {
      assert.ok(Math.abs(a - b) < tol);
    }
    const wIn: ds.WaterRefractInput = {
      screenUv: [0.5, 0.5],
      refractOffsetUv: [0.02, 0],
      waterViewZ: 5,
      centerSceneDepthM: 6,
      refrSceneDepthM: 6.5,
      extinctionRgb: [0.45, 0.12, 0.045],
      waterWorldY: 0,
      centerBedWorldY: -0.35,
      refrBedWorldY: -0.35,
      viewPathCenterM: 0.35,
      viewPathRefrM: 0.35,
      sunDirY: 0.8,
      isValidRefrSample: true,
    };
    const sh = ds.evalWaterRefraction(wIn);
    const dp = ds.evalWaterRefraction({ ...wIn, viewPathCenterM: 2.5, viewPathRefrM: 2.5 });
    const fg = ds.evalWaterRefraction({ ...wIn, refrSceneDepthM: 4.2 });
    const off = ds.evalWaterRefraction({ ...wIn, screenUv: [0.99, 0.5] });
    assert.ok(sh.usedRefractedUv && dp.transmittanceRgb[0] < sh.transmittanceRgb[0]);
    assert.deepEqual([fg.rejectReason, off.rejectReason], ['foreground-crossing', 'offscreen']);

    // 4. Streamed world without horizon water: unload/reload/partial/custom/dispose in real WebGL2.
    await runBrowserModule(`
import * as THREE from 'three';
import {
  AshfoxPostGraph,
  applyWaterSsrHandoff,
  createAshfoxWaterMaterial,
} from './packages/library/sdk/three/adapters/v185';
import postGlsl from './packages/library/sdk/three/adapters/v185/shaders/post.glsl';
import { parseGlslSections } from './packages/library/sdk/three/core/glslSections';
import { PostGbufferPass } from './packages/library/sdk/three/core/postGbuffer';
import { ThreeWaterSnapshotPool } from './packages/library/sdk/three/core/depthSurface';
import {
  bindChunkWaterMeshes,
  createWaterSurfaceRegistry,
  mountAshfoxWorldWater,
} from './packages/library/sdk/three/core/worldWaterMount';
${THREE_TEST_PRELUDE}
const wetCount = (g: { readonly wetMask: Uint8Array }) => {
  let n = 0;
  for (let i = 0; i < g.wetMask.length; i += 1) n += g.wetMask[i]!;
  return n;
};
const makeWaterChunk = (x: number, z: number, y: number) => {
  const grp = new THREE.Group();
  const geo = new THREE.PlaneGeometry(8, 8);
  geo.rotateX(-Math.PI / 2);
  const mat = new THREE.MeshStandardMaterial({ name: 'world_water' });
  const mesh = new THREE.Mesh(geo, mat);
  mesh.position.set(x, y, z);
  mesh.userData.ashfoxRole = 'water';
  grp.add(mesh);
  return { grp, mesh };
};
export async function run() {
  const canvas = document.createElement('canvas');
  canvas.width = 64;
  canvas.height = 64;
  const renderer = new THREE.WebGLRenderer({ canvas, antialias: false });
  failOnShaderError(renderer);
  const gl = renderer.getContext();
  try {
    for (const mode of ['default', 'custom'] as const) {
      const scene = new THREE.Scene();
      const origFog = new THREE.FogExp2('#88aacc', 0.002);
      scene.fog = origFog;
      const cam = new THREE.PerspectiveCamera(60, 1, 0.1, 200);
      cam.position.set(0, 6, 0);
      const shoreEvents: boolean[] = [];
      const reg = createWaterSurfaceRegistry({
        seaLevel: 10,
        gridBounds: { minX: -64, minZ: -64, maxX: 64, maxZ: 64 },
        onShoreGridChange: (hasWater) => shoreEvents.push(hasWater),
      });
      const customMat =
        mode === 'custom'
          ? new THREE.ShaderMaterial({
              vertexShader: 'void main(){gl_Position=projectionMatrix*modelViewMatrix*vec4(position,1.0);}',
              fragmentShader: 'uniform float uIsUnderwater; void main(){gl_FragColor=vec4(0.0,0.4,0.8+0.1*uIsUnderwater,1.0);}',
              uniforms: { uIsUnderwater: { value: 0 } },
            })
          : null;
      if (customMat) reg.setCustomMaterial(customMat);

      // Initial empty sync (no horizon water) is idempotent on repeat.
      reg.syncBinding();
      const initCalls = shoreEvents.length;
      reg.syncBinding();
      eq(shoreEvents.length, initCalls, mode + ': repeat initial empty sync');

      // Load one wet chunk and move camera underwater.
      const chunkA = makeWaterChunk(0, 0, 10);
      scene.add(chunkA.grp);
      bindChunkWaterMeshes(chunkA.grp, reg.meshes, customMat, reg.adoptExportedConfig);
      reg.syncBinding();
      const boundMatA = chunkA.mesh.material as THREE.ShaderMaterial;
      ok(wetCount(reg.underwater.getWaterGrid()) > 0, mode + ': chunkA wet cells');
      eq(shoreEvents[shoreEvents.length - 1], true, mode + ': shore added');
      eq(reg.updateUnderwater(scene, cam), 1, mode + ': underwater=1');
      eq(scene.userData.__ashfoxUnderwater, 1, mode + ': scene underwater=1');
      ok(scene.fog !== origFog, mode + ': fog switched underwater');
      eq(boundMatA.uniforms.uIsUnderwater!.value, 1, mode + ': uIsUnderwater=1');
      renderer.render(scene, cam);
      eq(gl.getError(), gl.NO_ERROR, mode + ': GL render underwater');

      // Unload the last wet chunk -> clear wet cells, material state, fog, and shore once.
      const callsBeforeUnload = shoreEvents.length;
      reg.meshes.delete(chunkA.mesh);
      chunkA.grp.removeFromParent();
      reg.syncBinding();
      eq(wetCount(reg.underwater.getWaterGrid()), 0, mode + ': wet cells cleared');
      eq(reg.underwater.getWaterGrid().skirtY, -Infinity, mode + ': skirtY cleared');
      eq(boundMatA.uniforms.uIsUnderwater!.value, 0, mode + ': uIsUnderwater cleared on unload');
      eq(shoreEvents.length, callsBeforeUnload + 1, mode + ': shore removal signaled once');
      eq(shoreEvents[shoreEvents.length - 1], false, mode + ': shore false');
      // Sentinel proves activeMats dropped the unloaded material reference.
      boundMatA.uniforms.uIsUnderwater!.value = 0.77;
      eq(reg.updateUnderwater(scene, cam), 0, mode + ': underwater=0 after unload');
      eq(scene.userData.__ashfoxUnderwater, 0, mode + ': scene underwater=0 after unload');
      eq(scene.fog, origFog, mode + ': original fog restored');
      eq(boundMatA.uniforms.uIsUnderwater!.value, 0.77, mode + ': no stale activeMat ref');
      renderer.render(scene, cam);
      eq(gl.getError(), gl.NO_ERROR, mode + ': GL render dry');

      // Repeated empty sync stays idempotent.
      const callsAfterUnload = shoreEvents.length;
      reg.syncBinding();
      reg.syncBinding();
      eq(shoreEvents.length, callsAfterUnload, mode + ': repeated empty sync idempotent');
      eq(scene.fog, origFog, mode + ': fog stays original');

      // Reload the exact same chunk (proves meshCache dropped chunkA on unload).
      scene.add(chunkA.grp);
      bindChunkWaterMeshes(chunkA.grp, reg.meshes, customMat, reg.adoptExportedConfig);
      reg.syncBinding();
      eq(shoreEvents.length, callsAfterUnload + 1, mode + ': reload signals shore again');
      eq(shoreEvents[shoreEvents.length - 1], true, mode + ': reload shore true');
      ok(wetCount(reg.underwater.getWaterGrid()) > 0, mode + ': reload wet cells');
      eq(reg.updateUnderwater(scene, cam), 1, mode + ': reload underwater=1');
      ok(scene.fog !== origFog, mode + ': reload fog underwater');

      // Load second surface, unload first: remaining surface stays active.
      const chunkB = makeWaterChunk(32, 0, 10);
      scene.add(chunkB.grp);
      bindChunkWaterMeshes(chunkB.grp, reg.meshes, customMat, reg.adoptExportedConfig);
      reg.syncBinding();
      reg.meshes.delete(chunkA.mesh);
      chunkA.grp.removeFromParent();
      const callsPartial = shoreEvents.length;
      reg.syncBinding();
      eq(shoreEvents.length, callsPartial + 1, mode + ': partial unload updates shore');
      eq(shoreEvents[shoreEvents.length - 1], true, mode + ': remaining surface keeps shore true');
      cam.position.set(0, 6, 0);
      eq(reg.updateUnderwater(scene, cam), 0, mode + ': dry over unloaded chunkA');
      eq(scene.fog, origFog, mode + ': fog restored over unloaded chunkA');
      cam.position.set(32, 6, 0);
      eq(reg.updateUnderwater(scene, cam), 1, mode + ': still underwater over chunkB');
      ok(scene.fog !== origFog, mode + ': fog underwater over chunkB');
      renderer.render(scene, cam);
      eq(gl.getError(), gl.NO_ERROR, mode + ': GL render chunkB underwater');

      // Dispose while underwater restores original fog and cleans up.
      reg.dispose(scene);
      eq(scene.fog, origFog, mode + ': dispose restores original fog');
      eq(reg.meshes.size, 0, mode + ': dispose clears meshes');
      chunkB.grp.removeFromParent();
      chunkA.mesh.geometry.dispose();
      chunkB.mesh.geometry.dispose();
      customMat?.dispose();
    }

    // Cross-scene standalone mount in real WebGL2: destination submerges/surfaces independently.
    {
      const sceneA = new THREE.Scene();
      const sceneB = new THREE.Scene();
      const fogA = new THREE.FogExp2('#88aacc', 0.002);
      const fogB = new THREE.FogExp2('#ff3333', 0.01);
      sceneA.fog = fogA;
      sceneB.fog = fogB;
      const root = new THREE.Group();
      root.userData.worldMeta = { seaLevel: 10 };
      const geo = new THREE.PlaneGeometry(32, 32).rotateX(-Math.PI / 2);
      const waterMesh = new THREE.Mesh(geo, new THREE.MeshStandardMaterial({ name: 'world_water' }));
      waterMesh.position.set(0, 10, 0);
      waterMesh.userData.ashfoxRole = 'water';
      root.add(waterMesh);
      sceneA.add(root);
      const mounted = mountAshfoxWorldWater(root);
      const mat = waterMesh.material as THREE.ShaderMaterial;
      const cam = new THREE.PerspectiveCamera(60, 1, 0.1, 200);

      cam.position.set(0, 6, 0);
      mounted.prepareCamera(sceneA, cam);
      eq(mat.uniforms.uIsUnderwater!.value, 1, 'cross-scene: A submerged uniform');
      ok(sceneA.fog !== fogA, 'cross-scene: A submerged fog');
      renderer.render(sceneA, cam);
      eq(gl.getError(), gl.NO_ERROR, 'cross-scene: GL render A submerged');

      sceneB.add(root);
      mounted.update(0.016);
      eq(sceneA.fog, fogA, 'cross-scene: A restored on move');
      eq(sceneB.fog, fogB, 'cross-scene: B untouched on move');
      eq(waterMesh.material, mat, 'cross-scene: material preserved');
      eq(mat.uniforms.uIsUnderwater!.value, 0, 'cross-scene: uniform cleared on move');

      cam.position.set(0, 6, 0);
      mounted.prepareCamera(sceneB, cam);
      eq(mat.uniforms.uIsUnderwater!.value, 1, 'cross-scene: B submerged uniform');
      ok(sceneB.fog !== fogB, 'cross-scene: B submerged fog');
      eq(sceneA.fog, fogA, 'cross-scene: A stays restored while B submerged');
      renderer.render(sceneB, cam);
      eq(gl.getError(), gl.NO_ERROR, 'cross-scene: GL render B submerged');

      cam.position.set(0, 20, 0);
      mounted.prepareCamera(sceneB, cam);
      eq(mat.uniforms.uIsUnderwater!.value, 0, 'cross-scene: B surfaced uniform');
      eq(sceneB.fog, fogB, 'cross-scene: B surfaced fog');
      renderer.render(sceneB, cam);
      eq(gl.getError(), gl.NO_ERROR, 'cross-scene: GL render B surfaced');

      cam.position.set(0, 6, 0);
      mounted.prepareCamera(sceneB, cam);
      ok(sceneB.fog !== fogB, 'cross-scene: B re-submerged fog');
      mounted.dispose();
      mounted.dispose();
      eq(sceneA.fog, fogA, 'cross-scene: A fog after dispose');
      eq(sceneB.fog, fogB, 'cross-scene: B fog after dispose');
      geo.dispose();
    }

    // 5. Look P2-C ThreeWaterSnapshotPool capture/no-realloc/bind/SSR handoff/dispose.
    {
      const sc = new THREE.Scene(), cam = new THREE.PerspectiveCamera(50, 1, 0.1, 100);
      cam.position.set(0, 2, 4); cam.lookAt(0, 0, 0);
      const bed = new THREE.Mesh(new THREE.PlaneGeometry(8, 8).rotateX(-Math.PI / 2), new THREE.MeshBasicMaterial({ color: 0xaa8844 })); bed.position.y = -1;
      const wg = new THREE.PlaneGeometry(8, 8).rotateX(-Math.PI / 2), w = new THREE.Mesh(wg);
      const m = createAshfoxWaterMaterial(new Set([w]), undefined, { quality: 'high' }); w.material = m; sc.add(bed, w);
      const pool = new ThreeWaterSnapshotPool(); pool.capture(renderer, sc, cam, [w]); eq(w.visible, true, 'ds visible');
      const a1 = pool.getStats().allocations; pool.capture(renderer, sc, cam, [w]); eq(pool.getStats().allocations, a1, 'ds no realloc');
      pool.bindMaterials([m], cam, { texture: null, weight: 1 }); eq(m.uniforms.uHasSceneDepth!.value, 1, 'ds depth');
      applyWaterSsrHandoff(m.uniforms, pool.getTexture(), 0.75); eq(m.uniforms.uHasExternalSsr!.value, 1, 'ds ssr');
      applyWaterSsrHandoff(m.uniforms, null); eq(m.uniforms.uHasExternalSsr!.value, 0, 'ds ssr off');
      renderer.render(sc, cam); eq(gl.getError(), gl.NO_ERROR, 'ds gl');
      pool.unbindMaterials([m]); pool.dispose(); m.dispose(); wg.dispose(); bed.geometry.dispose(); (bed.material as THREE.Material).dispose();
    }

    // 5b. Warmed near-split throw restores state, matches control, and drops idle proxy refs.
    {
      const ormh = new THREE.DataArrayTexture(new Uint8Array([255, 128, 0, 128]), 1, 1, 1); ormh.needsUpdate = true;
      const depths = Array.from({ length: 64 }, () => new THREE.Vector4(0.08, 0, 0, 0));
      const mk = (x: number) => {
        const g = new THREE.PlaneGeometry(24, 24, 4, 4).rotateX(-Math.PI / 2);
        g.setAttribute('uv1', new THREE.Float32BufferAttribute(new Float32Array(g.attributes.uv!.count * 2), 2));
        g.setDrawRange(0, g.index!.count);
        const m = new THREE.MeshStandardMaterial({ color: 0x887766 });
        m.userData.ashfoxTerrainArray = { pomDepthM: [0.08] }; m.customProgramCacheKey = () => 't|pom:8';
        m.onBeforeCompile = (sh) => { Object.assign(sh.uniforms, { uAshfoxTerrainOrmhArr: { value: ormh }, uAshfoxHasOrmhArr: { value: 1 }, uAshfoxPomDepth: { value: depths }, uAshfoxTerrainUvScale: { value: 1 } }); sh.fragmentShader += '\\n#define ASHFOX_POM_STEPS 8\\n#define ASHFOX_POM_SHADOW_STEPS 0\\n#define ASHFOX_POM_DEPTH_WRITE 1\\n// @ashfox:frag-depth-start\\n// @ashfox:frag-depth-end\\n'; };
        const mesh = new THREE.Mesh(g, m); mesh.position.set(x, 0, 0); return mesh;
      };
      const bg = new THREE.Color(0x3366aa), sc = new THREE.Scene(), c1 = mk(-12), c2 = mk(12), grp = new THREE.Group(), prop = new THREE.Mesh(new THREE.BoxGeometry(1, 1, 1), new THREE.MeshBasicMaterial({ color: 0xdd4422 })), rear = new THREE.Mesh(new THREE.BoxGeometry(0.8, 0.2, 0.8), new THREE.MeshBasicMaterial({ color: 0x00ff00 })), w = new THREE.Mesh(new THREE.PlaneGeometry(8, 8).rotateX(-Math.PI / 2), new THREE.MeshBasicMaterial({ visible: false }));
      const m1 = c1.material, m2 = c2.material;
      sc.background = bg; prop.position.set(0, 0.5, -1); rear.position.set(-0.8, -0.3, 0); grp.add(c1); sc.add(grp, c2, prop, rear, w);
      const cam = new THREE.PerspectiveCamera(50, 1, 0.1, 100); cam.position.set(0, 1.5, 2); cam.lookAt(0, 0, 0);
      const rt = new THREE.WebGLRenderTarget(64, 64), pool = new ThreeWaterSnapshotPool(), ctrl = new ThreeWaterSnapshotPool(), origRender = renderer.render.bind(renderer);
      const cubeRt = new THREE.WebGLCubeRenderTarget(8, { generateMipmaps: true, minFilter: THREE.LinearMipmapLinearFilter, depthBuffer: false });
      const sentCam = new THREE.OrthographicCamera(-1, 1, 1, -1, 0, 1), sentSc = new THREE.Scene();
      const sentMesh = new THREE.Mesh(new THREE.PlaneGeometry(2, 2), new THREE.ShaderMaterial({ vertexShader: 'void main(){gl_Position=vec4(position.xy,0.0,1.0);}', fragmentShader: 'void main(){gl_FragColor=vec4(1.0,0.0,1.0,1.0);}', depthTest: false, depthWrite: false }));
      sentSc.add(sentMesh);
      const readCubePx = (face: number, mip: number) => { const px = new Uint8Array(4); renderer.setRenderTarget(cubeRt, face, mip); gl.readPixels(0, 0, 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, px); return [...px].join(','); };
      const proxies = new Set<THREE.Mesh>(), depthMats: THREE.Material[] = [];
      let dScene: THREE.Scene | null = null, fail = false; const boom = new Error('depth-pass-boom');
      renderer.render = (s, c) => {
        if (s !== sc && s instanceof THREE.Scene && c === cam && s.children.length > 0 && s.children.every((o) => o instanceof THREE.Mesh && !(o.material as THREE.MeshStandardMaterial).isMeshStandardMaterial)) {
          dScene = s;
          for (const ch of s.children as THREE.Mesh[]) { proxies.add(ch); if (!depthMats.includes(ch.material as THREE.Material)) depthMats.push(ch.material as THREE.Material); }
          if (fail) throw boom;
        }
        return origRender(s, c);
      };
      const checkIdle = (label: string) => ok([...proxies].every((p) => p.geometry !== c1.geometry && p.geometry !== c2.geometry && !depthMats.includes(p.material as THREE.Material)), label);
      const readPx = (p: ThreeWaterSnapshotPool) => { const o = new Uint8Array(64 * 64 * 4); renderer.setRenderTarget(rt); renderer.clear(true, true, false); p.presentOpaque(renderer); renderer.readRenderTargetPixels(rt, 0, 0, 64, 64, o); renderer.setRenderTarget(null); return o; };
      const greenPx = (px: Uint8Array) => { let n = 0; for (let i = 0; i < px.length; i += 4) if (px[i + 1]! > 200 && px[i]! < 40 && px[i + 2]! < 40) n += 1; return n; };
      const setLayers = (objs: THREE.Object3D[], layer: number) => { for (const o of objs) o.layers.set(layer); };
      try {
        pool.capture(renderer, sc, cam, [w]); ctrl.capture(renderer, sc, cam, [w]); pool.capture(renderer, sc, cam, [w]); ctrl.capture(renderer, sc, cam, [w]);
        ok(dScene !== null && proxies.size === 4, 'near split warmed (2 per pool)');
        const allocs = pool.getStats().allocations, progs = renderer.info.programs?.length ?? 0, capOk = pool.getStats().captures, n1 = c1.geometry.index!.count, n2 = c2.geometry.index!.count;
        for (const ac of [true, false]) {
          sc.background = bg; renderer.autoClear = ac; renderer.setRenderTarget(rt); renderer.shadowMap.autoUpdate = false; renderer.shadowMap.needsUpdate = true; renderer.toneMapping = THREE.ACESFilmicToneMapping; renderer.toneMappingExposure = 1.75;
          fail = true; let caught: unknown; try { pool.capture(renderer, sc, cam, [w]); } catch (e) { caught = e; } fail = false;
          eq(caught, boom, 'err'); eq(sc.background, bg, 'bg'); eq(renderer.autoClear, ac, 'autoClear'); ok(renderer.autoClearColor && renderer.autoClearDepth, 'acFlags'); eq(renderer.getRenderTarget(), rt, 'rt'); eq(renderer.getActiveCubeFace(), 0, 'rt face'); eq(renderer.getActiveMipmapLevel(), 0, 'rt mip');
          eq(renderer.shadowMap.autoUpdate, false, 'shAuto'); eq(renderer.shadowMap.needsUpdate, true, 'shNeeds'); eq(renderer.toneMapping, THREE.ACESFilmicToneMapping, 'tm'); eq(renderer.toneMappingExposure, 1.75, 'exp');
          ok(w.visible && prop.visible && grp.visible && rear.visible && c1.visible && c2.visible, 'vis'); eq([c1.geometry.drawRange.start, c1.geometry.drawRange.count, c1.geometry.groups.length, c2.geometry.drawRange.start, c2.geometry.drawRange.count, c2.geometry.groups.length].join(), '0,' + n1 + ',0,0,' + n2 + ',0', 'ranges');
          eq(pool.getStats().captures, capOk, 'not published'); eq(c1.material, m1, 'c1 mat'); eq(c2.material, m2, 'c2 mat'); checkIdle('idle throw');
        }
        renderer.setRenderTarget(null); pool.capture(renderer, sc, cam, [w]); eq(renderer.getRenderTarget(), null, 'null rt'); eq(renderer.getActiveCubeFace(), 0, 'null face'); eq(renderer.getActiveMipmapLevel(), 0, 'null mip'); ctrl.capture(renderer, sc, cam, [w]);
        eq(pool.getStats().allocations, allocs, 'no realloc'); eq(renderer.info.programs?.length ?? 0, progs, 'no recompile');
        const aPx = readPx(pool), bPx = readPx(ctrl); ok(aPx.every((v, i) => v === bPx[i]), 'matches control');
        const progs2 = renderer.info.programs?.length ?? 0;
        eq(greenPx(aPx), 0, 'rear occluded visible');
        // Hidden parent must exclude descendant depth proxy and match removed child.
        grp.visible = false; pool.capture(renderer, sc, cam, [w]);
        const hidPx = readPx(pool); ok(c1.visible, 'child visible kept'); ok(greenPx(hidPx) > 0, 'hidden parent exposes rear');
        grp.remove(c1); grp.visible = true; ctrl.capture(renderer, sc, cam, [w]);
        const remPx = readPx(ctrl); ok(hidPx.every((v, i) => v === remPx[i]), 'hidden parent matches removed');
        grp.add(c1);
        // Layer reuse across 0 and 2 only, keeping parent grp on layer 0.
        for (const [tl, cl] of [[2, 2], [0, 2], [0, 0]] as const) {
          setLayers([c1, c2], tl); setLayers([rear, cam], cl);
          pool.capture(renderer, sc, cam, [w]);
          const g = greenPx(readPx(pool));
          if (tl === cl) eq(g, 0, 'layer match occludes ' + tl); else ok(g > 0, 'layer mismatch exposes ' + tl + '/' + cl);
          eq(grp.layers.mask, 1, 'parent stays layer 0');
        }
        eq(pool.getStats().allocations, allocs, 'no realloc layers'); eq(renderer.info.programs?.length ?? 0, progs2, 'no recompile layers');
        for (const [face, mip, shouldFail] of [[3, 1, false], [3, 1, true]] as const) {
          for (const [f, m] of [[0, 0], [0, mip], [face, 0], [face, mip]] as const) { renderer.setRenderTarget(cubeRt, f, m); renderer.setClearColor(0x000000, 1); renderer.clear(true, false, false); }
          renderer.setRenderTarget(cubeRt, face, mip);
          const capsBefore = pool.getStats().captures;
          fail = shouldFail; let caught: unknown; try { pool.capture(renderer, sc, cam, [w]); } catch (e) { caught = e; } fail = false;
          eq(caught, shouldFail ? boom : undefined, 'cube err ' + shouldFail); eq(pool.getStats().captures, capsBefore + (shouldFail ? 0 : 1), 'cube caps ' + shouldFail);
          eq(renderer.getRenderTarget(), cubeRt, 'cube rt ' + shouldFail); eq(renderer.getActiveCubeFace(), face, 'cube face ' + shouldFail); eq(renderer.getActiveMipmapLevel(), mip, 'cube mip ' + shouldFail);
          renderer.render(sentSc, sentCam);
          eq(readCubePx(face, mip), '255,0,255,255', 'cube target hit ' + shouldFail); eq(readCubePx(0, mip), '0,0,0,255', 'cube face0 mip ' + shouldFail);
          eq(readCubePx(0, 0), '0,0,0,255', 'cube face0 mip0 ' + shouldFail); eq(readCubePx(face, 0), '0,0,0,255', 'cube target mip0 ' + shouldFail);
        }
        eq(pool.getStats().allocations, allocs, 'no realloc cube'); renderer.setRenderTarget(null);
        sc.remove(c2); pool.capture(renderer, sc, cam, [w]); checkIdle('idle shrink'); grp.remove(c1); pool.capture(renderer, sc, cam, [w]); checkIdle('idle unload');
        let disp = 0; c1.geometry.addEventListener('dispose', () => { disp += 1; }); (c1.material as THREE.Material).addEventListener('dispose', () => { disp += 1; }); pool.dispose(); checkIdle('idle dispose'); eq(disp, 0, 'caller kept'); eq(gl.getError(), gl.NO_ERROR, 'near split gl');
      } finally {
        renderer.render = origRender; renderer.setRenderTarget(null); pool.dispose(); ctrl.dispose(); rt.dispose(); cubeRt.dispose(); sentMesh.geometry.dispose(); (sentMesh.material as THREE.Material).dispose(); ormh.dispose();
        for (const o of [c1, c2, prop, rear, w]) { o.geometry.dispose(); (o.material as THREE.Material).dispose(); }
      }
    }

    // 5c. Water SSR handoff provides current-scene reflections on cold/reset frames and clears when disabled.
    {
      const sc = new THREE.Scene(), cam = new THREE.PerspectiveCamera(50, 1, 0.1, 100);
      sc.background = new THREE.Color(0x112233);
      cam.position.set(0, 2, 4); cam.lookAt(0, 0, 0);
      const bed = new THREE.Mesh(new THREE.PlaneGeometry(8, 8).rotateX(-Math.PI / 2), new THREE.MeshBasicMaterial({ color: 0x112233 })); bed.position.y = -1;
      const beacon = new THREE.Mesh(new THREE.BoxGeometry(3, 3, 1), new THREE.MeshBasicMaterial({ color: 0xff2200 })); beacon.position.set(0, 1.5, -3);
      const w = new THREE.Mesh(new THREE.PlaneGeometry(8, 8).rotateX(-Math.PI / 2)); w.userData.ashfoxRole = 'water';
      const m = createAshfoxWaterMaterial(new Set([w]), undefined, { quality: 'high' }); w.material = m; sc.add(bed, beacon, w);
      const seen: [number, THREE.Texture | null, number][] = [];
      w.onBeforeRender = () => {
        if (w.material !== m) return;
        seen.push([m.uniforms.uHasExternalSsr!.value as number, m.uniforms.uSsrColorMap!.value as THREE.Texture | null, m.uniforms.uSsrWeight!.value as number]);
      };
      const pool = new ThreeWaterSnapshotPool(), graph = new AshfoxPostGraph(renderer, 'high'), ctrl = new AshfoxPostGraph(renderer, 'high');
      let ssrTex: THREE.Texture | null = null, ssrWeight = 0;
      const prod = {
        ids: ['depthSurface'], depthSurface: pool, giUniforms: {}, isDisposed: () => false, setTier() {},
        onInvalidate() { ssrTex = null; ssrWeight = 0; }, updateAtmosphere() {}, syncGi() {}, syncSun() {}, trackWaterMaterials() {},
        consumeSsrHandoff: () => ({ texture: ssrTex, weight: ssrWeight }),
        setSsrHandoff(t: THREE.Texture | null, wt = 1) { ssrTex = t; ssrWeight = t ? wt : 0; }, dispose() {},
      };
      const baseOpts = { producers: prod as never, envHorizon: new THREE.Color(1, 0, 1), envZenith: new THREE.Color(0, 1, 0) };
      const draw = (g: AshfoxPostGraph, ssr: boolean) => {
        seen.length = 0;
        g.render(sc, cam, { ...baseOpts, passes: { gtao: false, ssr, bloom: false, agx: false, taa: false } });
        const px = new Uint8Array(64 * 64 * 4); gl.readPixels(0, 0, 64, 64, gl.RGBA, gl.UNSIGNED_BYTE, px);
        eq(m.uniforms.uHasExternalSsr!.value, 0, 'unbound has'); eq(m.uniforms.uSsrColorMap!.value, null, 'unbound tex');
        eq(gl.getError(), gl.NO_ERROR, 'ssr gl');
        return { bind: seen[0]!, px };
      };
      const samePx = (a: Uint8Array, b: Uint8Array) => a.every((v, i) => v === b[i]);
      try {
        const ctrlPx = draw(ctrl, false).px;
        const f1 = draw(graph, true); eq(f1.bind[0], 1, 'cold has'); ok(f1.bind[1] !== null && f1.bind[2] === 1, 'cold tex'); ok(!samePx(f1.px, ctrlPx), 'cold differs ctrl');
        const allocs = pool.getStats().allocations, gAllocs = graph.getStats().targetAllocations;
        const f2 = draw(graph, true); eq(f2.bind[0], 1, 'on has'); ok(f2.bind[1] !== null && f2.bind[2] === 1, 'on tex'); ok(samePx(f2.px, f1.px), 'settled deterministic');
        const f3 = draw(graph, false); eq(f3.bind[0], 0, 'off has'); eq(f3.bind[1], null, 'off tex'); eq(f3.bind[2], 0, 'off weight'); ok(samePx(f3.px, ctrlPx), 'off matches ctrl');
        const f4 = draw(graph, true); eq(f4.bind[0], 1, 'rewarm has'); ok(f4.bind[1] !== null && f4.bind[2] === 1, 'rewarm tex'); ok(samePx(f4.px, f1.px), 'rewarm matches cold');
        graph.resetHistory(); eq(prod.consumeSsrHandoff().texture, null, 'reset clears producer');
        const f6 = draw(graph, true); eq(f6.bind[0], 1, 'post-reset has'); ok(f6.bind[1] !== null && f6.bind[2] === 1, 'post-reset tex'); ok(samePx(f6.px, f1.px), 'post-reset matches cold');
        eq(pool.getStats().allocations, allocs, 'ds stable allocs'); eq(graph.getStats().targetAllocations, gAllocs, 'post stable allocs');
        // Hidden ancestor with visible water child must skip depthSurface; caller RT/face/mip and UI visibility restore on success and throw.
        const hg = new THREE.Group(); hg.visible = false; sc.remove(w); hg.add(w);
        const ui = new THREE.Mesh(new THREE.PlaneGeometry(1, 1), new THREE.MeshBasicMaterial({ color: 0xffffff })); ui.userData.ashfoxUi = true;
        sc.add(hg, ui);
        const caps0 = pool.getStats().captures;
        const cRt = new THREE.WebGLCubeRenderTarget(4, { generateMipmaps: true, depthBuffer: false });
        try {
          renderer.setRenderTarget(cRt, 2, 1); renderer.toneMapping = THREE.ACESFilmicToneMapping; renderer.toneMappingExposure = 1.5;
          graph.render(sc, cam, { ...baseOpts, passes: { gtao: false, ssr: false, bloom: false, agx: false, taa: false } });
          eq(pool.getStats().captures, caps0, 'hidden ancestor skips water capture');
          eq(renderer.getRenderTarget(), cRt, 'post ok rt'); eq(renderer.getActiveCubeFace(), 2, 'post ok face'); eq(renderer.getActiveMipmapLevel(), 1, 'post ok mip');
          eq(renderer.toneMapping, THREE.ACESFilmicToneMapping, 'post ok tm'); eq(renderer.toneMappingExposure, 1.5, 'post ok exp'); ok(ui.visible, 'post ok ui');
          const origR = renderer.render.bind(renderer), err = new Error('post-boom');
          renderer.render = (s, c) => { if (s === sc) throw err; return origR(s, c); };
          let caught: unknown;
          try { graph.render(sc, cam, { ...baseOpts, passes: { gtao: false, ssr: false, bloom: false, agx: false, taa: false } }); } catch (e) { caught = e; } finally { renderer.render = origR; }
          eq(caught, err, 'post throw propagated'); eq(renderer.getRenderTarget(), cRt, 'post throw rt'); eq(renderer.getActiveCubeFace(), 2, 'post throw face'); eq(renderer.getActiveMipmapLevel(), 1, 'post throw mip');
          eq(renderer.toneMapping, THREE.ACESFilmicToneMapping, 'post throw tm'); eq(renderer.toneMappingExposure, 1.5, 'post throw exp'); ok(ui.visible, 'post throw ui');
          eq(((graph as unknown as { uiObjects: unknown[] }).uiObjects).length, 0, 'post throw uiObjects cleared');
          eq(((graph as unknown as { uiRoots: Set<unknown> }).uiRoots).size, 0, 'post throw uiRoots cleared');
        } finally {
          renderer.setRenderTarget(null); cRt.dispose(); hg.remove(w); sc.remove(hg, ui); sc.add(w); ui.geometry.dispose(); (ui.material as THREE.Material).dispose();
        }
      } finally {
        graph.dispose(); ctrl.dispose(); pool.dispose(); m.dispose(); w.geometry.dispose(); bed.geometry.dispose(); (bed.material as THREE.Material).dispose(); beacon.geometry.dispose(); (beacon.material as THREE.Material).dispose();
      }
    }

    // 6. Shared material per-mesh water and transparency classification parity in PostGbufferPass.
    {
      const sec = parseGlslSections(postGlsl);
      const fb = new THREE.DataTexture(new Uint8Array([0, 0, 0, 255]), 1, 1); fb.needsUpdate = true;
      const rt = new THREE.WebGLRenderTarget(32, 32, { count: 4, format: THREE.RGBAFormat, type: THREE.HalfFloatType, minFilter: THREE.NearestFilter, magFilter: THREE.NearestFilter, depthBuffer: true, stencilBuffer: false, generateMipmaps: false });
      rt.textures[1]!.type = THREE.UnsignedByteType;
      const cam = new THREE.PerspectiveCamera(50, 1, 0.1, 100); cam.position.set(0, 0, 5); cam.lookAt(0, 0, 0); cam.updateMatrixWorld();
      const vp = new THREE.Matrix4().multiplyMatrices(cam.projectionMatrix, cam.matrixWorldInverse);
      const frag = sec.postCore! + '\\n' + sec.gbufferFrag!;
      const gbS = new PostGbufferPass(renderer, sec.gbufferVert!, frag, fb, vp, vp);
      const gbI = new PostGbufferPass(renderer, sec.gbufferVert!, frag, fb, vp, vp);
      const mkMat = (opacity: number) => Object.assign(new THREE.MeshStandardMaterial({ roughness: 0.8, transparent: true, opacity }), { uniforms: { uWaveAmplitude: { value: 0.6 } } });
      const shared = mkMat(1), indMats = [mkMat(1), mkMat(1), mkMat(1)], geo = new THREE.PlaneGeometry(1.6, 1.6);
      const mU = new Uint8Array(4), vU = new Uint16Array(4), drawn = new Set<THREE.Material>();
      const pairS = [new THREE.Mesh(geo, shared), new THREE.Mesh(geo, shared)], singleS = [new THREE.Mesh(geo, shared)];
      const pairI = [new THREE.Mesh(geo, indMats[0]), new THREE.Mesh(geo, indMats[1])], singleI = [new THREE.Mesh(geo, indMats[2])];
      const readAt = (x: number) => {
        renderer.readRenderTargetPixels(rt, x, 16, 1, 1, mU, undefined, 1);
        renderer.readRenderTargetPixels(rt, x, 16, 1, 1, vU, undefined, 3);
        return { mat: [...mU], vel: [...vU].map((h) => THREE.DataUtils.fromHalfFloat(h)) };
      };
      const capture = (gb: PostGbufferPass, roles: readonly boolean[], opacity: number, ind: boolean, dx: number, waveT: number) => {
        const sc = new THREE.Scene(), meshes = roles.length === 1 ? (ind ? singleI : singleS) : (ind ? pairI : pairS);
        const origMats = roles.length === 1 ? [ind ? indMats[2]! : shared] : (ind ? [indMats[0]!, indMats[1]!] : [shared, shared]);
        const uniforms: number[][] = [];
        origMats.forEach((mat) => { mat.opacity = opacity; });
        roles.forEach((isW, i) => {
          const m = meshes[i]!; m.position.set(roles.length === 1 ? 0 : (i === 0 ? -1.1 : 1.1) + dx, 0, 0);
          if (isW) m.userData.ashfoxRole = 'water'; else delete m.userData.ashfoxRole;
          m.onBeforeRender = () => {
            const sm = m.material as THREE.ShaderMaterial, u = sm.uniforms;
            if (!ind) drawn.add(sm);
            uniforms[i] = [u.uIsWater!.value as number, u.uIsTransparent!.value as number, u.uRoughness!.value as number, u.uReflectMask!.value as number, u.uStaticAo!.value as number];
          };
          sc.add(m);
        });
        gb.render(rt, sc, cam, 0, 0, 0, waveT, 0, waveT - 0.5, false);
        roles.forEach((_, i) => eq(meshes[i]!.material, origMats[i], 'caller mat kept'));
        return { uniforms, px: roles.map((_, i) => readAt(roles.length === 1 ? 16 : i === 0 ? 8 : 24)) };
      };
      const rows = [
        ['pair-solid-water', [false, true], 1, 0, 1],
        ['role-removed', [false, false], 1, 0.05, 1.5],
        ['pair-water-solid', [true, false], 1, 0, 1],
        ['one-water', [true], 1, 0, 1],
        ['untagged-control', [false, false], 1, 0, 1],
        ['opacity-mid', [false, true], 0.5, 0, 1],
        ['opacity-opaque', [false, true], 1, 0, 1],
      ] as const;
      const fails: string[] = [];
      try {
        capture(gbS, [false, true], 1, false, 0, 1); capture(gbI, [false, true], 1, true, 0, 1);
        const warmProgs = renderer.info.programs?.length ?? 0, warmMats = drawn.size;
        for (const [label, roles, opacity, dx, waveT] of rows) {
          const got = capture(gbS, roles, opacity, false, dx, waveT), exp = capture(gbI, roles, opacity, true, dx, waveT);
          for (let i = 0; i < roles.length; i += 1) {
            const uOk = JSON.stringify(got.uniforms[i]) === JSON.stringify(exp.uniforms[i]);
            const mOk = got.px[i]!.mat.every((v, c) => v === exp.px[i]!.mat[c]);
            const vOk = got.px[i]!.vel.every((v, c) => Math.abs(v - exp.px[i]!.vel[c]!) < 1e-3);
            if (!uOk || !mOk || !vOk) fails.push(label + '#' + i + ' u=' + got.uniforms[i] + '/' + exp.uniforms[i] + ' mat=' + got.px[i]!.mat + '/' + exp.px[i]!.mat);
          }
          if (label === 'role-removed') ok(Math.abs(got.px[1]!.vel[0]!) > 1e-3, 'motion history kept across role removal');
        }
        eq(fails.length, 0, 'gbuffer role parity: ' + fails.join('; '));
        eq(renderer.info.programs?.length ?? 0, warmProgs, 'stable program count');
        eq(drawn.size, warmMats, 'stable proxy material count');
        ok(warmMats <= 2, 'bounded role variants');
        const sw = capture(gbS, [false, true], 1, false, 0, 1);
        ok(Math.abs(sw.px[1]!.vel[1]! - sw.px[0]!.vel[1]!) > 1e-3, 'water wave deformation velocity');
        // Eligibility: sprite, mixed box groups, and hidden-parent motion history.
        const boxGeo = new THREE.BoxGeometry(1.2, 1.2, 1.2), ctrlGeo = new THREE.BoxGeometry(1.2, 1.2, 1.2); ctrlGeo.setDrawRange(24, 6);
        const eligMat = new THREE.MeshStandardMaterial({ roughness: 0.4, emissive: 0x004422, emissiveIntensity: 1 });
        const dwOffMat = new THREE.MeshStandardMaterial({ color: 0xff0000, depthWrite: false });
        const hidMat = new THREE.MeshStandardMaterial({ visible: false });
        const sprMat = new THREE.SpriteMaterial({ color: 0xff00ff });
        const origMats = [dwOffMat, hidMat, sprMat, dwOffMat, eligMat, dwOffMat], boxMats = [...origMats];
        const origIdx = boxGeo.groups.map((g) => g.materialIndex).join();
        const spr = new THREE.Sprite(sprMat); spr.position.set(0, 0, 1);
        const mixed = new THREE.Mesh(boxGeo, boxMats); mixed.position.set(-0.9, 0, 0); mixed.rotation.set(0.2, -0.7, 0);
        const ctrlBox = new THREE.Mesh(ctrlGeo, eligMat); ctrlBox.position.copy(mixed.position); ctrlBox.rotation.copy(mixed.rotation);
        const hGrp = new THREE.Group(), hMesh = new THREE.Mesh(geo, eligMat), ctrlMove = new THREE.Mesh(geo, eligMat); hGrp.add(hMesh);
        const testSc = new THREE.Scene().add(spr, mixed, hGrp), ctrlSc = new THREE.Scene().add(ctrlBox);
        const gbE = new PostGbufferPass(renderer, sec.gbufferVert!, frag, fb, vp, vp);
        const gbC = new PostGbufferPass(renderer, sec.gbufferVert!, frag, fb, vp, vp);
        const origRender = renderer.render.bind(renderer), drawnE = new Set<THREE.Material>(), spyErrs: string[] = [];
        const readAll = () => [0, 1, 2, 3].map((a) => { const b = a === 1 ? new Uint8Array(4096) : new Uint16Array(4096); renderer.readRenderTargetPixels(rt, 0, 0, 32, 32, b, undefined, a); return b; });
        const sameAll = (a: (Uint8Array | Uint16Array)[], b: (Uint8Array | Uint16Array)[]) => a.every((ab, k) => ab.every((v, i) => (k === 1 ? v === b[k]![i] : Math.abs(THREE.DataUtils.fromHalfFloat(v) - THREE.DataUtils.fromHalfFloat(b[k]![i]!)) < 1e-3)));
        const velAt = (f: (Uint8Array | Uint16Array)[], x: number) => THREE.DataUtils.fromHalfFloat(f[3]![(16 * 32 + x) * 4]!);
        const boom = new Error('gbuf-elig-boom');
        const renderE = (fail = false) => {
          spyErrs.length = 0;
          renderer.render = (s, c) => {
            if (s === testSc) {
              if (spr.material === sprMat || spr.material.visible) spyErrs.push('spr-vis');
              if (!Array.isArray(mixed.material) || mixed.material === boxMats || mixed.material.length !== 6) spyErrs.push('box-unswapped');
              else {
                if (mixed.material[4] instanceof THREE.ShaderMaterial) drawnE.add(mixed.material[4]); else spyErrs.push('elig-raw');
                for (const i of [0, 1, 2, 3, 5]) if (mixed.material[i]?.visible) spyErrs.push('excl-' + i);
              }
              if (!hGrp.visible && hMesh.material !== eligMat) spyErrs.push('hidden-swapped');
              if (fail) throw boom;
            }
            return origRender(s, c);
          };
          try { gbE.render(rt, testSc, cam, 0, 0, 0, 0, 0, 0, false); } finally { renderer.render = origRender; }
          return readAll();
        };
        const renderC = () => (gbC.render(rt, ctrlSc, cam, 0, 0, 0, 0, 0, 0, false), readAll());
        const checkRestored = (l: string) => ok(spr.visible && spr.material === sprMat && hMesh.visible && mixed.material === boxMats && hMesh.material === eligMat && boxMats.every((m, i) => m === origMats[i]) && boxGeo.groups.map((g) => g.materialIndex).join() === origIdx, l + ' restored');
        try {
          hGrp.visible = false; hMesh.position.set(1.1, 0, 0);
          const f1 = renderE(); eq(spyErrs.length, 0, 'elig spy f1: ' + spyErrs.join(',')); ok(sameAll(f1, renderC()), 'elig 4-att f1'); checkRestored('f1');
          const warmE = drawnE.size;
          hMesh.position.set(1.35, 0, 0); renderE(); eq(spyErrs.length, 0, 'elig spy f2: ' + spyErrs.join(','));
          hGrp.visible = true; hMesh.position.set(1.55, 0, 0); ctrlMove.position.set(1.55, 0, 0); ctrlSc.add(ctrlMove);
          ok(sameAll(renderE(), renderC()), 'cold reveal zero vel');
          hMesh.position.set(1.15, 0, 0); ctrlMove.position.set(1.15, 0, 0);
          ok(sameAll(renderE(), renderC()), 'visible move parity');
          hGrp.visible = false; hMesh.position.set(1.45, 0, 0); renderE(); eq(spyErrs.length, 0, 'elig spy hid: ' + spyErrs.join(','));
          hGrp.visible = true; ctrlMove.position.set(1.45, 0, 0);
          const f6 = renderE(); ok(sameAll(f6, renderC()) && Math.abs(velAt(f6, 26)) > 1e-3, 're-reveal keeps history');
          let caught: unknown; try { renderE(true); } catch (e) { caught = e; }
          eq(caught, boom, 'elig throw'); checkRestored('throw'); ok(hGrp.visible, 'throw grp'); eq(drawnE.size, warmE, 'elig stable mats');
          // Excluded parent kinds keep passing transform/visibility to eligible children without leaking parent draws.
          const ptMat = new THREE.PointsMaterial({ color: 0xff00ff }), lnMat = new THREE.LineBasicMaterial({ color: 0xff00ff });
          const allExcl = [dwOffMat, dwOffMat, dwOffMat, dwOffMat, dwOffMat, dwOffMat], childGeo = new THREE.PlaneGeometry(0.9, 0.9);
          const ptGeo = new THREE.BufferGeometry().setFromPoints([new THREE.Vector3()]);
          const lnGeo = new THREE.BufferGeometry().setFromPoints([new THREE.Vector3(), new THREE.Vector3(0.5, 0, 0)]);
          const parents: readonly (readonly [string, THREE.Sprite | THREE.Points | THREE.Line | THREE.Mesh, THREE.Material | THREE.Material[]])[] = [
            ['sprite', new THREE.Sprite(sprMat), sprMat], ['points', new THREE.Points(ptGeo, ptMat), ptMat],
            ['line', new THREE.Line(lnGeo, lnMat), lnMat], ['dwOff', new THREE.Mesh(childGeo, dwOffMat), dwOffMat],
            ['grouped', new THREE.Mesh(boxGeo, allExcl), allExcl],
          ];
          const pChild = new THREE.Mesh(childGeo, eligMat), rChild = new THREE.Mesh(childGeo, eligMat), rGrp = new THREE.Group();
          const pSc = new THREE.Scene(), rSc = new THREE.Scene(), drawnP = new Set<THREE.Material>();
          const maxVel = (f: (Uint8Array | Uint16Array)[]) => f[3]!.reduce((mx, v, i) => (i % 4 < 2 ? Math.max(mx, Math.abs(THREE.DataUtils.fromHalfFloat(v))) : mx), 0);
          rGrp.position.set(-0.3, 0.1, 0); rGrp.rotation.set(0, 0, 0.25); rGrp.scale.set(1.1, 0.9, 1); rGrp.add(rChild); rSc.add(rGrp);
          try {
            let warmP = -1, warmProgsP = -1;
            for (const [label, par, origM] of parents) {
              let leaks = 0; const pErrs: string[] = [];
              par.position.copy(rGrp.position); par.rotation.copy(rGrp.rotation); par.scale.copy(rGrp.scale);
              par.onBeforeRender = () => { leaks += 1; }; par.add(pChild); pSc.add(par);
              const runP = (reset: boolean, fail = false) => {
                renderer.render = (s, c) => {
                  if (s === pSc) {
                    const pm = par.material, vis = Array.isArray(pm) ? pm.some((m) => m?.visible) : pm.visible;
                    if (!par.visible || pm === origM || vis) pErrs.push('par-mat');
                    if (pChild.material instanceof THREE.ShaderMaterial) drawnP.add(pChild.material); else pErrs.push('child-raw');
                    if (fail) throw boom;
                  }
                  return origRender(s, c);
                };
                try { gbE.render(rt, pSc, cam, 0, 0, 0, 0, 0, 0, reset); } finally { renderer.render = origRender; }
                return readAll();
              };
              const runR = (reset: boolean) => (gbC.render(rt, rSc, cam, 0, 0, 0, 0, 0, 0, reset), readAll());
              const chkP = (t: string) => ok(par.visible && par.material === origM && pChild.visible && pChild.material === eligMat && pChild.parent === par && par.children.length === 1 && leaks === 0 && pErrs.length === 0, label + ' ' + t + ':' + pErrs.join(','));
              try {
                pChild.position.set(0, 0, 0); rChild.position.set(0, 0, 0);
                ok(sameAll(runP(true), runR(true)), label + ' cold parity'); chkP('cold');
                pChild.position.set(0.35, 0, 0); rChild.position.set(0.35, 0, 0);
                const moved = runP(false); ok(sameAll(moved, runR(false)) && maxVel(moved) > 1e-3, label + ' move vel'); chkP('move');
                let caughtP: unknown; try { runP(false, true); } catch (e) { caughtP = e; } eq(caughtP, boom, label + ' throw'); chkP('throw');
                if (warmP < 0) { warmP = drawnP.size; warmProgsP = renderer.info.programs?.length ?? 0; }
                else { eq(drawnP.size, warmP, label + ' warm mats'); eq(renderer.info.programs?.length ?? 0, warmProgsP, label + ' warm progs'); }
              } finally { par.remove(pChild); pSc.remove(par); }
            }
            const [, hpPar] = parents[0]!; hpPar.visible = false; hpPar.add(pChild); pSc.add(hpPar);
            try {
              pChild.position.set(0.8, 0, 0); gbE.render(rt, pSc, cam, 0, 0, 0, 0, 0, 0, false);
              ok(readAll().every((a) => a.every((v) => v === 0)), 'hidden parent draws nothing');
              hpPar.visible = true; rChild.position.set(0.8, 0, 0);
              const rev = (gbE.render(rt, pSc, cam, 0, 0, 0, 0, 0, 0, false), readAll());
              ok(sameAll(rev, (gbC.render(rt, rSc, cam, 0, 0, 0, 0, 0, 0, false), readAll())) && maxVel(rev) > 1e-3, 'hidden parent skips history');
            } finally { hpPar.visible = true; hpPar.remove(pChild); pSc.remove(hpPar); }
          } finally { for (const d of [ptMat, lnMat, ptGeo, lnGeo, childGeo]) d.dispose(); }
        } finally {
          for (const d of [boxGeo, ctrlGeo, eligMat, dwOffMat, hidMat, sprMat]) d.dispose();
        }
        eq(gl.getError(), gl.NO_ERROR, 'gbuffer role gl');
      } finally {
        rt.dispose(); fb.dispose(); geo.dispose(); shared.dispose(); for (const m of indMats) m.dispose();
      }
    }
  } finally {
    renderer.dispose();
  }
}
`);
    // Horizon outer terrain: coherent unit normals, sealed border skirt, zero COLOR_0 & biome ramps.
    {
      const canyon = compileWithStdLook(
        parseWorldSource(
          `ashfox 1
world horizon_continuity_probe {
  terrain { size = 128u; chunk_size = 64u; seed = 42; edge = landlocked; hydrology { rivers = 1; lakes = true; } }
  region walls { landform = canyon; at = (0, 0); radius = 58; elevation = 30; climate = tropical; blend = 10; }
}`,
          'horizon_continuity_probe.ashfox',
        ),
      );
      const parsed = parseGlb(buildWorldHorizonGlb(canyon));
      const hPrim = parsed.doc.meshes.find((m) => m.name?.endsWith('_horizon'))!.primitives[0]!;
      assert.equal(hPrim.attributes.COLOR_0, undefined, 'horizon terrain carries no COLOR_0');
      const normals = readAccessor(parsed.doc, parsed.bin, hPrim.attributes.NORMAL!);
      const pos = readAccessor(parsed.doc, parsed.bin, hPrim.attributes.POSITION!);
      const hNode = parsed.doc.nodes.find((n) => n.mesh === 0)!;
      const sc = hNode.scale ?? [1, 1, 1];
      const tr = hNode.translation ?? [0, 0, 0];
      let [badUnit, smoothSlopes, minSkirtY] = [0, 0, Infinity];
      for (let i = 0; i < normals.length; i += 3) {
        const len = Math.hypot(normals[i]!, normals[i + 1]!, normals[i + 2]!);
        if (!Number.isFinite(len) || Math.abs(len - 1) > 0.05) badUnit += 1;
        const ny = normals[i + 1]! / (len || 1);
        if (ny > 0.1 && ny < 0.999) smoothSlopes += 1;
        const wy = pos[i + 1]! * sc[1]! + tr[1]!;
        if (wy < minSkirtY) minSkirtY = wy;
      }
      assert.equal(badUnit, 0, 'horizon normals must stay finite unit vectors');
      assert.ok(
        smoothSlopes > 0,
        'outer horizon emits smooth terrain normals instead of flat boxes',
      );
      assert.ok(
        minSkirtY <= Math.min(canyon.heightfield.heightMin, canyon.heightfield.seaLevel) - 15,
        'outer border skirt seals below playable floor with zero sky cracks',
      );
      const tex = parsed.doc.images?.[0];
      assert.ok(tex && tex.name === 'horizon_albedo', 'horizon uses biome ramp texture');
    }
    console.log('worldwaterbind tests ok');
  })(),
);
