import assert from 'node:assert/strict';
import { mock } from 'node:test';
import { prepareDirectoryWorld } from '../../src/compiler/directory/world';
import { FLORA_CELL_IDS } from '../../src/compiler/world';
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
for (const [index, id] of FLORA_CELL_IDS.entries()) {
  const path = `assets/sprites/flora/${id}.ashfox`;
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
check(FLORA_CELL_IDS.length);

const invalidPath = `assets/sprites/flora/${FLORA_CELL_IDS[0]}.ashfox`;
files.set(invalidPath, {
  path: invalidPath,
  source: files.get(invalidPath)!.source.replace('to_material = lime', 'to_material = missing'),
});
assert.throws(() => prepareDirectoryWorld(files, entry, []), /Failed to compile flora sprite/);
