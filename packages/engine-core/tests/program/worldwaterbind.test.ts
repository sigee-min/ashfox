import assert from 'node:assert/strict';
import * as THREE from 'three';
import { WORLD_WATER_TUNING } from '../../../../packages/library/sdk/spec/water';
import {
  readWorldManifest,
  type ResolvedWater,
} from '../../../../packages/library/sdk/spec/worldManifest';
import {
  createAshfoxWaterMaterial,
  mountAshfoxWorldWater,
} from '../../../../packages/library/sdk/three/adapters/v185';
import { buildWorldGltfBundle } from '../../src/export/targets/gltf/world/worldGltf';
import { parseWorldSource, WorldInputError } from '../../src/project/world';
import { emitGlslCore, gf, gv, probeSwitch, runWebgl2Probes } from '../support/chromeHarness';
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
  mounted.dispose();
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

    const glsl = emitGlslCore('noise', 'waterOptics', 'waterSurface');
    const marExt = WORLD_WATER_TUNING.marineExtinctionPerMeter;
    const probes = [
      `vec4(ashfoxBeerLambert(${gv(murky.extinctionPerMeter)}, 2.0), 1.0)`,
      `vec4(ashfoxBeerLambert(ashfoxWaterExtinction(${gv(murky.extinctionPerMeter)}, ${gv(marExt)}, 1.0, ${gf(murky.clarity)}), 2.0), 1.0)`,
      `vec4(ashfoxWaterFoam(0.03, vec2(1.2, 0.7), 0.5, 0.85, 0.0, 0.75, 0.38, 1.8), ashfoxWaterFoam(0.03, vec2(1.2, 0.7), 0.5, 0.0, 1.0, 0.75, 0.38, 1.8), ashfoxWaterFoam(5.0, vec2(1.2, 0.7), 0.5, 0.85, 3.0, 0.75, 0.38, 1.8), ashfoxWaterFoam(5.0, vec2(1.2, 0.7), 0.5, 0.0, 2.0, 0.75, 0.38, 1.8))`,
    ];
    const [rows] = await runWebgl2Probes([
      { label: 'water-bind', glsl, main: probeSwitch(probes), count: probes.length },
    ]);
    assert.ok(Math.abs(rows![0]![2] - rows![1]![2]) > 0.5);
    assert.equal(rows![2]![0], 0);
    assert.ok(rows![2]![1] > 0 && rows![2]![2] > 0);
    assert.equal(rows![2]![3], 0);
    console.log('worldwaterbind tests ok');
  })(),
);
