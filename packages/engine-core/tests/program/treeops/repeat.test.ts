import { literal } from '../../support/./blocks';

import { exportStructureNbt } from '../../../src/export/minecraft/nbt';
import { testStructureCatalog } from '../../support/look';
import assert from 'node:assert/strict';
import {
  compileStructureDesignVariants,
  compileStructureUnits,
  decodeStructureNbt,
  parseStructureSource,
  StructureInputError,
  type StructureSourceUnit,
} from '../../../src/index';

const relPosix = (_owner: string, spec: string): string => spec;
const unitsOf = (src: string, file: string): Map<string, StructureSourceUnit> =>
  new Map([[file, parseStructureSource(src, file)]]);

const repeatFile = 'trees/repeat_test.ashfox';
for (const [count, axis, positions] of [
  [
    '2',
    'x',
    [
      [1, 2, 3],
      [3, 2, 3],
    ],
  ],
  [
    'copies + 1',
    'z',
    [
      [1, 2, 3],
      [1, 2, 5],
      [1, 2, 7],
    ],
  ],
] as const) {
  const source = `ashfox 1
structure repeat_test {
  traits { tags = [tree]; }
  size = (9b, 9b, 9b);
  params { copies = 2; }
  palette { oak = oak_log; }
  repeat { axis = ${axis}; count = ${count}; step = 2;
    set { at = (1b, 2b, 3b); block = oak; }
  }
}`;
  const product = compileStructureUnits(
    testStructureCatalog,
    repeatFile,
    unitsOf(source, repeatFile),
    {},
    relPosix,
  );
  const { blocks, palette } = decodeStructureNbt(exportStructureNbt(product));
  assert.equal(blocks.length, positions.length, `count = ${count} emits one block per iteration`);
  assert.deepEqual(
    blocks.map(({ pos, state }) => ({ pos, name: palette[state]!.Name })),
    positions.map((pos) => ({ pos, name: 'minecraft:oak_log' })),
    `count = ${count} emits blocks at each translated position`,
  );
}

// `repeat` counts take param expressions down to 0: a 0/1 design flag gates a whole form, and
// the gated-off form neither writes cells (no air in the Java template) nor trips palette hygiene.
const gatedSource = (gate = 'sk', extraPalette = '') => `ashfox 1
structure gated_test {
  traits { tags = [tree]; } origin_y = -2; seed = 7; density = 1;
  size = (9b, 10b, 9b);
  params { sk = 1; mk = 1 - sk; }
  export design oak_form {}
  export design birch_form { sk = 0; }
  palette { oak = oak_log; oak_leaf = oak_leaves; birch = birch_log; birch_leaf = birch_leaves;${extraPalette} }
  repeat { axis = y; count = ${gate};
    limb { from = (4b, -2b, 4b); to = (4b, 6b, 4b); radius = 0.34; end_radius = 0.16; block = oak; }
    canopy { at = (4b, 6b, 4b); radii = (2, 2, 2); block = oak_leaf; density = 90; }
  }
  repeat { axis = y; count = mk;
    limb { from = (4b, -2b, 4b); to = (4b, 5b, 4b); radius = 0.3; end_radius = 0.14; block = birch; }
    canopy { at = (4b, 5b, 4b); radii = (3, 2, 3); block = birch_leaf; density = 90; }
  }
}`;
const gatedFile = 'trees/gated_test.ashfox';
const gated = compileStructureDesignVariants(
  testStructureCatalog,
  gatedFile,
  unitsOf(gatedSource(), gatedFile),
  {},
  relPosix,
);
for (const [design, kept, gone] of [
  ['oak_form', 'minecraft:oak', 'minecraft:birch'],
  ['birch_form', 'minecraft:birch', 'minecraft:oak'],
] as const) {
  const p = gated.get(design)!;
  const h = p.grid.treeHierarchy!;
  assert.ok(h, `${design} builds TreeHierarchy`);
  const placed = new Set<string>([
    ...h.limbs.map((l) => `minecraft:${l.block}`),
    ...h.lobes.map((l) => `minecraft:${l.species}`),
  ]);
  assert.ok(
    [...placed].some((st) => st.startsWith(kept)),
    `${design} grows its own form`,
  );
  assert.ok(![...placed].some((st) => st.startsWith(gone)), `${design} emits no gated-off form`);
  assert.equal([...p.grid.voxels].filter((v) => v === 0).length, 0, `${design} writes no air`);
  const nbt = decodeStructureNbt(exportStructureNbt(p));
  assert.ok(nbt.blocks.length > 0, `${design} rasterizes blocks in .nbt export`);
  assert.ok(nbt.blocks.every((b) => nbt.palette[b.state]!.Name !== 'minecraft:air'));
  assert.ok(
    nbt.palette.every((e) => !e.Name.startsWith(gone)),
    `${design} .nbt omits gated-off form`,
  );
}
// A zero count is a deterministic no-op: recompiling the gated-off design is byte-identical.
const regated = compileStructureDesignVariants(
  testStructureCatalog,
  gatedFile,
  unitsOf(gatedSource(), gatedFile),
  {},
  relPosix,
);
for (const design of ['oak_form', 'birch_form']) {
  assert.deepEqual(
    exportStructureNbt(regated.get(design)!),
    exportStructureNbt(gated.get(design)!),
    `${design} is deterministic`,
  );
}
const repeatErr = (source: string, kind: 'parse' | 'eval', expected: RegExp, what: string) =>
  assert.throws(
    () =>
      kind === 'parse'
        ? parseStructureSource(source, gatedFile)
        : compileStructureUnits(
            testStructureCatalog,
            gatedFile,
            unitsOf(source, gatedFile),
            {},
            relPosix,
          ),
    (e: unknown) =>
      e instanceof StructureInputError &&
      e.detail.file === gatedFile &&
      expected.test(`${e.detail.expected} ${e.detail.actual}`),
    what,
  );
// Literal counts 0 and 64 are the inclusive bounds; 65, -1 and 1.5 fail at parse time.
for (const literal of ['0', '64']) {
  assert.doesNotThrow(() => parseStructureSource(gatedSource(literal), gatedFile), literal);
}
for (const literal of ['65', '-1', '1.5']) {
  repeatErr(
    gatedSource(literal),
    'parse',
    new RegExp(`count 0\\.\\.64.*${literal.replace('.', '\\.')}/`),
    `literal repeat count ${literal} is rejected`,
  );
}
// Param counts are range-checked at evaluation; the error names the structure and the expression.
for (const [expr, got] of [
  ['mk - 1', '-1'],
  ['sk + 64', '65'],
] as const) {
  repeatErr(
    gatedSource(expr),
    'eval',
    new RegExp(
      `repeat count = \\(?${expr.replace('+', '\\+')}\\)? must be an integer in 0\\.\\.64, got ${got}`,
    ),
    `param repeat count ${expr} is range-checked`,
  );
}
// Gating only exempts keys the skipped ops reference; a never-referenced key still fails.
assert.throws(
  () =>
    compileStructureUnits(
      testStructureCatalog,
      gatedFile,
      unitsOf(gatedSource('sk', ' stray = stone;'), gatedFile),
      {},
      relPosix,
    ),
  (e: unknown) =>
    e instanceof StructureInputError &&
    e.detail.code === 'structure.unused-palette' &&
    /"stray"/.test(String(e.detail.actual)),
  'never-referenced palette keys still fail hygiene',
);
// The same used-reference rule covers local prefabs: one placed only inside a gated-off repeat
// (and the prefab it places in turn) counts as used, while a prefab nothing places still fails.
const prefabGatedSource = (extraPrefab = '') => `ashfox 1
structure gated_test {
  traits { tags = [tree]; } origin_y = -2; seed = 7; density = 1;
  size = (9b, 10b, 9b);
  params { sk = 1; mk = 1 - sk; }
  export design oak_form {}
  export design birch_form { sk = 0; }
  palette { oak = oak_log; birch = birch_log; birch_leaf = birch_leaves; }
  prefab birch_crown { canopy { at = (4b, 5b, 4b); radii = (3, 2, 3); block = birch_leaf; density = 90; } }
  prefab birch_stem {
    limb { from = (4b, -2b, 4b); to = (4b, 5b, 4b); radius = 0.3; end_radius = 0.14; block = birch; }
    place birch_crown { at = (0b, 0b, 0b); rotate = 0; }
  }${extraPrefab}
  repeat { axis = y; count = sk;
    limb { from = (4b, -2b, 4b); to = (4b, 6b, 4b); radius = 0.34; end_radius = 0.16; block = oak; }
  }
  repeat { axis = y; count = mk; place birch_stem { at = (0b, 0b, 0b); rotate = 0; } }
}`;
const prefabGated = compileStructureDesignVariants(
  testStructureCatalog,
  gatedFile,
  unitsOf(prefabGatedSource(), gatedFile),
  {},
  relPosix,
);
for (const [design, gone] of [
  ['oak_form', 'minecraft:birch'],
  ['birch_form', 'minecraft:oak'],
] as const) {
  const p = prefabGated.get(design)!;
  const h = p.grid.treeHierarchy!;
  const placed = [
    ...h.limbs.map((l) => `minecraft:${l.block}`),
    ...h.lobes.map((l) => `minecraft:${l.species}`),
  ];
  assert.ok(placed.length > 0, `${design} with a gated prefab compiles and grows`);
  assert.ok(!placed.some((st) => st.startsWith(gone)), `${design} skips its gated-off prefab`);
}
assert.throws(
  () =>
    compileStructureUnits(
      testStructureCatalog,
      gatedFile,
      unitsOf(
        prefabGatedSource('\n  prefab stray_stump { set { at = (4b, 0b, 4b); block = oak; } }'),
        gatedFile,
      ),
      {},
      relPosix,
    ),
  (e: unknown) =>
    e instanceof StructureInputError &&
    e.detail.code === 'structure.unused-prefab' &&
    /"stray_stump"/.test(String(e.detail.actual)),
  'never-placed prefabs still fail unused-prefab hygiene',
);

const staticRoot = `ashfox 1
structure gated_test {
  import "lamp.ashfox" as lamp;
  import "parts.ashfox" as parts;
  size = (9b, 9b, 9b);
  palette {
    light = asset(lamp, lantern);
    brick = bricks; pane = glass;
    base = stone; shared = oak_planks;
  }
  place parts.live { at = (0b, 0b, 0b); rotate = 0; }
  repeat { axis = x; count = 0;
    set { at = (1b, 2b, 3b); block = light; }
    roof { style = gable; from = (1b, 1b, 1b); to = (7b, 7b, 7b);
      stair = base; ridge = base;
      chimney { block = brick; }
      dormer { wall = north; size = (1, 2); window = pane; }
    }
  }
}`;
const staticParts = `ashfox 1
module parts {
  export prefab live { set { at = (0b, 0b, 0b); block = base; } }
  export prefab off { place helper { at = (0b, 0b, 0b); rotate = 0; } }
  export prefab helper {
    set { at = (1b, 0b, 0b); block = shared; }
    place off { at = (0b, 0b, 0b); rotate = 0; }
  }
}`;
const compileStatic = (root = staticRoot, parts = staticParts) => {
  const units = unitsOf(root, gatedFile);
  // The text grammar requires exports. The compiler also accepts units with private helpers.
  const moduleUnit = parseStructureSource(parts, 'parts.ashfox');
  units.set('parts.ashfox', {
    ...moduleUnit,
    prefabs: moduleUnit.prefabs.map((p) => ({ ...p, exported: p.id === 'live' || p.id === 'off' })),
  });
  return compileStructureUnits(testStructureCatalog, gatedFile, units, {}, relPosix);
};
assert.equal(decodeStructureNbt(exportStructureNbt(compileStatic())).blocks.length, 1);
for (const [root, parts, code] of [
  [
    staticRoot.replace('import "lamp', 'import "unused.ashfox" as unused; import "lamp'),
    staticParts,
    'structure.unused-import',
  ],
  [
    staticRoot.replace('palette {', 'palette { unused = stone;'),
    staticParts,
    'structure.unused-palette',
  ],
  [
    staticRoot,
    staticParts.replace(
      'prefab helper',
      'prefab unused { set { at = (0b, 0b, 0b); block = base; } } export prefab helper',
    ),
    'structure.unused-prefab',
  ],
] as const) {
  assert.throws(
    () => compileStatic(root, parts),
    (e: unknown) =>
      e instanceof StructureInputError &&
      e.detail.code === code &&
      String(e.detail.actual).includes('unused'),
  );
}
