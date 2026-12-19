import assert from 'node:assert/strict';
import * as THREE from 'three';
import { WORLD_WATER_TUNING } from '../../../../packages/library/sdk/spec/water';
import {
  DEPTH_SURFACE_CONTRACT_VERSION,
  DEPTH_SURFACE_TIERS,
  evalPomContactShadow,
  evalPomDepthOffsetM,
  evalPomExposedBevel,
  evalPomHeightGradient,
  evalPomProjectedDepth,
  evalWaterCompositeOnce,
  evalWaterRefraction,
  resolvePomEffectiveSteps,
  validateDepthSurfaceInput,
} from '../../../../packages/library/sdk/spec/depthSurface';
import {
  readWorldManifest,
  type ResolvedWater,
} from '../../../../packages/library/sdk/spec/worldManifest';
import {
  createAshfoxWaterMaterial,
  mountAshfoxWorldWater,
} from '../../../../packages/library/sdk/three/adapters/v185';
import { SettingsInputError, type AshfoxSettingsOverride } from '../../src/settings';
import { buildWorldGltfBundle } from '../../src/export/targets/gltf/world/worldGltf';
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
import { parseGlbJson, type GlbDoc } from '../support/glb';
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

// 1. Multi-body water GLB export, manifest validation, and mountAshfoxWorldWater binding.
{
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
  assert.equal(manifest.waterFlowSpeed, 0);
  const mSeaIdx = manifest.water!.findIndex((w) => w.id === 'sea');
  const mFallIdx = manifest.water!.findIndex((w) => w.id === fallBody.id);
  const horizon = waterPrimitives(
    parseGlbJson(bundle.horizonGlbBytes),
    'multibody_probe_horizon_water',
  );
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
  assert.ok(
    readGlbWaterVertices(bundle.horizonGlbBytes, '_horizon_water').some((v) => v.cascY > 0.05),
  );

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
  assert.equal((seaMesh.material as THREE.ShaderMaterial).uniforms.uFoamStyle!.value, 2);
  assert.equal((fallMesh.material as THREE.ShaderMaterial).uniforms.uFoamStyle!.value, 3);
  assert.equal((seaMesh.material as THREE.ShaderMaterial).uniforms.uFlowSpeed!.value, 0);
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
  const baseWater = compileWithStdLook(
    parseWorldSource(multiBodyWorld(), 'multibody_probe.ashfox'),
  ).water;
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
  const baseProd = compileWithStdLook(parseWorldSource(multiBodyWorld(), 'multibody_probe.ashfox'));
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
  for (const emptySettings of [undefined, {}, { water: {} }] as (
    AshfoxSettingsOverride | undefined
  )[]) {
    const again = buildWorldGltfBundle(baseProd, emptySettings);
    assert.equal(again.manifestJson, defBundle.manifestJson);
    assert.deepEqual(again.horizonGlbBytes, defBundle.horizonGlbBytes);
    assert.deepEqual(
      again.chunks.map((c) => c.glbBytes),
      defBundle.chunks.map((c) => c.glbBytes),
    );
  }
  const blocksOnly = buildWorldGltfBundle(baseProd, { blocks: { tilePx: 64 } });
  const blocksManifest = readWorldManifest(JSON.parse(blocksOnly.manifestJson));
  assert.deepEqual(blocksManifest.water, defManifest.water);
  assert.equal(blocksManifest.waterFlowSpeed, defManifest.waterFlowSpeed);
  assert.deepEqual(blocksOnly.horizonGlbBytes, defBundle.horizonGlbBytes);
  assert.deepEqual(blocksOnly.textures[0]!.bytes, defBundle.textures[0]!.bytes);
  const halfWorld = buildWorldGltfBundle(baseProd, { world: { terrainTilePx: 128 } });
  const pngDims = (bytes: Uint8Array) => {
    const v = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    return [v.getUint32(16), v.getUint32(20)] as const;
  };
  assert.deepEqual(
    pngDims(halfWorld.textures[0]!.bytes),
    pngDims(defBundle.textures[0]!.bytes).map((n) => n / 2),
  );
  const halfTerrain = parseGlbJson<{
    materials?: { extras?: { ashfoxTerrainArray?: { tilePx?: number } } }[];
  }>(halfWorld.chunks[0]!.glbBytes).materials!.find((m) => m.extras?.ashfoxTerrainArray)!;
  assert.equal(halfTerrain.extras!.ashfoxTerrainArray!.tilePx, 128);

  const isolatedCases = [
    ['clarity', 0.99, 'clarity'],
    ['waveHeight', 3, 'waveScale'],
    ['refraction', 2, 'refractionStrength'],
    ['foamStrength', 2, 'foamStrength'],
    ['causticsStrength', 2, 'causticStrength'],
    ['godRayStrength', 1.5, 'godRayStrength'],
    ['underwaterClarity', 0.2, 'underwaterClarity'],
  ] as const;
  for (const [settingKey, val, manifestKey] of isolatedCases) {
    const b = buildWorldGltfBundle(baseProd, { water: { [settingKey]: val } });
    const m = readWorldManifest(JSON.parse(b.manifestJson));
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
    if (settingKey === 'waveHeight') {
      const verts = readGlbWaterVertices(b.horizonGlbBytes, '_horizon_water');
      assert.ok(verts.some((v) => v.motion?.[0] === 3));
    }
  }

  const zeroBundle = buildWorldGltfBundle(baseProd, {
    water: {
      clarity: 0,
      waveHeight: 0,
      refraction: 0,
      foamStrength: 0,
      causticsStrength: 0,
      godRayStrength: 0,
      underwaterClarity: 0,
      flowSpeed: 0,
    },
  });
  const zeroManifest = readWorldManifest(JSON.parse(zeroBundle.manifestJson));
  assert.equal(zeroManifest.waterFlowSpeed, 0);
  for (const w of zeroManifest.water!) {
    assert.equal(w.clarity, 0);
    assert.equal(w.waveScale, 0);
    assert.equal(w.refractionStrength, 0);
    assert.equal(w.foamStrength, 0);
    assert.equal(w.causticStrength, 0);
    assert.equal(w.godRayStrength, 0);
    assert.equal(w.underwaterClarity, 0);
  }
  const zeroHorizon = waterPrimitives(
    parseGlbJson(zeroBundle.horizonGlbBytes),
    'multibody_probe_horizon_water',
  );
  for (const p of zeroHorizon) {
    assert.equal(p.material.pbrMetallicRoughness?.baseColorFactor?.[3], 0.99);
    assert.equal(p.material.extras?.ashfoxWater?.flowSpeed, 0);
  }

  const precSettings: AshfoxSettingsOverride = {
    water: {
      clarity: 0.99,
      waveHeight: 3,
      refraction: 2,
      foamStrength: 2,
      causticsStrength: 2,
      godRayStrength: 1.5,
      underwaterClarity: 0.2,
      flowSpeed: 5,
    },
  };
  const precBundle = buildWorldGltfBundle(srcProd, precSettings);
  const precManifest = readWorldManifest(JSON.parse(precBundle.manifestJson));
  assert.equal(precManifest.waterFlowSpeed, 5);
  const seaIdx = precManifest.water!.findIndex((w) => w.id === 'sea');
  const riverIdx = precManifest.water!.findIndex((w) => w.id === riverId);
  const sea = precManifest.water![seaIdx]!;
  const river = precManifest.water![riverIdx]!;
  assert.equal(sea.clarity, 0.99);
  assert.equal(sea.refractionStrength, 0.3);
  assert.equal(sea.waveScale, 3);
  assert.equal(sea.foamStrength, 2);
  assert.equal(sea.causticStrength, 2);
  assert.equal(river.clarity, 0.25);
  assert.equal(river.refractionStrength, 0.3);
  assert.equal(river.foamStrength, 0);
  assert.equal(river.waveScale, 3);
  assert.equal(river.causticStrength, 2);
  const precHorizon = waterPrimitives(
    parseGlbJson(precBundle.horizonGlbBytes),
    'multibody_probe_horizon_water',
  );
  const findMat = (idx: number) =>
    precHorizon.find((p) => p.material.extras?.ashfoxWater?.bodyIndex === idx)!.material;
  assert.equal(findMat(seaIdx).pbrMetallicRoughness?.baseColorFactor?.[3], 0.693);
  assert.equal(findMat(riverIdx).pbrMetallicRoughness?.baseColorFactor?.[3], 0.915);
  assert.equal(findMat(seaIdx).extras?.ashfoxWater?.flowSpeed, 5);

  const root = new THREE.Group();
  root.userData.worldMeta = precManifest;
  const meshes: THREE.Mesh[] = [seaIdx, riverIdx].map((idx) => {
    const mat = new THREE.MeshStandardMaterial({ name: 'world_water' });
    mat.userData.ashfoxWater = findMat(idx).extras!.ashfoxWater;
    return new THREE.Mesh(new THREE.PlaneGeometry(4, 4), mat);
  });
  root.add(...meshes);
  const mounted = mountAshfoxWorldWater(root);
  for (const [mesh, body] of [
    [meshes[0]!, sea],
    [meshes[1]!, river],
  ] as const) {
    const u = (mesh.material as THREE.ShaderMaterial).uniforms;
    assert.equal(u.uMotionSpeed!.value, 5);
    assert.equal(u.uFlowSpeed!.value, 5 * body.flowSpeedScale);
    assert.equal(u.uClarity!.value, body.clarity);
    assert.equal(u.uWaveHeight!.value, body.waveScale);
    assert.equal(u.uRefraction!.value, body.refractionStrength);
    assert.equal(u.uFoamStrength!.value, body.foamStrength);
    assert.equal(u.uCausticsStrength!.value, body.causticStrength);
    assert.equal(u.uGodRayStrength!.value, body.godRayStrength);
    assert.equal(u.uUnderwaterClarity!.value, body.underwaterClarity);
    assert.deepEqual((u.uWaterAbsorbCoeff!.value as THREE.Vector3).toArray(), [
      ...body.extinctionPerMeter,
    ]);
  }
  mounted.dispose();

  for (const [key, bad] of [
    ['clarity', 1.1],
    ['clarity', -0.1],
    ['waveHeight', 3.5],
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
    const lib = testWorldWater('extinction_probe.ashfox');
    const murky: ResolvedWater = {
      id: 'sea',
      kind: 'ocean',
      ...lib.presets.murky_pond,
      godRayStrength: WORLD_WATER_TUNING.defaultGodRayStrength,
      underwaterClarity: WORLD_WATER_TUNING.defaultUnderwaterClarity,
    };
    const mat = createAshfoxWaterMaterial(new Set(), undefined, { resolved: murky });
    assert.deepEqual((mat.uniforms.uWaterAbsorbCoeff!.value as THREE.Vector3).toArray(), [
      ...murky.extinctionPerMeter,
    ]);
    mat.dispose();

    const glsl = emitGlslCore('noise', 'waterMotion', 'waterOptics', 'waterSurface');
    const marExt = WORLD_WATER_TUNING.marineExtinctionPerMeter;
    const clearProd = compileWithStdLook(parseWorldSource(multiBodyWorld(), 'w2.ashfox'));
    const clearSea = readWorldManifest(
      JSON.parse(
        buildWorldGltfBundle(clearProd, {
          water: { clarity: 0.99, waveHeight: 3, refraction: 2, foamStrength: 2 },
        }).manifestJson,
      ),
    ).water!.find((w) => w.id === 'sea')!;
    const zeroSea = readWorldManifest(
      JSON.parse(
        buildWorldGltfBundle(clearProd, {
          water: { clarity: 0, waveHeight: 0, refraction: 0, foamStrength: 0 },
        }).manifestJson,
      ),
    ).water!.find((w) => w.id === 'sea')!;
    const probes = [
      `vec4(ashfoxBeerLambert(${gv(murky.extinctionPerMeter)}, 2.0), 1.0)`,
      `vec4(ashfoxBeerLambert(ashfoxWaterExtinction(${gv(murky.extinctionPerMeter)}, ${gv(marExt)}, 1.0, ${gf(murky.clarity)}), 2.0), 1.0)`,
      `vec4(ashfoxWaterFoam(0.03, vec2(1.2, 0.7), 0.5, 0.85, 0.0, 0.75, 0.38, 1.8), ashfoxWaterFoam(0.03, vec2(1.2, 0.7), 0.5, 0.0, 1.0, 0.75, 0.38, 1.8), ashfoxWaterFoam(5.0, vec2(1.2, 0.7), 0.5, 0.85, 3.0, 0.75, 0.38, 1.8), ashfoxWaterFoam(5.0, vec2(1.2, 0.7), 0.5, 0.0, 2.0, 0.75, 0.38, 1.8))`,
      `vec4(ashfoxBeerLambert(${gv(clearSea.extinctionPerMeter)}, 2.0), ashfoxWaterFoam(0.03, vec2(1.2, 0.7), 0.5, 0.0, 1.0, ${gf(clearSea.foamStrength)}, 0.38, 1.8))`,
      `vec4(ashfoxBeerLambert(${gv(zeroSea.extinctionPerMeter)}, 2.0), ashfoxWaterFoam(0.03, vec2(1.2, 0.7), 0.5, 0.0, 1.0, ${gf(zeroSea.foamStrength)}, 0.38, 1.8))`,
      `vec4(ashfoxWaterRefractOffset(vec3(0.5, 0.2, 0.8), 1.0, ${gf(clearSea.refractionStrength)}, 24.0), ashfoxWaterRefractOffset(vec3(0.5, 0.2, 0.8), 1.0, ${gf(zeroSea.refractionStrength)}, 24.0))`,
      `vec4(ashfoxWaterMotion(vec2(2.0, 1.0), vec2(1.0, 0.0), 128.5, vec2(0.0), vec3(${gf(clearSea.waveScale)}, 0.5, 1.0), 1.2, vec3(1.0, 0.0, 0.0)), ashfoxWaterMotion(vec2(2.0, 1.0), vec2(1.0, 0.0), 128.5, vec2(0.0), vec3(${gf(zeroSea.waveScale)}, 0.5, 1.0), 1.2, vec3(1.0, 0.0, 0.0)).y)`,
    ];
    const [rows] = await runWebgl2Probes([
      { label: 'water-bind', glsl, main: probeSwitch(probes), count: probes.length },
    ]);
    assert.ok(Math.abs(rows![0]![2] - rows![1]![2]) > 0.5);
    assert.equal(rows![2]![0], 0);
    assert.ok(rows![2]![1] > 0 && rows![2]![2] > 0);
    assert.equal(rows![2]![3], 0);
    assert.ok(rows![3]![0] > rows![4]![0], 'higher clarity transmits more light');
    assert.ok(rows![3]![3] > 0 && rows![4]![3] === 0, 'foamStrength 0 disables foam');
    assert.ok(Math.abs(rows![5]![0]) > 0 && rows![5]![2] === 0, 'refraction 0 disables offset');
    assert.ok(Math.abs(rows![6]![1]) > 0 && rows![6]![3] === 0, 'waveHeight 0 flattens wave');

    // 4. Streamed world without horizon water: unload/reload/partial/custom/dispose in real WebGL2.
    await runBrowserModule(`
import * as THREE from 'three';
import './packages/library/sdk/three/adapters/v185';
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
  } finally {
    renderer.dispose();
  }
}
`);
    console.log('worldwaterbind tests ok');
  })(),
);

// 5. Look P2-C depthSurface contract, 3-convention depth projection, water refraction & snapshot pool.
registerTest(
  (async () => {
    const baseDs = {
      version: DEPTH_SURFACE_CONTRACT_VERSION,
      tier: 'high' as const,
      width: 1920,
      height: 1080,
      nearM: 0.1,
      farM: 100,
      depthConvention: 'ndc-gl' as const,
      pomDepthM: 0.04,
    };
    assert.equal(validateDepthSurfaceInput(baseDs).ok, true);
    assert.equal(validateDepthSurfaceInput({ ...baseDs, pomDepthM: 0.08 }).ok, false);
    assert.equal(validateDepthSurfaceInput({ ...baseDs, farM: 0.05 }).ok, false);
    assert.deepEqual(
      [
        DEPTH_SURFACE_TIERS.balanced.pomSteps,
        DEPTH_SURFACE_TIERS.high.pomSteps,
        DEPTH_SURFACE_TIERS.ultra.pomSteps,
      ],
      [12, 20, 32],
    );
    assert.deepEqual([0, 6, 8, 16].map(resolvePomEffectiveSteps), [0, 12, 20, 32]);
    const refPGl = [-1.002002, -0.2002002] as const;
    const refPRev = [0.001001, 0.1001001] as const;
    const dsGlsl = emitGlslCore('noise', 'surface', 'terrainPom');
    const dsProbes = [
      `vec4(ashfoxPomEffectiveSteps(0.0), ashfoxPomEffectiveSteps(6.0), ashfoxPomEffectiveSteps(8.0), ashfoxPomEffectiveSteps(16.0))`,
      `vec4(ashfoxPomDepthOffsetM(0.5, 0.04, 0.5), ashfoxPomDepthOffsetM(0.5, 0.04, 0.05), ashfoxPomProjectedDepth(4.0, 0.04, ${gf(refPGl[0])}, ${gf(refPGl[1])}, 0, 0), ashfoxPomProjectedDepth(4.0, 0.04, ${gf(refPRev[0])}, ${gf(refPRev[1])}, 1, 0))`,
      `vec4(ashfoxPomHeightGradient(0.8, 0.2, 0.6, 0.4, 0.004, 0.04, 1.0), ashfoxPomExposedBevel(vec4(0.0, 0.5, 0.5, 0.5), uvec4(1u, 0u, 2u, 3u), 1u, 0.035, 0.65))`,
      `vec4(ashfoxPomExposedBevel(vec4(0.0, 0.0, 0.0, 0.0), uvec4(0u, 2u, 3u, 4u), 1u, 0.035, 0.65), ashfoxPomContactShadow(0.9, 0.5, 0.4, 0.02, 1.0), ashfoxPomContactShadow(0.9, 0.5, -0.1, 0.02, 1.0))`,
    ];
    const [dsRows] = await runWebgl2Probes([
      { label: 'depth-surface', glsl: dsGlsl, main: probeSwitch(dsProbes), count: dsProbes.length },
    ]);
    assert.deepEqual(dsRows![0], [0, 12, 20, 32]);
    assert.ok(Math.abs(dsRows![1]![0]! - evalPomDepthOffsetM(0.5, 0.04, 0.5)) < 1e-5);
    assert.ok(Math.abs(dsRows![1]![1]! - evalPomDepthOffsetM(0.5, 0.04, 0.05)) < 1e-5);
    assert.ok(
      Math.abs(dsRows![1]![2]! - evalPomProjectedDepth(4, 0.04, refPGl[0], refPGl[1], 0, false)) <
        1e-5,
    );
    assert.ok(
      Math.abs(dsRows![1]![3]! - evalPomProjectedDepth(4, 0.04, refPRev[0], refPRev[1], 1, false)) <
        1e-5,
    );
    assert.ok(
      Math.abs(dsRows![2]![0]! - evalPomHeightGradient(0.8, 0.2, 0.6, 0.4, 0.004, 0.04, 1)[0]) <
        1e-4,
    );
    assert.ok(
      Math.abs(dsRows![2]![2]! - evalPomExposedBevel([0, 0.5, 0.5, 0.5], [1, 0, 2, 3], 1)[0]) <
        1e-5,
    );
    assert.deepEqual([dsRows![3]![0], dsRows![3]![1]], [0, 0]);
    assert.ok(Math.abs(dsRows![3]![2]! - evalPomContactShadow(0.9, 0.5, 0.4, 0.02, 1)) < 1e-5);
    assert.equal(dsRows![3]![3], 1);

    const wBase = {
      screenUv: [0.5, 0.5] as const,
      refractOffsetUv: [0.02, 0.0] as const,
      waterViewZ: 5,
      centerSceneDepthM: 6,
      refrSceneDepthM: 6.5,
      extinctionRgb: [0.45, 0.12, 0.045] as const,
      waterWorldY: 0,
      centerBedWorldY: -0.35,
      refrBedWorldY: -0.35,
      viewPathCenterM: 0.35,
      viewPathRefrM: 0.35,
      sunDirY: 0.8,
      isValidRefrSample: true,
    };
    const shallow = evalWaterRefraction(wBase);
    const deep = evalWaterRefraction({
      ...wBase,
      centerBedWorldY: -2.5,
      refrBedWorldY: -2.5,
      viewPathCenterM: 2.5,
      viewPathRefrM: 2.5,
    });
    const fgCross = evalWaterRefraction({ ...wBase, refrSceneDepthM: 4.2 });
    const offScr = evalWaterRefraction({
      ...wBase,
      screenUv: [0.99, 0.5],
      refractOffsetUv: [0.02, 0],
    });
    assert.equal(shallow.usedRefractedUv, true);
    assert.ok(
      deep.transmittanceRgb[0] < shallow.transmittanceRgb[0] &&
        deep.transmittanceRgb[2] > deep.transmittanceRgb[0],
    );
    assert.equal(fgCross.rejectReason, 'foreground-crossing');
    assert.equal(offScr.rejectReason, 'offscreen');
    const comp = evalWaterCompositeOnce(
      [0.2, 0.4, 0.6],
      [1, 1, 1],
      [0.5, 0.5, 0.5],
      1,
      0.5,
      [0.1, 0.1, 0.1],
    );
    [0.45, 0.55, 0.65].forEach((exp, i) => assert.ok(Math.abs(comp[i]! - exp) < 1e-6));

    await runBrowserModule(`
import * as THREE from 'three';
import { ThreeWaterSnapshotPool } from './packages/library/sdk/three/core/depthSurface';
import { applyWaterSsrHandoff, createAshfoxWaterMaterial } from './packages/library/sdk/three/adapters/v185';
${THREE_TEST_PRELUDE}
export async function run() {
  const renderer = new THREE.WebGLRenderer({ antialias: false });
  renderer.setSize(64, 64);
  failOnShaderError(renderer);
  const scene = new THREE.Scene(), cam = new THREE.PerspectiveCamera(50, 1, 0.1, 100);
  cam.position.set(0, 2, 4); cam.lookAt(0, 0, 0);
  const bed = new THREE.Mesh(new THREE.PlaneGeometry(8, 8).rotateX(-Math.PI / 2), new THREE.MeshBasicMaterial({ color: 0xaa8844 }));
  bed.position.y = -1;
  const wGeo = new THREE.PlaneGeometry(8, 8).rotateX(-Math.PI / 2);
  const water = new THREE.Mesh(wGeo);
  const wMat = createAshfoxWaterMaterial(new Set([water]), undefined, { quality: 'high' });
  water.material = wMat; scene.add(bed, water);
  const pool = new ThreeWaterSnapshotPool();
  pool.capture(renderer, scene, cam, [water]);
  eq(water.visible, true, 'snapshot restores water visibility');
  const alloc1 = pool.getStats().allocations;
  pool.capture(renderer, scene, cam, [water]);
  eq(pool.getStats().allocations, alloc1, 'steady-state capture does not reallocate');
  pool.bindMaterials([wMat], cam, { texture: null, weight: 1 });
  eq(wMat.uniforms.uHasSceneDepth!.value, 1, 'binds scene depth');
  applyWaterSsrHandoff(wMat.uniforms, pool.getTexture(), 0.75);
  eq(wMat.uniforms.uHasExternalSsr!.value, 1, 'binds SSR handoff');
  applyWaterSsrHandoff(wMat.uniforms, null);
  eq(wMat.uniforms.uHasExternalSsr!.value, 0, 'clears SSR handoff');
  renderer.render(scene, cam);
  eq(renderer.getContext().getError(), renderer.getContext().NO_ERROR, 'GL ok after snapshot+water');
  pool.unbindMaterials([wMat]);
  pool.dispose();
  wMat.dispose(); wGeo.dispose(); bed.geometry.dispose(); (bed.material as THREE.Material).dispose(); renderer.dispose();
}
`);
  })(),
);
