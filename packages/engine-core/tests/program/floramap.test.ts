import { createRecordScope } from '../../src/project/stdlib/records';
import { buildWorldGltfBundle } from '../../src/export/targets/gltf/world/worldGltf';
import { decodePngBytesRgba } from '../../src';
import { FLORA_CELL_GUTTER_PX, FLORA_CELL_STRIDE_PX } from '../../src/project/directory/worldFlora';
import assert from 'node:assert/strict';
import { mock } from 'node:test';
import {
  compileWorkspaceSprite,
  resolveWorkspaceSprite,
} from '../../src/compiler/directory/spriteProducts';
import { createSpriteWorkspaceCache } from '../../src/compiler/directory/cache';
import { compileDirectoryWorkspace } from '../../src/compiler/directory/compile';
import { evaluateStructureQuality } from '../../src/audit/structure/evaluate';
import { prepareDirectoryWorld } from '../support/directoryworld';
import { FLORA_CATALOG_PATH, standardFloraSources } from '../../src/project/directory/worldFlora';
const WORLD_FLORA_SOURCES = standardFloraSources();
import { virtualLibraryLogicalPath } from '../../src/project/stdlib/resolve';
import { compileWithStdLook, STD_LOOK_LIBRARY } from '../support/look';

const directory: typeof import('../../src/compiler/directory/worldFlora') = require('../../src/compiler/directory/worldFlora');
const product: typeof import('../../src/compiler/world/flora/product') = require('../../src/compiler/world/flora/product');
const entry = 'assets/worlds/quartz_fen.ashfox';
const files = new Map(
  Array.from(STD_LOOK_LIBRARY, ([spec, source]) => {
    const path = virtualLibraryLogicalPath(spec);
    return [path, { path, source }] as const;
  }),
);
files.set(entry, {
  path: entry,
  source: `ashfox 1
world quartz_fen {
  terrain { size = 64u; chunk_size = 64u; seed = 5; hydrology { rivers = 0; lakes = false; } }
  region core { landform = continent; at = (0, 0); radius = 24; elevation = 12; climate = temperate; }
}`,
});

const check = (count: number) => {
  // Observe both ends of forwarding. The final product alone cannot distinguish empty from absent.
  const resolve = mock.fn(directory.resolveWorldFloraSprites);
  const fields = mock.fn(product.compileWorldFloraFields);
  const resolver = mock.getter(directory, 'resolveWorldFloraSprites', () => resolve);
  const helper = mock.getter(product, 'compileWorldFloraFields', () => fields);
  try {
    const { unit, world } = prepareDirectoryWorld(files, entry, []);
    const sprites = resolve.mock.calls[0]!.result!.floraSprites;
    assert.equal(sprites.size, count);
    assert.equal(fields.mock.calls[0]!.arguments[0], sprites);
    const inputs = { file: entry, structures: new Map(), models: new Map() };
    const direct = compileWithStdLook(unit, {
      ...inputs,
      floraSprites: sprites,
    });
    if (count === 0) {
      assert.ok(!('floraSprites' in compileWithStdLook(unit, inputs)));
      assert.ok(!('floraSprites' in direct));
      assert.ok(!('floraSprites' in world));
    } else {
      assert.equal(world.floraSprites, sprites);
      assert.equal(direct.floraSprites, sprites);
    }
  } finally {
    helper.mock.restore();
    resolver.mock.restore();
  }
};

check(0);
for (const [index, { path }] of WORLD_FLORA_SOURCES.entries()) {
  files.set(path, {
    path,
    source: `ashfox 1
sprite quartz_frond_${index} {
  profile = tile;
  canvas = (64px, 64px);
  export resource jade : material { ramp { mode = auto; base = #509a44; preset = organic; } }
  export resource lime : material { ramp { mode = auto; base = #62a347; preset = organic; } }
  fill base { material = jade; pattern dither { mode = bayer; density = 0.5; to_material = lime; } }
}`,
  });
  if (index === 0) check(1);
}
check(WORLD_FLORA_SOURCES.length);

const last = WORLD_FLORA_SOURCES.at(-1)!;
const valid = files.get(last.path)!;
const { unit } = prepareDirectoryWorld(files, entry, []);
const paint: typeof import('../../src/compiler/sprite/paint') = require('../../src/compiler/sprite/paint');
const grassPath = 'assets/sprites/flora/short_grass.ashfox';
const grassModule = 'assets/sprites/flora/colors.ashfox';
const worldNames = ['quartz_fen', 'jade_fen'];
const worlds = worldNames.map((name) => ({
  path: `assets/worlds/${name}.ashfox`,
  source: files.get(entry)!.source.replace('quartz_fen', name),
}));
const grassWorkspace = (standaloneFirst: boolean) => {
  const grass = { name: 'short_grass', path: 'sprites/flora/short_grass.ashfox' };
  const entries = worldNames.map((name) => ({
    name,
    path: `worlds/${name}.ashfox`,
  }));
  return JSON.stringify({
    format: 'ashfox-workspace',
    version: 1,
    name: 'flora_reuse',
    include: ['assets/**/*.ashfox'],
    ignore: [],
    build: { directory: 'dist/build' },
    exports: [],
    packages: [
      {
        name: 'assets',
        root: 'assets',
        manifest: {
          format: 'ashfox-package',
          version: 1,
          dependencies: [],
          modules: [{ subpath: './colors', path: 'sprites/flora/colors.ashfox' }],
          entries: standaloneFirst ? [grass, ...entries] : [...entries, grass],
        },
      },
    ],
  });
};
const sharedGrass = (color: string, standaloneFirst: boolean) => {
  const inputs = [
    ...worlds,
    {
      path: grassModule,
      source: `ashfox 1
module colors {
  export resource grass : material { ramp { mode = auto; base = ${color}; preset = organic; } }
}`,
    },
    {
      path: grassPath,
      source: `ashfox 1
sprite short_grass {
  import "./colors.ashfox" as colors;
  profile = tile;
  canvas = (64px, 64px);
  export resource lime : material { ramp { mode = auto; base = #62a347; preset = organic; } }
  fill base { material = colors.grass; pattern dither { mode = bayer; density = 0.5; to_material = lime; } }
}`,
    },
  ];
  const expected = compileWorkspaceSprite(
    new Map(inputs.map((file) => [file.path, file])),
    grassPath,
    createSpriteWorkspaceCache(),
  );
  assert.ok(expected.result.ok);
  assert.deepEqual(expected.paths, [grassModule, grassPath]);
  const spy = mock.fn(paint.paintSpriteStages);
  const hook = mock.getter(paint, 'paintSpriteStages', () => spy);
  const resolve = mock.fn(directory.resolveWorldFloraSprites);
  const resolver = mock.getter(directory, 'resolveWorldFloraSprites', () => resolve);
  try {
    const compiled = compileDirectoryWorkspace(
      grassWorkspace(standaloneFirst),
      inputs,
      evaluateStructureQuality,
      true,
      STD_LOOK_LIBRARY,
    );
    assert.ok(compiled.ok, compiled.ok ? '' : JSON.stringify(compiled.diagnostics));
    assert.equal(spy.mock.calls.filter((c) => c.arguments[0].item.id === 'short_grass').length, 1);
    assert.equal(resolve.mock.callCount(), 2);
    for (const call of resolve.mock.calls) assert.deepEqual(call.result!.paths, expected.paths);
    const sprite = compiled.products.find((p) => p.kind === 'sprite');
    assert.ok(sprite);
    assert.deepEqual(sprite.sprite.png, expected.result.products[0]!.png);
    const compiledWorlds = compiled.products.filter((p) => p.kind === 'world');
    assert.equal(compiledWorlds.length, 2);
    for (const { world } of compiledWorlds)
      assert.equal(world.floraSprites?.get('short_grass'), sprite.sprite);
    return sprite.sprite.png;
  } finally {
    resolver.mock.restore();
    hook.mock.restore();
  }
};
assert.notDeepEqual(sharedGrass('#509a44', false), sharedGrass('#be4264', true));

// A bad final override must fail before even the first valid cell is painted.
for (const size of [128, 256]) {
  files.set(last.path, { path: last.path, source: valid.source.replaceAll('64px', size + 'px') });
  const spy = mock.fn(paint.paintSpriteStages);
  const hook = mock.getter(paint, 'paintSpriteStages', () => spy);
  try {
    assert.throws(
      () => prepareDirectoryWorld(files, entry, []),
      (e: unknown) =>
        e instanceof Error && e.message.includes(last.path) && e.message.includes('64x64'),
    );
    assert.equal(spy.mock.callCount(), 0);
    const cache = createSpriteWorkspaceCache();
    const prepared = resolveWorkspaceSprite(files, last.path, cache);
    assert.ok(prepared.ok);
    const generic = prepared.compile();
    assert.ok(generic.ok);
    assert.equal(generic.products[0]!.raster.width, size);
    assert.throws(() => directory.resolveWorldFloraSprites(files, cache), /must be 64x64/);
    assert.equal(spy.mock.callCount(), 1);
    assert.throws(
      () =>
        compileWithStdLook(unit, {
          file: entry,
          structures: new Map(),
          models: new Map(),
          floraSprites: new Map([[last.id, generic.products[0]!]]),
        }),
      /must be 64x64/,
    );
  } finally {
    hook.mock.restore();
    files.set(last.path, valid);
  }
}

// Standard path overrides still occupy their original slots. Aliases share one painting.
{
  const path = 'assets/sprites/flora/frond.ashfox';
  files.set(path, { path, source: valid.source });
  const aliases = Array.from({ length: 15 }, (_, i) => `extra_${i}`);
  const register = (count: number) => {
    const imports = aliases.slice(0, count).map((id) => `import "./frond.ashfox" as ${id};`);
    files.set(FLORA_CATALOG_PATH, {
      path: FLORA_CATALOG_PATH,
      source: `ashfox 1\nmodule catalog { ${imports.join(' ')} }`,
    });
    return prepareDirectoryWorld(files, entry, []);
  };
  const spy = mock.fn(paint.paintSpriteStages);
  const hook = mock.getter(paint, 'paintSpriteStages', () => spy);
  try {
    assert.throws(() => register(15), /at most 36 cells/);
    assert.equal(spy.mock.callCount(), 0);
    const { world, paths } = register(14);
    assert.equal(spy.mock.callCount(), WORLD_FLORA_SOURCES.length + 1);
    assert.deepEqual(
      [...world.floraSprites!.keys()],
      [...WORLD_FLORA_SOURCES.map((s) => s.id), ...aliases.slice(0, 14)],
    );
    assert.ok(paths.has(path) && paths.has(FLORA_CATALOG_PATH) && paths.has(last.path));
  } finally {
    hook.mock.restore();
    files.delete(path);
    files.delete(FLORA_CATALOG_PATH);
  }
}

// Only selected plant textures occupy atlas slots, in both reference and query worlds.
{
  const path = 'assets/sprites/flora/frond.ashfox';
  const modulePath = 'assets/worlds/plants.ashfox';
  const workspace = new Map(files);
  workspace.set(path, { path, source: valid.source });
  workspace.set(FLORA_CATALOG_PATH, {
    path: FLORA_CATALOG_PATH,
    source: 'ashfox 1 module catalog { import "./frond.ashfox" as glow_frond; }',
  });
  workspace.set(modulePath, {
    path: modulePath,
    source: `ashfox 1 module plants {
 export design GlowReed : flora {
 tags = [reed, alien, wetland]; form = blades; height = (0.4m, 1.1m);
 card_width = 0.3m; blades = 7; bend = 0.35;
 texture = leaves.glow_frond; emissive = 0.6; wind = 0.8;
 }
 }`,
  });
  const grow = (selector: string) => {
    workspace.set(entry, {
      path: entry,
      source: files.get(entry)!.source.replace(
        'terrain {',
        `import "./plants.ashfox" as grove;
 flora { ${selector}; density = 0.8; habitat = temperate_forest; }
 terrain { sea_level = -20;`,
      ),
    });
    return prepareDirectoryWorld(workspace, entry, []).world;
  };
  const world = grow('asset = GlowReed');
  assert.deepEqual(world.flora.cells, ['glow_frond']);
  assert.deepEqual(world.flora, grow('query = { all = [alien, wetland]; }').flora);
  assert.deepEqual(world.flora, grow('asset = grove.GlowReed').flora);
  assert.throws(
    () => grow('asset = grove.MissingPlant'),
    /Unknown flora record grove\.MissingPlant/,
  );
  assert.throws(() => grow('asset = PlantShortGrass'), /consumed/);
  const bundle = buildWorldGltfBundle(world);
  const atlas = decodePngBytesRgba(
    bundle.textures.find((tex) => tex.path.endsWith('/flora_base.png'))!.bytes,
  )!;
  const sprite = world.floraSprites!.get('glow_frond')!.raster;
  const pixels = sprite.rgba.copy();
  const offset = 4 * FLORA_CELL_GUTTER_PX * (atlas.width + 1);
  for (let row = 0; row < sprite.height; row++) {
    const start = offset + row * atlas.width * 4;
    assert.deepEqual(
      [...atlas.rgba.subarray(start, start + 4 * sprite.width)],
      [...pixels.subarray(row * 4 * sprite.width, (row + 1) * 4 * sprite.width)],
    );
  }
  assert.ok(atlas.rgba.slice(4 * FLORA_CELL_STRIDE_PX * atlas.width).every((v) => v === 0));
  assert.ok(
    bundle.chunks.some((chunk) => Buffer.from(chunk.glbBytes).includes('world_flora_mask')),
  );
}
const invalidPath = WORLD_FLORA_SOURCES[0]!.path;
files.set(invalidPath, {
  path: invalidPath,
  source: files.get(invalidPath)!.source.replace('to_material = lime', 'to_material = missing'),
});
assert.throws(() => prepareDirectoryWorld(files, entry, []), /Failed to compile flora sprite/);

const patchFields = (duplicate: boolean) => {
  const sources = new Map<string, string>();
  const plant = (name: string, texture: string) =>
    sources.set(
      name + '.ashfox',
      `ashfox 1 module ${name} {
    export design Fern : flora { tags = [green]; form = cross; texture = ${texture}; }
  }`,
    );
  plant('plants', 'fern');
  if (duplicate) plant('other', 'short_grass');
  sources.set(
    'patch.ashfox',
    `ashfox 1 module patch {
    import "./plants.ashfox" as plants;
    ${duplicate ? 'import "./other.ashfox" as other;' : ''}
    export design Garden : flora_patch {
      habitats = [yard]; density = 1;
      species = [{ plant = plants.Fern; weight = 2; }${duplicate ? ', { plant = other.Fern; weight = 1; }' : ''}];
    }
  }`,
  );
  const scope = createRecordScope(sources.keys(), (file) => sources.get(file));
  const { flora } = product.compileWorldFloraFields(undefined, product.resolvePlants(scope));
  return flora.habitats.yard![0]!.species.map(({ cell, weight }) => [flora.cells[cell], weight]);
};
assert.deepEqual(patchFields(false), [['fern', 2]]);
assert.deepEqual(patchFields(true), [
  ['fern', 2],
  ['short_grass', 1],
]);
