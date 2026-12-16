import { lookPresets } from '../support/defaults';
import { lookSpec, STD_INDEX } from '../support/defaults';
import { propSource } from '../support/propmodel';
import { treeSource } from '../support/stamps';
import { mock } from 'node:test';
const sourceLexer: typeof import('../../src/project/source/lexer') = require('../../src/project/source/lexer');
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import * as THREE from 'three';
import { createAshfoxWorldAtmosphere as createAtmo } from '../../../../packages/library/sdk/three/adapters/v185';
import { LOOK_QUALITY_TIERS } from '../../../../packages/library/sdk/spec/look';
import { WORLD_TIME_STAGES } from '../../../../packages/library/sdk/spec/worldManifest';
import { prepareDirectoryWorld } from '../support/directoryworld';
import type { WorldProduct } from '../../src/compiler/world';
import { deriveTimeStages } from '../../src/compiler/world/atmoLook';
import { buildWorldManifestJson } from '../../src/export/targets/gltf/world/worldChunk';
import { readWorldManifest } from '../../src/export/targets/gltf/world/worldManifest';
import { moduleOnlyViolation } from '../../src/project/directory/canonicalLayout';
import { inspectNativeSource } from '../../src/project/directory/source';
import { extractSourceImports, virtualLibraryLogicalPath } from '../../src/project/stdlib/resolve';
import { WorldInputError, parseWorldSource, worldSourceImports } from '../../src/project/world';
import { WORLD_ATMO_TUNING } from '../../src/settings';
import {
  expressionFields,
  STD_LOOK_LIBRARY,
  compileWithStdLook,
  testWorldLook,
} from '../support/look';

// #687: std look presets are the single world lighting authority; LOOK_QUALITY_TIERS the tier one.

const REPO_ROOT = path.resolve(__dirname, '../../../..');
const STD_LOOK_PATH = virtualLibraryLogicalPath(lookSpec);
const STD_LOOK_SOURCE = fs.readFileSync(path.join(REPO_ROOT, 'packages', STD_LOOK_PATH), 'utf8');

const world = (body: string, id = 'look_probe'): string => `ashfox 1
world ${id} {
${body}
  terrain { size = 64u; chunk_size = 64u; seed = 5; hydrology { rivers = 0; lakes = false; } }
  region core { landform = continent; at = (0, 0); radius = 24; elevation = 12; climate = temperate; }
}`;

const expectWorldError = (
  run: () => unknown,
  line: number,
  expected: RegExp,
  file?: string,
): void => {
  assert.throws(run, (error: unknown) => {
    assert.ok(error instanceof WorldInputError, String(error));
    assert.match(error.detail.expected, expected);
    if (file !== undefined) assert.equal(error.detail.file, file);
    assert.equal(error.detail.span?.start.line, line, error.message);
    return true;
  });
};

const verifyFogBinding = (
  product: WorldProduct,
  manifest: ReturnType<typeof readWorldManifest>,
) => {
  assert.equal(manifest.atmosphere?.fogHeightFalloff, product.look.fog.heightFalloff);
  const scene = new THREE.Scene();
  const root = new THREE.Group();
  root.userData.worldMeta = { ...manifest, worldState: product.worldState };
  const mesh = new THREE.Mesh(new THREE.BoxGeometry(), new THREE.MeshStandardMaterial());
  root.add(mesh);
  const atmo = createAtmo(scene);
  atmo.attach(root);
  const shader = {
    ...THREE.ShaderLib.standard,
    uniforms: {} as Record<string, THREE.IUniform>,
  };
  mesh.material.onBeforeCompile(
    shader as THREE.WebGLProgramParametersWithUniforms,
    {} as THREE.WebGLRenderer,
  );
  assert.equal(shader.uniforms.uAerialHeightFalloff?.value, product.look.fog.heightFalloff);
  const fogIndex = shader.fragmentShader.indexOf('mix(gl_FragColor.rgb, fog.rgb');
  assert.ok(
    fogIndex >= 0 && fogIndex < shader.fragmentShader.indexOf('#include <tonemapping_fragment>'),
    'linear aerial radiance composites before tonemapping',
  );
  const sky = scene.getObjectByName('ashfoxWorldSky') as THREE.Mesh<
    THREE.BufferGeometry,
    THREE.ShaderMaterial
  >;
  assert.equal(shader.uniforms.uAerialAlpenglow?.value, sky.material.uniforms.uAlpenglow?.value);
  assert.equal(shader.uniforms.uAerialMieHalo?.value, sky.material.uniforms.uMieHalo?.value);
  assert.deepEqual(shader.uniforms.uAerialZenith?.value, sky.material.uniforms.uZenith?.value);
  assert.deepEqual(shader.uniforms.uAerialHorizon?.value, sky.material.uniforms.uHorizon?.value);
  assert.deepEqual(shader.uniforms.uAerialSunDir?.value, sky.material.uniforms.uSunDir?.value);
  assert.deepEqual(shader.uniforms.uAerialSunColor?.value, sky.material.uniforms.uSunColor?.value);
  atmo.dispose();
  mesh.geometry.dispose();
  mesh.material.dispose();
};

// AC 3: every std preset compiles a minimal world whose manifest `atmosphere` record validates
// against the closed schema, and whose time stages cover all 4 canonical stages.
const falloffs = new Set<number>();
for (const id of lookPresets) {
  const unit = parseWorldSource(world(`  look { preset = ${id}; }`, `look_${id}`), `${id}.ashfox`);
  const product = compileWithStdLook(unit);
  assert.equal(product.look.preset, id);
  falloffs.add(product.look.fog.heightFalloff);
  const manifest = readWorldManifest(
    JSON.parse(buildWorldManifestJson(product, [], false, [])) as unknown,
  );
  assert.equal(manifest.atmosphere?.preset, id);
  assert.equal(manifest.atmosphere?.mieHalo, product.look.sky.mieHalo);
  assert.deepEqual(manifest.atmosphere?.grade, product.look.grade);
  assert.deepEqual(manifest.atmosphere?.bloom, product.look.bloom);
  verifyFogBinding(product, manifest);
  assert.deepEqual(
    deriveTimeStages(product.look).map((s) => s.stage),
    [...WORLD_TIME_STAGES],
  );
  assert.equal(product.worldState.defaultStage, product.look.anchorStage);
}

assert.equal(falloffs.size, lookPresets.length, 'each authored std falloff is distinct');

// The `atmosphere` record is closed: an unknown or missing field fails the manifest read.
{
  const unit = parseWorldSource(world('  look { preset = golden_hour; }'), 'closed.ashfox');
  const doc = JSON.parse(buildWorldManifestJson(compileWithStdLook(unit), [], false, [])) as {
    atmosphere: Record<string, unknown> & { clouds: Record<string, unknown> };
  };
  const reject = (atmosphere: unknown, pattern: RegExp) =>
    assert.throws(() => readWorldManifest({ ...doc, atmosphere }), pattern);
  reject({ ...doc.atmosphere, unknownField: 0 }, /atmosphere/);
  reject({ ...doc.atmosphere, grade: { warmRgb: [0, 0, 0] } }, /atmosphere.grade/);
  const grade = doc.atmosphere.grade as Record<string, unknown>;
  reject(
    { ...doc.atmosphere, grade: { ...grade, coolRgb: [0, 256, 1] } },
    /atmosphere.grade.coolRgb/,
  );
  reject({ ...doc.atmosphere, bloom: { threshold: 1, intensity: Infinity } }, /atmosphere.bloom/);
  reject({ ...doc.atmosphere, clouds: { ...doc.atmosphere.clouds, layers: 2 } }, /clouds/);
  for (const key of ['alpenglow', 'fogHeightFalloff', 'sunKeyRgb', 'exposureEv']) {
    const { [key]: omitted, ...rest } = doc.atmosphere;
    reject(rest, new RegExp(key));
  }
  reject({ ...doc.atmosphere, fogHeightFalloff: -1 }, /fogHeightFalloff/);
  reject({ ...doc.atmosphere, nightEmissiveGain: -0.5 }, /nightEmissiveGain/);
}

// golden_hour carries the retired golden-hour light table exactly (byte-identical outputs).
{
  const golden = testWorldLook(
    parseWorldSource(world('  look { preset = golden_hour; }'), 'g.ashfox'),
  );
  assert.deepEqual(golden.sky.zenithRgb, [72, 92, 140]);
  assert.deepEqual(golden.sky.horizonRgb, [255, 194, 128]);
  assert.deepEqual(golden.sky.haloRgb, [255, 214, 148]);
  assert.deepEqual(golden.sun.keyRgb, [1.0 * 1.08, (184 / 255) * 1.16, (108 / 255) * 1.06]);
  assert.deepEqual(golden.bounce.skyRgb, [0.26, 0.35, 0.56]);
  assert.deepEqual(golden.bounce.ambientRgb, [0.82, 0.72, 0.62]);
  assert.deepEqual(
    [golden.sky.horizonGlow, golden.fog.warmMix, golden.sky.alpenglow, golden.sky.mieHalo],
    [0.5, 0.16, 0.85, 0.72],
  );
  assert.deepEqual(
    [golden.sun.elevationDeg, golden.sun.azimuthDeg, golden.fog.color, golden.fog.density],
    [22, 235, '#e8c49e', 0.0022],
  );
  assert.equal(golden.anchorStage, 'golden_hour');
  // The non-anchor urban day/night stages of a golden-hour world retain the shipped defaults.
  const urban = deriveTimeStages(golden, true);
  assert.deepEqual(
    urban.find((s) => s.stage === 'noon'),
    {
      stage: 'noon',
      sunElevationDeg: 52,
      sunAzimuthDeg: 210,
      skyColor: '#4c84cc',
      horizonColor: '#c4daf0',
      fogColor: '#bed3e8',
      fogDensity: 0.0022,
      ambientRgb: [0.88, 0.91, 0.96],
    },
  );
  assert.deepEqual(
    urban.find((s) => s.stage === 'night'),
    {
      stage: 'night',
      sunElevationDeg: -14,
      sunAzimuthDeg: 315,
      skyColor: '#0e1428',
      horizonColor: '#262f59',
      fogColor: '#1d2547',
      fogDensity: 0.0034,
      ambientRgb: [0.26, 0.31, 0.5],
    },
  );
}

// AC 4: an omitted `look` block resolves to sunlit_voxel; overrides keep atmosphere semantics.
{
  const implicit = parseWorldSource(world(''), 'implicit.ashfox');
  assert.deepEqual(implicit.look.preset, { kind: 'std' });
  const renamed = STD_LOOK_SOURCE.replace('SunlitVoxel', 'CustomDefault');
  assert.equal(
    testWorldLook(implicit, 'implicit.ashfox', new Map([[STD_LOOK_PATH, renamed]])).preset,
    'custom_default',
  );
  const look = testWorldLook(implicit);
  const source = STD_LOOK_SOURCE;
  const reject = (input: string, message: string, start: number, end: number) => {
    assert.throws(
      () => testWorldLook(implicit, 'implicit.ashfox', new Map([[STD_LOOK_PATH, input]])),
      (error: unknown) => {
        assert.ok(error instanceof WorldInputError);
        const diagnostic = error.detail;
        assert.equal(diagnostic.file, STD_LOOK_PATH);
        assert.equal(diagnostic.actual, message);
        const span = diagnostic.span;
        assert.equal(span?.start.offset, start);
        assert.equal(span?.end.offset, end);
        return true;
      },
    );
  };

  const offset = source.length;
  reject(source + '\u0001\u0002', 'Unexpected character "\u0001".', offset, offset + 1);
  // The 20,000-code-unit guard normally fires before the parser can see 32,001 tokens.
  const lengthGuard = mock.getter(sourceLexer, 'sourceLengthDiagnostic', () => () => null);
  try {
    const input = ';'.repeat(32_000); // Plus EOF.
    reject(input, 'Source contains too many tokens.', 0, input.length);
  } finally {
    lengthGuard.mock.restore();
  }
  assert.equal(look.preset, 'sunlit_voxel');
  assert.equal(look.anchorStage, 'noon');
  assert.equal(look.valleyMist, undefined);
  const tuned = testWorldLook(
    parseWorldSource(
      world(
        '  look { preset = sunlit_voxel; sun_azimuth = 190deg; fog_color = #112233; fog_density = 0.004; valley_mist { altitude = 9; density = 0.2; } }',
      ),
      'tuned.ashfox',
    ),
  );
  assert.deepEqual(
    [tuned.sun.elevationDeg, tuned.sun.azimuthDeg, tuned.fog.color, tuned.fog.density],
    [look.sun.elevationDeg, 190, '#112233', 0.004],
  );
  assert.deepEqual(tuned.valleyMist, { altitude: 9, density: 0.2 });
  assert.deepEqual(tuned.clouds, look.clouds);
}

// AC 4: an imported user design overrides the preset, end to end through the directory compile.
{
  const dusk = expressionFields(
    STD_LOOK_SOURCE.slice(STD_LOOK_SOURCE.indexOf('  export design GoldenHour'))
      .split('\n  }\n')[0]!
      .replace('GoldenHour : look_preset', 'Dusk'),
  )
    .replace('zenith: color = #485c8c;', 'zenith: color = #20304a;')
    .replace('cloud_coverage: ratio = 0.4;', 'cloud_coverage: ratio = 40%;')
    .replace('fog_height_falloff: ratio = 0.012;', 'fog_height_falloff: ratio = 0.023;')
    .replace('exposure_ev: ratio = 0;', 'exposure_ev: ratio = 1.5;');
  const modulePath = 'assets/module/mylook.ashfox';
  const worldPath = 'assets/worlds/dusk_vale.ashfox';
  const moduleSource = `ashfox 1\nmodule mylook {\n${dusk}\n  }\n}\n`;
  const files = new Map([[modulePath, { path: modulePath, source: moduleSource }]]);
  const preset = '  look { preset = mylook.Dusk; fog_density = 0.003; }';
  files.set(worldPath, {
    path: worldPath,
    source: world('  import "../module/mylook.ashfox" as mylook;\n' + preset, 'dusk_vale'),
  });
  for (const [spec, source] of STD_LOOK_LIBRARY) {
    const path = virtualLibraryLogicalPath(spec);
    files.set(path, { path, source });
  }
  const prepared = prepareDirectoryWorld(files, worldPath, []);
  assert.equal(prepared.world.look.preset, 'mylook.Dusk');
  assert.equal(prepared.world.cameraViews.camera.exposure.exposureEv, 1.5);
  assert.deepEqual(prepared.world.look.sky.zenithRgb, [0x20, 0x30, 0x4a]);
  assert.equal(prepared.world.look.fog.density, 0.003);
  assert.equal(prepared.world.look.fog.heightFalloff, 0.023);
  verifyFogBinding(
    prepared.world,
    readWorldManifest(JSON.parse(buildWorldManifestJson(prepared.world, [], false, []))),
  );
  assert.equal(prepared.world.look.clouds.coverage, 0.4);
  assert.equal(prepared.world.look.anchorStage, 'golden_hour');
  assert.equal(prepared.unit.entryImports.length, 0, 'the look import is not a structure');
  assert.ok(prepared.paths.has('assets/module/mylook.ashfox'));
  assert.deepEqual(
    worldSourceImports(prepared.unit).map((i) => i.path),
    ['../module/mylook.ashfox', STD_INDEX],
  );
  const prepareLook = (source: string) => {
    const inputs = new Map(files);
    inputs.set(modulePath, { path: modulePath, source });
    return prepareDirectoryWorld(inputs, worldPath, []).world.look;
  };
  const partial = 'ashfox 1\nmodule mylook { export design Dusk { zenith: color = #20304a; } }';
  expectWorldError(() => prepareLook(partial), 4, /^Dusk\.horizon$/);
  const field = 'cloud_coverage: ratio = 40%;';
  const simple = 'cloud_coverage = 0.4;';
  const checked = moduleSource.replace(field, simple + ' check valid = Dusk.cloud_coverage > 0;');
  assert.equal(prepareLook(checked).clouds.coverage, 0.4);
  for (const [before, after, expected] of [
    ['cloud_coverage: ratio = 2;', field, /unique.*cloud_coverage/],
    [field, simple, /unique.*cloud_coverage/],
    [simple, field, /unique.*cloud_coverage/],
    [field, field, /unique.*cloud_coverage/],
    [field, 'bogus: ratio = 1 extra;', /field or named check/],
    [field, 'bogus;', /field or named check/],
    [field, 'check bogus;', /^named design check$/],
    ['export design Dusk {}', 'export design Dusk', /unique.*Dusk/],
  ] as const) {
    const source = moduleSource.replace(
      after.startsWith('export') ? after : field,
      before + '\n' + after,
    );
    const line = source.slice(0, source.lastIndexOf(after)).split('\n').length;
    expectWorldError(() => prepareLook(source), line, expected, modulePath);
  }
  for (const stage of WORLD_TIME_STAGES) {
    const source = moduleSource
      .replace('fog_height_falloff: ratio = 0.023;', 'fog_height_falloff: ratio = 0;')
      .replace('night_emissive_gain: ratio = 1;', 'night_emissive_gain: ratio = 0;')
      .replace('"golden_hour"', JSON.stringify(stage));
    const look = prepareLook(source);
    assert.equal(look.anchorStage, stage);
    assert.equal(look.fog.heightFalloff, 0);
    assert.equal(look.nightEmissiveGain, 0);
  }

  // Validate the entire imported design, even when a world override replaces the bad value.
  for (const [field, value, expected] of [
    ['fog_height_falloff', '-1', /Dusk\.fog_height_falloff >= 0/],
    ['night_emissive_gain', '-1', /Dusk\.night_emissive_gain >= 0/],
    ['anchor_stage', '"bogus"', /Dusk\.anchor_stage/],
    ['fog_density', '-0.001', /Dusk\.fog_density >= 0/],
    ['cloud_coverage', '1.01', /Dusk\.cloud_coverage in \[0, 1\]/],
    ['cloud_coverage', '-0.01', /Dusk\.cloud_coverage in \[0, 1\]/],
    ['sun_elevation', '22s', /Dusk\.sun_elevation unit/],
    ['sun_elevation', '22kg', /valid look module source/],
    ['fog_density', '2u', /Dusk\.fog_density unit/],
    ['cloud_altitude', '220deg', /Dusk\.cloud_altitude unit/],
    ['exposure_ev', '9'.repeat(310), /Dusk\.exposure_ev finite number/],
  ] as const) {
    const line = moduleSource.split('\n').findIndex((row) => row.includes(`${field}:`)) + 1;
    const source = moduleSource.replace(new RegExp(`(${field}: [^=]+ = )[^;]+;`), `$1${value};`);
    expectWorldError(() => prepareLook(source), line, expected, modulePath);
  }

  // Imported anchor stage values stay authoritative in modern urban worlds, including a fog
  // override below the urban non-anchor density floor. Test the product and its runtime manifest.
  const urban = new Map(files);
  const structurePath = 'assets/structures/hall.ashfox';
  urban.set(structurePath, {
    path: structurePath,
    source: `ashfox 1
structure hall {
  size = (8b, 6b, 4b);
  palette { stone = stone_bricks; }
  box { from = (0b, 0b, 0b); to = (7b, 0b, 3b); block = stone; }
}`,
  });
  const tree = 'assets/structures/trees/urban_street_tree.ashfox';
  urban.set(tree, { path: tree, source: treeSource('urban_street_tree') });
  for (const id of ['flock_bird', 'parked_sedan', 'parked_van', 'urban_taxi']) {
    const folder = id === 'flock_bird' ? 'livestock' : 'props';
    const assetPath = `assets/models/${folder}/${id}.ashfox`;
    urban.set(assetPath, { path: assetPath, source: propSource(id) });
  }
  urban.set(worldPath, {
    path: worldPath,
    source: world(
      `  import "../module/mylook.ashfox" as mylook;
  import "../structures/hall.ashfox" as hall;
  import "../structures/trees/urban_street_tree.ashfox" as urban_street_tree;
  import "../models/livestock/flock_bird.ashfox" as flock_bird;
  import "../models/props/parked_sedan.ashfox" as parked_sedan;
  import "../models/props/parked_van.ashfox" as parked_van;
  import "../models/props/urban_taxi.ashfox" as urban_taxi;
  look { preset = mylook.Dusk; fog_color = #123456; fog_density = 0.0007; }
  settlement metro {
    at = (0, 0); radius = 14; theme = CityTheme; palette = concrete_glass; dressing = low;
    buildings { use a : hall { offset = (0, 0, 0); } }
  }`,
      'dusk_vale',
    ),
  });
  for (const stage of ['noon', 'night'] as const) {
    urban.set(modulePath, {
      path: modulePath,
      source: moduleSource.replace('"golden_hour"', `"${stage}"`),
    });
    const { world: product } = prepareDirectoryWorld(urban, worldPath, []);
    const expected = {
      stage,
      sunElevationDeg: 22,
      sunAzimuthDeg: 235,
      skyColor: '#20304a',
      horizonColor: '#ffc280',
      fogColor: '#123456',
      fogDensity: 0.0007,
      ambientRgb: [0.82, 0.72, 0.62],
    };
    assert.equal(product.worldState.urbanStageLighting, true);
    assert.equal(product.worldState.defaultStage, stage);
    assert.deepEqual(
      product.worldState.timeStages.find((s) => s.stage === stage),
      expected,
    );
    assert.deepEqual(
      deriveTimeStages(product.look, true).find((s) => s.stage === stage),
      expected,
    );
    const doc = JSON.parse(buildWorldManifestJson(product, [], false, [])) as {
      worldState: typeof product.worldState;
    };
    const manifest = readWorldManifest(doc);
    assert.equal(manifest.atmosphere?.fogColor, expected.fogColor);
    assert.equal(manifest.atmosphere?.fogDensity, expected.fogDensity);
    assert.equal(doc.worldState.defaultStage, stage);
    const flock = doc.worldState.life!.flocks[0]!;
    assert.equal(flock.model, 'flock_bird');
    assert.throws(
      () =>
        readWorldManifest({
          ...doc,
          worldState: {
            ...doc.worldState,
            life: {
              ...doc.worldState.life,
              flocks: [{ ...flock, model: '../invalid' }],
            },
          },
        }),
      /Invalid flock model/,
    );
    assert.deepEqual(
      doc.worldState.timeStages.find((s) => s.stage === stage),
      expected,
    );
  }
}

assert.throws(
  () => compileWithStdLook(parseWorldSource(world('  look { preset = clear_noon; }'), 'p.ashfox')),
  /look preset/,
);
// AC 4: an unknown preset, an unknown field, a removed `atmosphere` block, or an unknown design
// alias fails closed with a diagnostic on the right line.
for (const [body, file, line, expected] of [
  [
    '  look {\n    preset = golden_hour;\n    exposure = 2;\n  }',
    'f.ashfox',
    5,
    /allowed attribute/,
  ],
  ['  atmosphere{ preset = golden_hour; }', 'a.ashfox', 3, /./],
  ['  look { preset = nolook.Dusk; }', 'u.ashfox', 3, /imported look module alias/],
] as const) {
  expectWorldError(() => parseWorldSource(world(body), file), line, expected);
}

// A selected look import and a consumed structure import cannot share an alias.
expectWorldError(
  () =>
    parseWorldSource(
      world(`  import "../module/mylook.ashfox" as both;
  import "../structures/hall.ashfox" as both;
  look { preset = both.Dusk; }
  settlement metro { at = (0, 0); radius = 14; buildings { both as hall; } }`),
    ),
  4,
  /unique import alias/,
);

// AC 4: the std look module stays module-only, and every world depends on it implicitly.
{
  const meta = inspectNativeSource(STD_LOOK_SOURCE, STD_LOOK_PATH);
  assert.equal(meta.kind, 'module');
  assert.equal(moduleOnlyViolation(STD_LOOK_PATH, meta.kind), null);
  assert.ok(extractSourceImports(world('')).includes(STD_INDEX));
  assert.ok(inspectNativeSource(world(''), 'w.ashfox').imports.includes(STD_INDEX));
  assert.equal(extractSourceImports(STD_LOOK_SOURCE).length, 0);
}

// AC 5: LOOK_QUALITY_TIERS owns CSM tier budgets; WORLD_ATMO_TUNING purged legacy csm*/sun/hemi/env keys.
assert.equal(LOOK_QUALITY_TIERS.balanced.csmCascades, 2);
assert.equal(LOOK_QUALITY_TIERS.balanced.csmMapSize, 1024);
assert.equal(LOOK_QUALITY_TIERS.balanced.csmMaxFar, 145);
assert.equal(LOOK_QUALITY_TIERS.balanced.shadowFilter, 'pcf');
assert.equal(LOOK_QUALITY_TIERS.ultra.ambientParticlesMax, 65536);
assert.equal(LOOK_QUALITY_TIERS.high.ambientParticlesMax, 32768);
assert.equal(LOOK_QUALITY_TIERS.balanced.ambientParticlesMax, 16384);
assert.equal(LOOK_QUALITY_TIERS.mobile.ambientParticlesMax, 4096);
for (const tier of Object.values(LOOK_QUALITY_TIERS)) {
  assert.equal(tier.ambientDrawCallsMax, 8);
}
assert.ok(
  LOOK_QUALITY_TIERS.ultra.ambientDistanceM > LOOK_QUALITY_TIERS.high.ambientDistanceM &&
    LOOK_QUALITY_TIERS.high.ambientDistanceM > LOOK_QUALITY_TIERS.balanced.ambientDistanceM &&
    LOOK_QUALITY_TIERS.balanced.ambientDistanceM > LOOK_QUALITY_TIERS.mobile.ambientDistanceM &&
    LOOK_QUALITY_TIERS.mobile.ambientDistanceM > 0,
);
for (const key of ['csmCascades', 'sunDayIntensity', 'hemiDayIntensity', 'sceneEnvIntensity'])
  assert.equal(key in WORLD_ATMO_TUNING, false);
assert.ok(Object.isFrozen(LOOK_QUALITY_TIERS) && Object.isFrozen(LOOK_QUALITY_TIERS.mobile));

console.log('world look authority tests ok');
