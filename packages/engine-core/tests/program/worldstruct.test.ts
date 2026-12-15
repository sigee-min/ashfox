import { testStructureCatalog } from '../support/look';
import assert from 'node:assert/strict';
import { resolveWorldStructures } from '../../src/compiler/directory/world';
import { parseWorldSource, WorldInputError } from '../../src/project/world';

const entry = 'worlds/probe.ashfox';
const root = 'structures/root.ashfox';
const parts = 'structures/modules/parts.ashfox';

const fixture = (id: string, role: string) => {
  const world = parseWorldSource(
    `ashfox 1
world probe {
  import "../structures/root.ashfox" as ${id};
  terrain { size = 64u; chunk_size = 64u; }
  ${role === 'hall' ? 'settlement town { at = (0, 0); radius = 16; buildings { hallway as home; } }' : ''}
}`,
    entry,
  );
  const files = new Map([
    [
      root,
      `ashfox 1
structure ${id} {
  import "./modules/parts.ashfox" as parts;
  traits { tags = [${role}]; }
  size = (3b, 3b, 3b);
  export design small {}
  place parts.Post { at = (0b, 0b, 0b); }
}`,
    ],
  ]);
  const reads: string[] = [];
  const resolve = () =>
    resolveWorldStructures(testStructureCatalog, world, entry, (path) => {
      reads.push(path);
      return files.get(path);
    });
  return { files, reads, resolve };
};

const missing = (file: string, specifier: string) => (error: unknown) =>
  error instanceof WorldInputError &&
  error.detail.code === 'world.import' &&
  error.detail.file === file &&
  error.detail.actual === specifier;

for (const [id, role] of [
  ['hallway', 'hall'],
  ['english_oak', 'tree'],
  ['natural_boulder', 'prop'],
] as const) {
  const { files, resolve } = fixture(id, role);
  assert.throws(resolve, missing(root, './modules/parts.ashfox'), id);
  files.set(
    parts,
    `ashfox 1
module parts {
  import "../missing.ashfox" as absent;
  export prefab Post { place absent.Block { at = (0b, 0b, 0b); } }
}`,
  );
  assert.throws(resolve, missing(parts, '../missing.ashfox'), id);
}

const { files, reads, resolve } = fixture('hallway', 'hall');
files.set(
  parts,
  `ashfox 1
module parts {
  palette { stone = "minecraft:stone"; }
  export prefab Post { set { at = (0b, 0b, 0b); block = stone; } }
}`,
);
const { structures } = resolve();
assert.ok(structures.get('hallway')?.grid);
assert.ok(structures.get('hallway.small')?.grid);
assert.deepEqual(reads, [root, parts]);
