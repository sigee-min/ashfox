import { literal } from '../support/blocks';
import { testStructureCatalog } from '../support/look';
import assert from 'node:assert/strict';
import { publishReadonly } from '../../src/readonlyBuffer';
import { resolveWorldStructures } from '../../src/compiler/directory/world';
import { buildingAt, isUnbuiltGround } from '../../src/compiler/world/village/shell';
import { storefront } from '../support/district';
import { compileWithStdLook } from '../support/look';
import type { WorldCompiledPlacement, WorldStructureRef } from '../../src/compiler/world/contract';
import {
  isPointInPlacement,
  placementCorners,
  placementWorldPoint,
} from '../../src/compiler/world/footprint';
import { PlacementResolver } from '../../src/compiler/world/placement';
import { gridWorldCoord } from '../../src/compiler/world/noise';
import {
  buildBuildingMask,
  sealPlacementPads,
  sealAndMeasureRoads,
} from '../../src/compiler/world/village/padSeal';
import { collectMergedCaveAndBasementIntervals } from '../../src/export/targets/gltf/world/worldSubCuts';
import { parseWorldSource } from '../../src/project/world';
import {
  testWorldStructures,
  testWorldKits,
  testWorldTrees,
  VILLAGE_TREE_IMPORTS,
} from '../support/world';

const sites = [
  ['east', 90, 0, 0.5, -23.5],
  ['north', 180, 0, 24.5, 0.5],
  ['west', 270, 3, 0.5, 24.5],
] as const;
const source = parseWorldSource(
  `ashfox 1
world reedbank {
  import "./quillery.ashfox" as quillery;
  import "./cellar.ashfox" as cellar;
  terrain { size = 128u; chunk_size = 64u; sea_level = 0; seed = 21; hydrology { rivers = 0; lakes = false; } }
  region valley { landform = continent; at = (0, 0); radius = 80; elevation = 46; climate = temperate; }
  settlement fen {
    at = (0, 0); radius = 45; center = none; infill = false; dressing = low;
    flatten { elevation = 46; }
    buildings {
      ${sites.map(([face, , depth, x, z]) => `use wing_${face} : ${depth ? 'cellar' : 'quillery'} { offset = (${x}, 0, ${z}); facing = ${face}; }`).join('\n')}
    }
  }
}`,
  'reedbank.ashfox',
);
const structures = new Map(testWorldStructures(source, { quillery: [9, 8, 7] }));
structures.set('cellar', {
  id: 'cellar',
  size: [9, 8, 7],
  subterraneanVolumes: [{ id: 'basement', min: [-4, -3, -3], max: [4, 0, 3] }],
});
const world = compileWithStdLook(source, { file: 'reedbank.ashfox', structures });
const settlement = world.settlements[0]!;
const hf = world.heightfield;
const { gridSize, size, cellSize } = hf;
const grid = (coord: number) => (coord + size / 2) / cellSize;

const assertPad = (p: WorldCompiledPlacement, field = hf.heights): void => {
  let interior = 0;
  for (let z = 0; z < gridSize; z++) {
    for (let x = 0; x < gridSize; x++) {
      if (
        !isPointInPlacement(
          p,
          gridWorldCoord(x, gridSize, size),
          gridWorldCoord(z, gridSize, size),
          0.2,
        )
      )
        continue;
      assert.equal(field[z * gridSize + x], p.padElevation, p.alias);
      interior++;
    }
  }
  assert.ok(interior > 0);
  assert.ok(p.doorThreshold);
  for (const point of [...placementCorners(p), p.doorThreshold]) {
    const [x, z] = point;
    const vertices = (v: number) => {
      const g = grid(v);
      return [Math.floor(g), point === p.doorThreshold ? Math.floor(g) + 1 : Math.ceil(g)];
    };
    for (const gx of vertices(x)) {
      for (const gz of vertices(z)) {
        assert.equal(field[gz * gridSize + gx], p.padElevation, p.alias);
      }
    }
  }
};

for (const [face, degrees, depth] of sites) {
  const p = settlement.placements.find((entry) => entry.alias === `wing_${face}`)!;
  const [x, y, z] = p.position;
  assert.equal(p.facingDeg, degrees);
  assert.equal(p.padElevation, 46);
  assert.equal(y, p.padElevation);
  assertPad(p);
  for (const offset of [-3, 3]) {
    const detached = { ...p, position: [x, y + offset, z] as const };
    assert.match(
      new PlacementResolver(hf).reserveStructure(
        detached,
        structures.get(p.structure),
        p.padElevation,
      )!,
      /detached building pad/,
    );
  }
  const plinth = settlement.village?.plinths.find((entry) => entry.alias === p.alias);
  assert.equal(plinth?.topY, p.padElevation);
  const columns = world.z3Civil!.foundations.filter((c) => c.ownerId === `fen.${p.alias}`);
  assert.ok(columns.length > 0);
  for (const c of columns) assert.equal(c.maxY + 1, p.padElevation);
  assert.equal(plinth?.basementFloorY, depth ? y - depth : undefined);
  assert.deepEqual(
    collectMergedCaveAndBasementIntervals(world, x, z),
    depth ? [[y - depth, p.padElevation]] : [],
  );
}

const heights = new Float32Array(hf.heights.length).fill(35);
const riverMask = new Float32Array(heights.length);
const waterLevel = new Float32Array(heights.length);
const [cx, , cz] = settlement.placements[0]!.position;
const center = Math.round(grid(cz)) * gridSize + Math.round(grid(cx));
const env = {
  ...hf,
  heights,
  baseHeights: heights.slice(),
  riverMask,
  waterLevel,
  lockedPads: new Uint8Array(heights.length),
};
sealPlacementPads({ entries: settlement.placements.map((placement) => ({ placement })) }, env);
for (const p of settlement.placements) assertPad(p, heights);

heights.fill(35);
riverMask[center] = 1;
waterLevel[center + 1] = 36;
sealAndMeasureRoads([{ ...settlement, village: undefined }], { ...env, caves: [] }, [], []);
assert.equal(heights[center], 35);
assert.equal(heights[center + 1], 35);
assert.equal(heights[center - 1], 46);

const file = 'worlds/facade.ashfox';
const shopSites = [
  ['south', -23.5, 0],
  ['east', 0, -23.5],
  ['north', 24.5, 0],
  ['west', 0, 24.5],
] as const;
const compileShops = (modern: boolean) => {
  const unit = parseWorldSource(
    `ashfox 1
world facade {
 ${VILLAGE_TREE_IMPORTS}
 import "../structures/store.ashfox" as store;
 terrain { size = 128u; chunk_size = 64u; sea_level = 0; seed = 21; hydrology { rivers = 0; lakes = false; } }
 region plain { landform = continent; at = (0, 0); radius = 80; elevation = 46; climate = temperate; }
 settlement shops {
   at = (0, 0); radius = 45; center = none; infill = false; dressing = medium;
   ${modern ? 'tier = metropolis; plan = grid; palette = concrete_glass;' : ''}
   flatten { elevation = 46; }
   buildings {
    ${shopSites.map(([face, x, z]) => `use shop_${face} : store { offset = (${x}, 0, ${z}); facing = ${face}; }`).join('\n')}
   }
 }
}`,
    file,
  );
  const { structures } = resolveWorldStructures(
    testStructureCatalog,
    { ...unit, entryImports: unit.entryImports.filter((i) => i.alias === 'store') },
    file,
    storefront,
  );
  return compileWithStdLook(unit, {
    file,
    trees: testWorldTrees(unit),
    structures: new Map([...testWorldKits(), ...structures]),
  });
};

const checkWall = (base: WorldCompiledPlacement, ref: WorldStructureRef) => {
  if (!ref.grid) throw new Error('Missing structure grid');
  const grid = ref.grid;
  const [w, h, d] = grid.size;
  const voxels = new Int32Array(w * h * d);
  const cell = (layer: number) => (layer * d + d - 1) * w + 1;
  voxels[cell(0)] = grid.states.map(literal).indexOf('minecraft:stone_bricks');
  voxels[cell(3)] = grid.states
    .map(literal)
    .findIndex((state) => state.startsWith('minecraft:glass_pane'));
  const structureRef = { ...ref, grid: { ...grid, originY: -2, voxels: publishReadonly(voxels) } };
  for (const offset of [-3, 0, 3]) {
    const [cx, , cz] = base.position;
    const placement = { ...base, position: [cx, base.padElevation + offset, cz] as const };
    const [x, y, z] = placementWorldPoint(placement, [1.5 - w / 2, 0, d / 2 - 0.5]);
    const entry = { placement, structureRef };
    assert.equal(buildingAt(entry, x, y - 1.5, z), 'solid');
    assert.equal(buildingAt(entry, x, y + 0.99, z), 'open');
    assert.equal(buildingAt(entry, x, y + 1, z), 'fragile');
    assert.equal(isUnbuiltGround(entry, [x, z]), offset === -3);
    const box: Parameters<typeof buildingAt>[0] = {
      placement,
      structureRef: { id: ref.id, size: ref.size },
    };
    assert.equal(buildingAt(box, x, y - 0.1, z), 'open');
    assert.equal(buildingAt(box, x, y, z), 'solid');
  }
};

import { evaluateWorldAudit } from '../../src/audit/world/evaluate';
import { groundGeometry } from '../../src/compiler/world/placementFacts';
import type { WorldProduct, WorldVillageProp } from '../../src/compiler/world/contract';

const placementGate = (product: WorldProduct) =>
  evaluateWorldAudit(product).hardGates.find((g) => g.id === 'block_placement')!;

const checkContact = (template: NonNullable<WorldStructureRef['grid']>) => {
  const size = [9, 8, 7] as const;
  const cells = new Int32Array(9 * 8 * 7);
  cells[9 * 7] = 1;
  const grid = { ...template, size, originY: 0, voxels: publishReadonly(cells) };
  const raised = { id: 'quillery', size, emissiveAliases: {}, grid };
  const catalog = new Map(structures);
  catalog.set('quillery', raised);
  const compile = () =>
    compileWithStdLook(source, { file: 'reedbank.ashfox', structures: catalog });
  assert.throws(compile, /wing_east cell .*no solid contact/);
  const audit = placementGate({ ...world, structures: { ...world.structures, quillery: raised } });
  assert.equal(audit.passed, false);
  assert.match(audit.message, /wing_east cell .*no solid contact/);
  const basement = new Int32Array(cells);
  basement[0] = 1;
  catalog.set('quillery', {
    ...raised,
    grid: { ...grid, originY: -1, voxels: publishReadonly(basement) },
  });
  assert.equal(placementGate(compile()).passed, true);
};

{
  const resolver = new PlacementResolver(hf);
  const asset = 'modern_bollard';
  const shape = groundGeometry(world.fixtures, asset, 1);
  const prop = (id: string, x: number) => ({
    id,
    asset,
    kind: 'bollard',
    scale: 1,
    ...resolver.ground([x, 0.5], 0, shape),
  });
  const first = prop('first', 0.5);
  const adjacent = prop('adjacent', 1.5);
  const audit = (p: WorldVillageProp) =>
    placementGate({
      ...world,
      settlements: [{ ...settlement, village: { ...settlement.village!, props: [p, adjacent] } }],
    });
  assert.equal(audit(first).passed, true);
  const stretched = audit({ ...first, stretchX: 8 });
  assert.equal(stretched.passed, false);
  assert.match(stretched.message, /first cell .*unsupported ground transform/);
}

for (const modern of [false, true]) {
  const world = compileShops(modern);
  const s = world.settlements[0]!;
  assert.equal(s.placements.length, 4);
  if (!modern) checkContact(world.structures![s.placements[0]!.structure]!.grid!);

  for (const p of s.placements) {
    if (!modern) checkWall(p, world.structures![p.structure]!);
    const props = s.village!.props;
    const height = (prefix: string) => props.find((q) => q.id === prefix + p.alias)?.position[1];
    const y = p.position[1];
    if (modern) {
      assert.equal(height('shop_awning_'), y);
      const [bottom] = world.fixtures.neon_sign_horizontal.mountHeightM!;
      assert.equal(height('neon_horiz_')! + bottom, y + 4, 'sign clears the projecting lintel');
      assert.equal(height('neon_vert_'), y);
      assert.equal(height('cafe_table_'), p.padElevation);
    } else {
      assert.equal(height('shop_sign_'), y);
      assert.equal(props.find((q) => q.id === 'lantern_eave_' + p.alias + '_1')?.position[1], y);
    }
  }
}

// Compare the union against an independent full-grid raster, including fractional corner vertices.
const checkUnion = (n: number) => {
  const edge = (n - 1) / 2;
  const pads = [
    [-edge, edge - 1, 0],
    [edge - 1, -edge, 90],
    [0.25, -0.5, 180],
    [1.25, 0.5, 270],
  ] as const;
  const boxes = pads.map(([x, z, facingDeg]): WorldCompiledPlacement => ({
    ...settlement.placements[0]!,
    position: [x, 46, z],
    facingDeg,
    footprint: [5.6, 3.6],
  }));
  const expected = new Uint8Array(n * n);
  for (const box of boxes) {
    for (let z = 0; z < n; z++) {
      for (let x = 0; x < n; x++) {
        if (isPointInPlacement(box, x - edge, z - edge, 0.2)) expected[z * n + x] = 1;
      }
    }
    for (const [cx, cz] of placementCorners(box)) {
      for (const x of [Math.floor(cx + edge), Math.ceil(cx + edge)]) {
        for (const z of [Math.floor(cz + edge), Math.ceil(cz + edge)]) {
          if (x >= 0 && x < n && z >= 0 && z < n) expected[z * n + x] = 1;
        }
      }
    }
  }
  let reads = 0;
  const villages = boxes.map((box) => ({
    entries: [
      {
        placement: {
          ...box,
          get facingDeg() {
            reads++;
            return box.facingDeg;
          },
        },
      },
    ],
  }));
  const mask = buildBuildingMask(villages, { gridSize: n, size: n - 1, cellSize: 1 });
  const actual = new Uint8Array(n * n);
  for (const key of Object.keys(mask)) actual[Number(key)] = mask[Number(key)]!;
  assert.deepEqual(actual, expected);
  assert.equal(
    Object.keys(mask).length,
    expected.reduce((sum, cell) => sum + cell, 0),
  );
  assert.ok(reads > 0 && reads < boxes.length * 80, `bounded placement checks: ${reads}`);
  return reads;
};
assert.equal(checkUnion(65), checkUnion(1025), 'world area does not affect pad visits');
