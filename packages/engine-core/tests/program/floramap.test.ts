import assert from 'node:assert/strict';
import { mock } from 'node:test';
import { compileDirectorySprite } from '../../src/compiler/directory/sprite';
import { prepareDirectoryWorld } from '../../src/compiler/directory/world';
import { FLORA_CATALOG_PATH, WORLD_FLORA_SOURCES } from '../../src/project/directory/worldFlora';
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
  export material jade { ramp { mode = auto; base = #509a44; preset = organic; } }
  export material lime { ramp { mode = auto; base = #62a347; preset = organic; } }
  fill base { material = jade; pattern dither { mode = bayer; density = 0.5; to_material = lime; } }
}`,
  });
  if (index === 0) check(1);
}
check(WORLD_FLORA_SOURCES.length);

// A bad final override must fail before even the first valid cell is painted.
const last = WORLD_FLORA_SOURCES.at(-1)!;
const valid = files.get(last.path)!;
const { unit } = prepareDirectoryWorld(files, entry, []);
const paint: typeof import('../../src/compiler/sprite/paint') = require('../../src/compiler/sprite/paint');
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
    const generic = compileDirectorySprite(files, last.path, new Map()).result;
    assert.ok(generic.ok);
    assert.equal(generic.products[0]!.raster.width, size);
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

const invalidPath = WORLD_FLORA_SOURCES[0]!.path;
files.set(invalidPath, {
  path: invalidPath,
  source: files.get(invalidPath)!.source.replace('to_material = lime', 'to_material = missing'),
});
assert.throws(() => prepareDirectoryWorld(files, entry, []), /Failed to compile flora sprite/);
