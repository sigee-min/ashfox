import { exportStructureNbt } from '../../src/export/minecraft/nbtExport';
import { socketFramePoint } from '../../src/compiler/structure/meta/frame';
import assert from 'node:assert/strict';
import { decodeStructureNbt } from '../../src';
import { compileDirectoryWorkspace } from '../support/camera';

const config = JSON.stringify({
  format: 'ashfox-workspace',
  version: 1,
  name: 'frame-test',
  packages: [
    {
      name: 'structures',
      root: 'assets/structures',
      manifest: {
        format: 'ashfox-package',
        version: 1,
        entries: [{ name: 'oriel', path: 'oriel.ashfox' }],
        modules: [],
        dependencies: [],
      },
    },
  ],
  include: ['assets/**/*.ashfox'],
  ignore: [],
  build: { directory: 'dist/build' },
  exports: [],
});

const chamber = `
  floor deck {
    y = 0b; height = 4b;
    room alcove {
      from = (1b, 2b); size = (5b, 6b);
      floor = stone; wall = stone; ceiling = stone;
    }
  }
  anchor iris_gate : std.entry { room = alcove; at = (0b, 1b, 3b); facing = west; }
  anchor beacon : std.entry { at = (2b, 1b, 3b); facing = north; }`;

const compile = (body: string) =>
  compileDirectoryWorkspace(config, [
    {
      path: 'assets/structures/oriel.ashfox',
      source: `ashfox 1
structure oriel {
  size = (17b, 9b, 17b); origin_y = -2b;
  palette { stone = "minecraft:stone_bricks"; }
  ${body}
}`,
    },
  ]);

const build = (body: string) => {
  const result = compile(body);
  if (!result.ok) assert.fail(JSON.stringify(result.diagnostics));
  const entry = result.products.find((p) => p.kind === 'structure');
  assert.ok(entry?.kind === 'structure');
  return entry.structure;
};

const direct = build(chamber);
const check = (product: typeof direct, relative: number[], absolute: number[]) => {
  const { grid } = product;
  const nbt = exportStructureNbt(product);
  const { hooks } = product;
  const { blocks, palette } = decodeStructureNbt(nbt);
  const cells = blocks
    .filter((b) => palette[b.state]?.Name === 'minecraft:jigsaw')
    .map((b) => b.pos);
  assert.equal(cells.length, product === direct ? 2 : 3);
  for (const [id, pos] of [
    ['iris_gate', relative],
    ['beacon', absolute],
  ] as const) {
    const socket = grid.sockets.find((s) => s.id === id);
    assert.ok(socket);
    assert.deepEqual(socket.position, pos, id);
    assert.ok(cells.some((cell) => cell.every((v, i) => v === pos[i])));
    const centered = [pos[0]! - 8, pos[1]! - 2, pos[2]! - 8];
    assert.deepEqual(socketFramePoint(grid, socket), centered);
    if (product === direct)
      assert.deepEqual(hooks?.anchors.find((a) => a.id === id)?.position, centered, id);
  }
};

check(direct, [1, 3, 5], [2, 3, 3]);
const placed = (rotation: number) =>
  build(`prefab Lookout { ${chamber} }
  place Lookout { at = (8b, 1b, 8b); rotate = ${rotation}; }
  anchor landing : std.entry { room = alcove; at = (1b, 1b, 0b); facing = north; }`);
const translated = placed(0);
assert.deepEqual(translated.hooks?.anchors.find((a) => a.id === 'landing')?.position, [2, 2, 2]);
check(translated, [9, 4, 13], [10, 4, 11]);
check(placed(90), [3, 4, 9], [5, 4, 10]);
check(placed(180), [7, 4, 3], [6, 4, 5]);
check(placed(270), [13, 4, 7], [11, 4, 6]);

const missing = compile(chamber.replace('room = alcove', 'room = absent'));
assert.ok(!missing.ok && missing.diagnostics.some((d) => d.code === 'structure.unknown-room'));
