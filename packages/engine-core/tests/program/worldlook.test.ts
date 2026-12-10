import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { LOOK_PRESET_IDS, LOOK_QUALITY_TIERS } from '../../../../library/sdk/spec/look';
import { WORLD_TIME_STAGES } from '../../../../library/sdk/spec/worldManifest';
import { prepareDirectoryWorld } from '../../src/compiler/directory/world';
import { deriveTimeStages } from '../../src/compiler/world/atmoLook';
import { buildWorldManifestJson } from '../../src/export/targets/gltf/world/worldChunk';
import { readWorldManifest } from '../../src/export/targets/gltf/world/worldManifest';
import { moduleOnlyViolation } from '../../src/project/directory/canonicalLayout';
import { inspectNativeSource } from '../../src/project/directory/source';
import {
  WORLD_LOOK_STD_MODULE,
  extractSourceImports,
  virtualLibraryLogicalPath,
} from '../../src/project/stdlib/resolve';
import { WorldInputError, parseWorldSource, worldSourceImports } from '../../src/project/world';
import { WORLD_ATMO_TUNING } from '../../src/settings';
import { compileWithStdLook, testWorldLook } from '../support/look';

// #687: std look presets are the single world lighting authority; LOOK_QUALITY_TIERS the tier one.

const REPO_ROOT = path.resolve(__dirname, '../../../..');
const STD_LOOK_PATH = virtualLibraryLogicalPath(WORLD_LOOK_STD_MODULE);
const STD_LOOK_SOURCE = fs.readFileSync(path.join(REPO_ROOT, STD_LOOK_PATH), 'utf8');

const world = (body: string, id = 'look_probe'): string => `ashfox 1
world ${id} {
${body}
  terrain { size = 64u; chunk_size = 64u; seed = 5; hydrology { rivers = 0; lakes = false; } }
  region core { landform = continent; at = (0, 0); radius = 24; elevation = 12; climate = temperate; }
}`;

const expectWorldError = (run: () => unknown, line: number, expected: RegExp): void => {
  assert.throws(run, (error: unknown) => {
    assert.ok(error instanceof WorldInputError, String(error));
    assert.match(error.detail.expected, expected);
    assert.equal(error.detail.span?.start.line, line, error.message);
    return true;
  });
};

// AC 3: every std preset compiles a minimal world whose manifest `atmosphere` record validates
// against the closed schema, and whose time stages cover all 4 canonical stages.
for (const id of LOOK_PRESET_IDS) {
  const unit = parseWorldSource(world(`  look { preset = ${id}; }`, `look_${id}`), `${id}.ashfox`);
  const product = compileWithStdLook(unit);
  assert.equal(product.look.preset, id);
  const manifest = readWorldManifest(
    JSON.parse(buildWorldManifestJson(product, [], false, [])) as unknown,
  );
  assert.equal(manifest.atmosphere?.preset, id);
  assert.equal(manifest.atmosphere?.mieHalo, product.look.sky.mieHalo);
  assert.deepEqual(
    deriveTimeStages(product.look).map((s) => s.stage),
    [...WORLD_TIME_STAGES],
  );
  assert.equal(product.worldState.defaultStage, product.look.anchorStage);
}

// The `atmosphere` record is closed: an unknown or missing field fails the manifest read.
{
  const unit = parseWorldSource(world('  look { preset = golden_hour; }'), 'closed.ashfox');
  const doc = JSON.parse(buildWorldManifestJson(compileWithStdLook(unit), [], false, [])) as {
    atmosphere: Record<string, unknown> & { clouds: Record<string, unknown> };
  };
  const reject = (atmosphere: unknown, pattern: RegExp) =>
    assert.throws(() => readWorldManifest({ ...doc, atmosphere }), pattern);
  reject({ ...doc.atmosphere, exposureEv: 0 }, /atmosphere/);
  reject({ ...doc.atmosphere, clouds: { ...doc.atmosphere.clouds, layers: 2 } }, /clouds/);
  const { alpenglow: _drop, ...withoutAlpenglow } = doc.atmosphere;
  reject(withoutAlpenglow, /alpenglow/);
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
}

// AC 4: an omitted `look` block resolves to sunlit_voxel; overrides keep atmosphere semantics.
{
  const implicit = parseWorldSource(world(''), 'implicit.ashfox');
  assert.deepEqual(implicit.look.preset, { kind: 'std', id: 'sunlit_voxel' });
  const look = testWorldLook(implicit);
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
  const dusk = STD_LOOK_SOURCE.slice(STD_LOOK_SOURCE.indexOf('  export design GoldenHour'))
    .split('\n  }\n')[0]!
    .replace('GoldenHour', 'Dusk')
    .replace('zenith: color = #485c8c;', 'zenith: color = #20304a;');
  const files = new Map(
    [
      ['assets/module/mylook.ashfox', `ashfox 1\nmodule mylook {\n${dusk}\n  }\n}\n`],
      [
        'assets/worlds/dusk_vale.ashfox',
        world(
          '  import "../module/mylook.ashfox" as mylook;\n  look { preset = mylook.Dusk; fog_density = 0.003; }',
          'dusk_vale',
        ),
      ],
      [STD_LOOK_PATH, STD_LOOK_SOURCE],
    ].map(([p, source]) => [p!, { path: p!, source: source! }] as const),
  );
  const prepared = prepareDirectoryWorld(files, 'assets/worlds/dusk_vale.ashfox');
  assert.equal(prepared.world.look.preset, 'mylook.Dusk');
  assert.deepEqual(prepared.world.look.sky.zenithRgb, [0x20, 0x30, 0x4a]);
  assert.equal(prepared.world.look.fog.density, 0.003);
  assert.equal(prepared.world.look.anchorStage, 'golden_hour');
  assert.equal(prepared.unit.structureImports.length, 0, 'the look import is not a structure');
  assert.ok(prepared.paths.has('assets/module/mylook.ashfox'));
  assert.deepEqual(
    worldSourceImports(prepared.unit).map((i) => i.path),
    ['../module/mylook.ashfox', WORLD_LOOK_STD_MODULE],
  );
  // A user design missing a look field fails closed at the `preset` line.
  const partial = new Map(files);
  partial.set('assets/module/mylook.ashfox', {
    path: 'assets/module/mylook.ashfox',
    source: `ashfox 1\nmodule mylook {\n  export design Dusk {\n    zenith: color = #20304a;\n  }\n}\n`,
  });
  expectWorldError(
    () => prepareDirectoryWorld(partial, 'assets/worlds/dusk_vale.ashfox'),
    4,
    /^Dusk\.horizon$/,
  );
}

// AC 4: an unknown preset, an unknown field, a removed `atmosphere` block, or an unknown design
// alias fails closed with a diagnostic on the right line.
expectWorldError(
  () => parseWorldSource(world('\n  look { preset = clear_noon; }'), 'p.ashfox'),
  4,
  /look preset/,
);
expectWorldError(
  () =>
    parseWorldSource(
      world('  look {\n    preset = golden_hour;\n    exposure = 2;\n  }'),
      'f.ashfox',
    ),
  5,
  /allowed attribute/,
);
expectWorldError(
  () => parseWorldSource(world('  atmosphere{ preset = golden_hour; }'), 'a.ashfox'),
  3,
  /./,
);
expectWorldError(
  () => parseWorldSource(world('  look { preset = nolook.Dusk; }'), 'u.ashfox'),
  3,
  /imported look module alias/,
);

// AC 4: the std look module stays module-only, and every world depends on it implicitly.
{
  const meta = inspectNativeSource(STD_LOOK_SOURCE, STD_LOOK_PATH);
  assert.equal(meta.kind, 'module');
  assert.equal(moduleOnlyViolation(STD_LOOK_PATH, meta.kind), null);
  assert.ok(extractSourceImports(world('')).includes(WORLD_LOOK_STD_MODULE));
  assert.ok(inspectNativeSource(world(''), 'w.ashfox').imports.includes(WORLD_LOOK_STD_MODULE));
  assert.equal(extractSourceImports(STD_LOOK_SOURCE).length, 0);
}

// AC 5: the balanced tier matches today's single-tier CSM budget, so binding it is no regression.
assert.equal(LOOK_QUALITY_TIERS.balanced.csmCascades, WORLD_ATMO_TUNING.csmCascades);
assert.equal(LOOK_QUALITY_TIERS.balanced.csmMapSize, WORLD_ATMO_TUNING.csmShadowMapSize);
assert.equal(LOOK_QUALITY_TIERS.balanced.csmMaxFar, WORLD_ATMO_TUNING.csmMaxFar);
assert.equal(LOOK_QUALITY_TIERS.balanced.shadowFilter, 'pcf');
assert.ok(Object.isFrozen(LOOK_QUALITY_TIERS) && Object.isFrozen(LOOK_QUALITY_TIERS.mobile));

console.log('world look authority tests ok');
