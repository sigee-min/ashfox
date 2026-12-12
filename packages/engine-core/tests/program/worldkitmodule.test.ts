import assert from 'node:assert/strict';

import { compileDirectoryWorkspace } from '../support/camera';
import { loadShowcasePropWorkspace, loadShowcaseModelWorkspace } from '../support/propbundle';
import { livestockEntries, livestockFiles, livestockImports } from '../support/livestock';
import { testTreePackage } from '../support/trees';
import { VILLAGE_TREE_IMPORTS } from '../support/world';

/*
 * #376: a declared module of any kind is valid when an entry of a compatible kind reaches it.
 * A structure kit declared as a package module (not a product entry) compiles when a world entry
 * imports and places it, and an unreached structure module fails closed.
 */

const TREES = testTreePackage();

const structureSource = (id: string): string =>
  `ashfox 1\nstructure ${id} {\n  size = (12b, 6b, 4b);\n  data_version = 3955;\n` +
  '  palette { stone = "minecraft:stone_bricks"; }\n' +
  '  box { from = (0b, 0b, 0b); to = (11b, 0b, 3b); block = stone; }\n}\n';

const WORLD_SOURCE = `ashfox 1
world kit_probe {
  import "../structures/hall.ashfox" as hall;
${VILLAGE_TREE_IMPORTS}
${livestockImports}
  terrain { size = 128u; chunk_size = 64u; seed = 3; hydrology { rivers = 0; lakes = false; } }
  region core { landform = continent; at = (0, 0); radius = 60; elevation = 30; climate = temperate; blend = 12; }
  settlement s { at = (0, 0); radius = 10; dressing = low; buildings { hall as a { offset = (0, 0, 0); facing = west; } } }
}`;

const compileKitWorkspace = (
  moduleIds: readonly string[],
  props?: ReturnType<typeof loadShowcasePropWorkspace>,
) =>
  compileDirectoryWorkspace(
    JSON.stringify({
      format: 'ashfox-workspace',
      version: 2,
      name: 'kit_ws',
      packages: [
        ...(props?.packages ??
          loadShowcaseModelWorkspace(livestockEntries.map((e) => e.name)).packages),
        {
          name: 'kit_ws',
          root: 'assets/worlds',
          manifest: {
            format: 'ashfox-package',
            version: 1,
            dependencies: [],
            entries: [{ name: 'kit_probe', path: 'kit_probe.ashfox' }],
            modules: [],
          },
        },
        {
          ...TREES.package,
          manifest: {
            ...TREES.package.manifest,
            modules: [
              ...TREES.package.manifest.modules,
              ...moduleIds.map((id) => ({ subpath: `./${id}`, path: `${id}.ashfox` })),
            ],
          },
        },
      ],
      include: ['assets/**/*.ashfox'],
      ignore: [],
      build: { directory: 'dist/build' },
      exports: [],
    }),
    [
      ...moduleIds.map((id) => ({
        path: `assets/structures/${id}.ashfox`,
        source: structureSource(`long_${id}`),
      })),
      ...TREES.files,
      ...(props?.files ?? livestockFiles),
      { path: 'assets/worlds/kit_probe.ashfox', source: WORLD_SOURCE },
    ],
    TREES.libs,
  );

const reached = compileKitWorkspace(
  ['hall'],
  loadShowcasePropWorkspace(livestockEntries.map((e) => e.name)),
);
assert.equal(reached.ok, true, JSON.stringify(reached.ok ? '' : reached.diagnostics));
if (reached.ok) {
  assert.deepEqual(
    reached.products.map((p) => p.kind),
    ['world'],
    'a structure module is a world dependency, never a standalone structure product',
  );
  const world = reached.products[0]!;
  assert.ok(world.kind === 'world');
  assert.equal(world.world.settlements[0]!.placements[0]!.structure, 'long_hall');
}

// Keep the unreachable-kit probe focused on reachability before model compilation.
const unreached = compileKitWorkspace(['hall', 'annex']);
assert.equal(unreached.ok, false, 'a declared structure module no entry reaches fails closed');
assert.match(JSON.stringify(unreached.diagnostics), /Every declared module must be reachable/);
