import { literal } from '../support/blocks';
import { testStructureCatalog } from '../support/look';
import assert from 'node:assert/strict';
import { posix } from 'node:path';
import {
  compileStructureUnits,
  evaluateStructureQuality,
  exportStructureGltfResolved,
  parseStructureSource,
  publishReadonly,
  type CompiledModel,
  type StructureProduct,
} from '../../src';
import { compileDirectoryWorkspace } from '../support/camera';
import { computeLitInteriorRatio } from '../../src/audit/structure/interiorScore';
import { buildPaletteMeta } from '../../src/audit/structure/paletteMeta';
import type { PlayableLight } from '../../src/compiler/structure/contract';
import { testStructureSource } from '../support/structuresource';

const makeFixture = (emissive: boolean): CompiledModel => {
  const source = `ashfox 1
model fixture {
  rig contract R {
    joint root { parent = none; role = root; channels = (position, rotation, scale); }
  }
  skeleton S implements R { bind root { parent_origin = (0u, 0u, 0u); } }
  surface contract Skin { chart body box { coverage = opaque; } material = opaque; }
  surface finish: Skin {
    material = opaque;
    texture body {
      background = base; background_alpha = 255;
      ${emissive ? 'render_mode = emissive;' : ''}
      palette { base = #ddaa55; coat = (#805020, #ddaa55, #eecc99); }
      chart body box { fill = coat; }
    }
  }
  component Body {
    requires rig skeleton: R;
    requires surface skin: Skin;
    bind bone root to skeleton.root;
    geometry {
      bone root {
        cube body { origin = (-2u, 0u, -2u); size = (4u, 4u, 4u); surface = skin.body; }
      }
    }
  }
  settings { density = 16; forward = north; }
  skeleton = S;
  use Body as body { skeleton = R; skin = finish; }
}`;
  const result = compileDirectoryWorkspace(
    JSON.stringify({
      format: 'ashfox-workspace',
      version: 1,
      name: 'fixture',
      packages: [
        {
          name: 'fixture',
          root: 'assets/models',
          manifest: {
            format: 'ashfox-package',
            version: 1,
            entries: [{ name: 'fixture', path: 'fixture.ashfox' }],
            modules: [],
            dependencies: [],
          },
        },
      ],
      include: ['assets/**/*.ashfox'],
      ignore: [],
      build: { directory: 'build' },
      exports: [],
    }),
    [{ path: 'assets/models/fixture.ashfox', source }],
  );
  assert.ok(result.ok, result.ok ? '' : JSON.stringify(result.diagnostics));
  const product = result.products[0];
  assert.equal(product?.kind, 'model');
  return product.model;
};

const plain = makeFixture(false);
const glow = makeFixture(true);
const rel = (owner: string, spec: string): string =>
  posix.normalize(posix.join(posix.dirname(owner), spec));

const compileRoom = (
  alias: string,
  model: CompiledModel,
  origin: number,
  width: number,
  fallback = 'minecraft:stone_bricks',
): StructureProduct => {
  const file = 'room.ashfox';
  const source = `ashfox 1 structure room_fixture {
    import "./fixture.ashfox" as ${alias};
    size = (${width}b, 7b, 7b); origin_y = ${origin}b;
    palette { stone = "minecraft:stone_bricks"; prop = asset(${alias}, "${fallback}"); }
    floor f { y = ${origin}b; height = 4b;
      room r { from = (1b, 1b); size = (21b, 5b); kind = living;
        floor = stone; ceiling = stone; wall = stone; }
    }
    set { at = (3b, ${origin + 2}b, 3b); block = prop; facing = east; }
  }`;
  return compileStructureUnits(
    testStructureCatalog,
    file,
    new Map([[file, parseStructureSource(source, file)]]),
    { [`${file}#${alias}`]: model },
    rel,
  );
};

// A closed 19 x 3 x 3 rectangular room with no obstacles except the source itself.
const expectedCoverage = (radius: number, passable: boolean): number => {
  let total = 0;
  let lit = 0;
  for (let x = 2; x <= 20; x += 1) {
    for (let y = 1; y <= 3; y += 1) {
      for (let z = 2; z <= 4; z += 1) {
        const distance = Math.abs(x - 3) + Math.abs(y - 2) + Math.abs(z - 3);
        if (!passable && distance === 0) continue;
        total += 1;
        if (distance <= radius) lit += 1;
      }
    }
  }
  return Math.round((lit / total) * 10_000) / 10_000;
};

const verifySidecar = async (product: StructureProduct): Promise<void> => {
  const bundle = await exportStructureGltfResolved(product, 'room', testStructureSource('room'));
  const meta = bundle.files.find((file) => file.path === 'room.structure.json');
  assert.ok(meta?.kind === 'json');
  assert.deepEqual(JSON.parse(meta.text).lights, product.playableMeta.lights);
};

const testFixtureSources = async (): Promise<void> => {
  for (const [origin, width] of [
    [0, 23],
    [-3, 24],
  ] as const) {
    const dark = compileRoom('desk_lamp', plain, origin, width);
    assert.equal(dark.audit.metrics.lightSources, 0);
    assert.equal(dark.audit.metrics.litInteriorRatio, 0);
    assert.deepEqual(dark.playableMeta.lights, []);
    for (const [alias, model, kind, radius, fallback] of [
      ['fixture', plain, 'soul_lantern', 7, 'minecraft:soul_lantern'],
      ['signal', glow, 'emissive_prop', 6, 'minecraft:stone_bricks'],
      ['wall_lantern', plain, 'lantern', 8, 'minecraft:lantern[hanging=false]'],
    ] as const) {
      const product = compileRoom(alias, model, origin, width, fallback);
      const lights = product.playableMeta.lights;
      assert.equal(lights.length, 1, alias);
      assert.equal(product.audit.metrics.lightSources, lights.length, alias);
      assert.equal(lights[0]!.kind, kind);
      assert.equal(lights[0]!.radius, radius);
      assert.deepEqual(lights[0]!.position, [3.5 - width / 2, origin + 2.5, 0]);
      assert.equal(
        product.audit.metrics.litInteriorRatio,
        expectedCoverage(radius, fallback.includes('lantern')),
        alias,
      );
      const evidence = product.audit.pillars
        .find((pillar) => pillar.id === 'interior')!
        .metrics.find((metric) => metric.id === 'interior.lighting')!;
      assert.equal(evidence.value, product.audit.metrics.litInteriorRatio);
      assert.ok(evidence.detail.includes('1 light source(s)'));
      assert.deepEqual(
        evaluateStructureQuality(product.grid, 0, product.lighting, product.bakedMesh, lights),
        product.audit,
      );
      // The runtime sidecar (also supplying render metadata) serializes the same descriptors.
      await verifySidecar(product);
    }
  }
};

const testReachBoundaries = (): void => {
  const product = compileRoom('desk_lamp', plain, -3, 24, 'minecraft:lantern');
  const { grid, lighting } = product;
  const source = product.playableMeta.lights[0]!;
  const palette = buildPaletteMeta(grid.states);
  const [w, , d] = grid.size;
  const mask = new Uint8Array(grid.voxels.length);
  // Eight steps from the fixture, exactly the emitted radius; ninth step is outside.
  mask[(2 * d + 3) * w + 11] = 1;
  mask[(2 * d + 3) * w + 12] = 1;
  assert.equal(computeLitInteriorRatio(grid, palette, mask, lighting, []), 0);
  assert.equal(computeLitInteriorRatio(grid, palette, mask, lighting, [source]), 0.5);
  const overlapping: PlayableLight = { ...source, id: 'overlap', radius: 9 };
  for (const sources of [
    [source, overlapping],
    [overlapping, source],
  ]) {
    assert.equal(computeLitInteriorRatio(grid, palette, mask, lighting, sources), 1);
  }
  const ignored = evaluateStructureQuality(grid, 0, lighting, product.bakedMesh, []);
  assert.equal(ignored.metrics.lightSources, 0);
  assert.equal(ignored.metrics.litInteriorRatio, 0, 'never infer sources from voxel aliases');

  const sky = { ...lighting, sky: new Uint8Array(grid.voxels.length) };
  sky.sky[(2 * d + 3) * w + 11] = 119;
  sky.sky[(2 * d + 3) * w + 12] = 120;
  assert.equal(computeLitInteriorRatio(grid, palette, mask, sky, []), 0.5);

  const voxels = Int32Array.from(grid.voxels);
  const stone = grid.states.map(literal).indexOf('minecraft:stone_bricks');
  for (let y = 1; y <= 3; y += 1) {
    for (let z = 2; z <= 4; z += 1) voxels[(y * d + z) * w + 5] = stone;
  }
  const divided = { ...grid, voxels: publishReadonly(voxels) };
  assert.equal(computeLitInteriorRatio(divided, palette, mask, lighting, [source]), 0);
};

const testInteriorAndBlockLights = (): void => {
  const file = 'interior.ashfox';
  const source = `ashfox 1 structure room_fixture {
    size = (9b, 6b, 9b);
    palette { oak = "minecraft:oak_planks"; torch = "minecraft:torch"; }
    floor ground {
      y = 0b; height = 4b;
      room main {
        from = (1b, 1b); size = (7b, 7b); kind = living;
        floor = oak; wall = oak; ceiling = oak;
        interior {
          dna { arch = scifi; }
          architecture { molding = strip_light; strip_light_color = "#0077ff"; }
        }
      }
    }
    set { at = (4b, 2b, 4b); block = torch; }
  }`;
  const product = compileStructureUnits(
    testStructureCatalog,
    file,
    new Map([[file, parseStructureSource(source, file)]]),
    {},
    rel,
  );
  const { lights } = product.playableMeta;
  assert.ok(lights.some((light) => light.kind === 'torch'));
  assert.ok(lights.some((light) => light.color === '#0077ff'));
  assert.equal(product.audit.metrics.lightSources, lights.length);
  assert.ok(product.audit.metrics.litInteriorRatio > 0.9);
  const dark = evaluateStructureQuality(product.grid, 0, product.lighting, product.bakedMesh, []);
  assert.equal(
    dark.metrics.lightSources,
    0,
    'never count block states or toggle hooks independently',
  );
  assert.equal(dark.metrics.litInteriorRatio, 0);
};

testReachBoundaries();
testInteriorAndBlockLights();
const pending = testFixtureSources();
globalThis.__ashfoxEngineTestPromises?.push(pending);
