import { literal } from '../support/blocks';
import { cell } from '../support/blocks';
import { testSurfaceCatalog } from '../support/look';
import { testStructureCatalog } from '../support/look';
import { publishReadonly } from '../../src/readonlyBuffer';
import assert from 'node:assert/strict';
import type { StructureGrid } from '../../src/compiler/structure/contract';
import type {
  InteriorRoomInput,
  SubVoxelBoxIR,
} from '../../src/compiler/structure/interior/contract';

import { generateTranslucentWindowPanes } from '../../src/compiler/structure/interior/sunShaft';
import type { TranslucentWindowPane } from '../../src/compiler/structure/interior/types';
import { buildWindowCoverage } from '../../src/compiler/structure/interior/windowCoverage';
import { buildStructureBakedMesh } from '../../src/compiler/structure/mesh/greedyMesh';
import type { CardinalFacing } from '../../src/project/structure/contract';
import { compileStructureUnits, parseStructureSource } from '../../src/index';

const path = 'window_coverage.ashfox';
const source = `ashfox 1 structure window_coverage {
  size = (9b, 6b, 8b);
  floor ground { y = 0b; height = 5b;
    room hall { from = (1b, 1b); size = (6b, 6b); kind = living;
      interior { dna { arch = rustic; } }
    }
  }
}`;
const built = compileStructureUnits(
  testStructureCatalog,
  path,
  new Map([[path, parseStructureSource(source, path)]]),
  {},
  (_owner, specifier) => specifier,
);
const room = built.grid.interiors?.[0];
assert.ok(room);

const [w, , d] = built.grid.size;
const cutawayY = 4;
const voxelIndex = (x: number, y: number, z: number): number => (y * d + z) * w + x;

const first: SubVoxelBoxIR = {
  id: 'first',
  from_16: [-3, 16, 32],
  to_16: [64.005, 64, 48],
  layer: 'translucent',
  collides: false,
  contactShade: false,
  lightSource: false,
  tile_id: 'glass',
};
const second: SubVoxelBoxIR = {
  ...first,
  id: 'second',
  from_16: [33, 32, 17],
  to_16: [48, 80, 80],
};

let paneReads = 0;
const makePanes = (box: SubVoxelBoxIR, count: number): readonly TranslucentWindowPane[] =>
  Array.from({ length: count }, (_, i) => ({
    id: `${box.id}_${i}`,
    opening_id: box.id,
    double_sided: true,
    alpha: 0.28,
    color: '#9ad6eb',
    get box() {
      paneReads += 1;
      return box;
    },
  }));

for (const panesPerRoom of [8, 64]) {
  const interiors = [first, second].map((box) => ({
    ...room,
    room_id: box.id,
    ir: { ...room.ir, room_id: box.id, boxes: [box] },
    window_panes: makePanes(box, panesPerRoom),
  }));
  const voxels = new Int32Array(built.grid.voxels.length);
  const grid: StructureGrid = {
    ...built.grid,
    states: ['minecraft:air', 'minecraft:glass_pane', 'minecraft:iron_bars', 'minecraft:glass'].map(
      cell,
    ),
    rooms: [],
    interiors,
    voxels: publishReadonly(voxels),
  };

  paneReads = 0;
  const coverage = buildWindowCoverage(grid, cutawayY);
  assert.ok(coverage);
  assert.equal(coverage.length, w * cutawayY * d);
  for (let y = 0; y < cutawayY; y += 1) {
    for (let z = 0; z < d; z += 1) {
      for (let x = 0; x < w; x += 1) {
        const inFirst = x < 4 && y >= 1 && z === 2;
        const inSecond = x === 2 && y >= 2 && z >= 1 && z < 5;
        assert.equal(coverage[voxelIndex(x, y, z)], Number(inFirst || inSecond), `${x},${y},${z}`);
      }
    }
  }
  assert.equal(paneReads, 2 * panesPerRoom);

  const covered = [voxelIndex(0, 1, 2), voxelIndex(2, 3, 2)];
  for (const index of covered) voxels[index] = 1;
  for (let x = 0; x < w; x += 1) voxels[voxelIndex(x, 1, 6)] = 1;
  voxels[voxelIndex(4, 1, 2)] = 1; // Just beyond the first pane's upper X bound.
  voxels[voxelIndex(7, 4, 6)] = 1; // Above the cutaway.
  voxels[voxelIndex(2, 2, 4)] = 2; // Bars and full glass stay even inside a pane box.
  voxels[voxelIndex(0, 3, 2)] = 3;

  paneReads = 0;
  const actual = buildStructureBakedMesh(
    testSurfaceCatalog,
    grid,
    built.lighting,
    {},
    { cutawayY },
  );
  assert.equal(paneReads, 2 * panesPerRoom, 'A mesh build reads each pane once');
  const expectedVoxels = voxels.slice();
  for (const index of covered) expectedVoxels[index] = 0;
  const expected = buildStructureBakedMesh(
    testSurfaceCatalog,
    {
      ...grid,
      interiors: interiors.map((interior) => ({ ...interior, window_panes: [] })),
      voxels: publishReadonly(expectedVoxels),
    },
    built.lighting,
    {},
    { cutawayY },
  );
  assert.deepEqual(actual, expected);
}

const OPPOSITE_WALL: Readonly<Record<CardinalFacing, CardinalFacing>> = {
  north: 'south',
  south: 'north',
  east: 'west',
  west: 'east',
};

const OUTWARD_STEP: Readonly<Record<CardinalFacing, readonly [number, number]>> = {
  north: [0, -1],
  south: [0, 1],
  east: [1, 0],
  west: [-1, 0],
};

const boxIntersectsCell = (box: SubVoxelBoxIR, x: number, y: number, z: number): boolean =>
  box.from_16[0] < (x + 1) * 16 &&
  box.to_16[0] > x * 16 &&
  box.from_16[1] < (y + 1) * 16 &&
  box.to_16[1] > y * 16 &&
  box.from_16[2] < (z + 1) * 16 &&
  box.to_16[2] > z * 16;

const compileBayFixture = (
  wall: CardinalFacing,
  width: number,
  material = 'minecraft:glass_pane',
  edits = '',
) => {
  const flatWall = OPPOSITE_WALL[wall];
  const src = `ashfox 1 structure bay_glazing_${wall}_${width} {
    size = (13b, 6b, 13b);
    palette {
      stone = stone_bricks;
      plank = oak_planks;
      glass = ${material.slice('minecraft:'.length)};
    }
    floor ground { y = 0b; height = 5b;
      room hall {
        from = (2b, 2b); size = (8b, 8b); kind = living;
        floor = plank; wall = stone; ceiling = plank;
        interior { dna { arch = rustic; } }
      }
      facade hall.${wall} {
        bay_window { at = center; width = ${width}b; height = 2b; y_offset = 1b; glass = glass; stained_glass_color = "#ffb347"; }
      }
      facade hall.${flatWall} {
        window { at = center; width = 2b; height = 2b; y_offset = 1b; }
      }
    }
    ${edits}
  }`;
  const fixturePath = `bay_${wall}_${width}.ashfox`;
  return compileStructureUnits(
    testStructureCatalog,
    fixturePath,
    new Map([[fixturePath, parseStructureSource(src, fixturePath)]]),
    {},
    (_owner, specifier) => specifier,
  );
};

const assertBayCellsCovered = (
  grid: StructureGrid,
  cov: ArrayLike<number>,
  wall: CardinalFacing,
  width: number,
  bayOp: InteriorRoomInput['openings'][number],
  frontPane: TranslucentWindowPane,
  sidePanes: readonly TranslucentWindowPane[],
  irBoxes: readonly SubVoxelBoxIR[],
): void => {
  const [gw, , gd] = grid.size;
  const idxOf = (x: number, y: number, z: number): number => (y * gd + z) * gw + x;
  const [ox, oz] = OUTWARD_STEP[wall];
  const alongX = wall === 'north' || wall === 'south';

  for (let u = 0; u < width; u += 1) {
    const wx = alongX ? bayOp.from[0] + u : bayOp.from[0];
    const wz = alongX ? bayOp.from[2] : bayOp.from[2] + u;
    const isSide = u === 0 || u === width - 1;
    for (let y = bayOp.from[1]; y <= bayOp.to[1]; y += 1) {
      const frontIdx = idxOf(wx + ox, y, wz + oz);
      assert.ok(literal(grid.states[grid.voxels[frontIdx]!]!)?.startsWith('minecraft:glass_pane'));
      assert.equal(cov[frontIdx], 1, `${wall} front covered`);
      assert.ok(boxIntersectsCell(frontPane.box, wx + ox, y, wz + oz));

      const mouthIdx = idxOf(wx, y, wz);
      if (isSide) {
        assert.ok(
          literal(grid.states[grid.voxels[mouthIdx]!]!)?.startsWith('minecraft:glass_pane'),
        );
        assert.equal(cov[mouthIdx], 1, `${wall} side covered`);
        assert.ok(sidePanes.some((p) => boxIntersectsCell(p.box, wx, y, wz)));
      } else {
        assert.equal(grid.voxels[mouthIdx], 0, `${wall} bay mouth stays carved air`);
        assert.equal(cov[mouthIdx], 0, `${wall} bay mouth uncovered`);
        assert.ok(
          !irBoxes.some((b) => b.layer === 'translucent' && boxIntersectsCell(b, wx, y, wz)),
          `${wall} bay mouth has no translucent throat plane`,
        );
      }
    }
  }
};

const assertMeshesEqual = (
  a: ReturnType<typeof buildStructureBakedMesh>,
  b: ReturnType<typeof buildStructureBakedMesh>,
  label: string,
): void => {
  assert.equal(a.batches.length, b.batches.length, `${label} batch count`);
  for (let i = 0; i < a.batches.length; i += 1) {
    const ba = a.batches[i]!;
    const bb = b.batches[i]!;
    assert.equal(ba.layer, bb.layer, `${label} batch ${i} layer`);
    assert.equal(ba.textureId, bb.textureId, `${label} batch ${i} textureId`);
    assert.equal(
      ba.positions.length,
      bb.positions.length,
      `${label} ${ba.layer}:${ba.textureId} pos`,
    );
    assert.equal(ba.indices.length, bb.indices.length, `${label} ${ba.layer}:${ba.textureId} idx`);
    for (let j = 0; j < ba.positions.length; j += 1) {
      assert.equal(
        ba.positions[j],
        bb.positions[j],
        `${label} ${ba.layer}:${ba.textureId} pos[${j}]`,
      );
    }
  }
};

const totalIndexCount = (mesh: ReturnType<typeof buildStructureBakedMesh>): number =>
  mesh.batches.reduce((sum, b) => sum + b.indices.length, 0);

const assertMeshSuppressionParity = (
  res: ReturnType<typeof compileBayFixture>,
  wall: CardinalFacing,
  bayOpId: string,
): void => {
  const { grid } = res;
  const [gw, gh, gd] = grid.size;
  const fullGridPane: TranslucentWindowPane = {
    id: 'full_grid_cov',
    opening_id: 'full_grid_cov',
    double_sided: true,
    alpha: 0.28,
    color: '#9ad6eb',
    box: {
      id: 'full_grid_cov_box',
      from_16: [0, 0, 0],
      to_16: [gw * 16, gh * 16, gd * 16],
      layer: 'translucent',
      collides: false,
      contactShade: false,
      lightSource: false,
      tile_id: 'glass',
    },
  };
  const actualMesh = buildStructureBakedMesh(testSurfaceCatalog, grid, res.lighting, {});
  const allCoveredMesh = buildStructureBakedMesh(
    testSurfaceCatalog,
    {
      ...grid,
      interiors: grid.interiors!.map((r, i) => ({
        ...r,
        window_panes: i === 0 ? [fullGridPane] : [],
      })),
    },
    res.lighting,
    {},
  );
  assertMeshesEqual(actualMesh, allCoveredMesh, `${wall} mesh suppression parity`);

  const onlyFlatMesh = buildStructureBakedMesh(
    testSurfaceCatalog,
    {
      ...grid,
      interiors: grid.interiors!.map((r) => ({
        ...r,
        window_panes: r.window_panes.filter((p) => p.opening_id !== bayOpId),
      })),
    },
    res.lighting,
    {},
  );
  const uncoveredMesh = buildStructureBakedMesh(
    testSurfaceCatalog,
    { ...grid, interiors: grid.interiors!.map((r) => ({ ...r, window_panes: [] })) },
    res.lighting,
    {},
  );
  assert.ok(
    totalIndexCount(onlyFlatMesh) > totalIndexCount(actualMesh),
    `${wall} bay panes suppress realized bay glass voxels`,
  );
  assert.ok(
    totalIndexCount(uncoveredMesh) > totalIndexCount(onlyFlatMesh),
    `${wall} flat pane suppresses flat window glass voxels`,
  );
};

const assertSpanCovered = (
  grid: StructureGrid,
  cov: ArrayLike<number>,
  op: InteriorRoomInput['openings'][number],
  label: string,
): void => {
  const [gw, , gd] = grid.size;
  const [x0, y0, z0] = op.from;
  const [x1, y1, z1] = op.to;
  for (let x = x0; x <= x1; x += 1) {
    for (let z = z0; z <= z1; z += 1) {
      for (let y = y0; y <= y1; y += 1) {
        assert.equal(cov[(y * gd + z) * gw + x], 1, label);
      }
    }
  }
};

const assertCornerJoin = (
  wall: CardinalFacing,
  front: SubVoxelBoxIR,
  side: SubVoxelBoxIR,
): void => {
  const [ox, oz] = OUTWARD_STEP[wall];
  const axis = ox === 0 ? 2 : 0;
  const tangent = axis === 0 ? 2 : 0;
  const positive = ox + oz > 0;
  assert.equal(
    positive ? side.to_16[axis] : side.from_16[axis],
    positive ? front.from_16[axis] : front.to_16[axis],
    `${wall} corner meets front face`,
  );
  assert.ok(
    front.from_16[tangent] <= side.from_16[tangent] && front.to_16[tangent] >= side.to_16[tangent],
    `${wall} corner spans the side pane thickness`,
  );
  assert.ok(front.from_16[1] <= side.from_16[1] && front.to_16[1] >= side.to_16[1]);
};

const assertBayAndFlatGlazing = (wall: CardinalFacing, width: number): void => {
  const res = compileBayFixture(wall, width);
  const { grid } = res;
  const hall = grid.interiors?.[0];
  assert.ok(hall, `missing interior for ${wall}`);
  const bayOp = hall.input.openings.find((o) => o.kind === 'bay_window');
  const flatOp = hall.input.openings.find((o) => o.kind === 'window');
  assert.ok(bayOp && flatOp, `missing openings for ${wall}`);

  const bayPanes = hall.window_panes.filter((p) => p.opening_id === bayOp.id);
  const flatPanes = hall.window_panes.filter((p) => p.opening_id === flatOp.id);
  assert.equal(bayPanes.length, 3, `${wall} bay emits 1 front + 2 side panes`);
  assert.equal(flatPanes.length, 1, `${wall} flat control emits 1 pane`);
  assert.equal(flatPanes[0]!.id, `${hall.room_id}_pane_${flatOp.id}`);

  const frontPane = bayPanes.find((p) => p.role === 'front');
  const sidePanes = bayPanes.filter((p) => p.role === 'side');
  assert.ok(frontPane && sidePanes.length === 2, `${wall} bay roles`);
  for (const side of sidePanes) assertCornerJoin(wall, frontPane.box, side.box);
  for (const pane of bayPanes) {
    assert.equal(pane.color, '#ffb347');
    assert.equal(pane.alpha, 0.48);
    assert.equal(pane.box.tile_id, 'stained_glass');
  }

  const cov = buildWindowCoverage(grid, grid.size[1]);
  assert.ok(cov, `missing coverage for ${wall}`);
  assertBayCellsCovered(grid, cov, wall, width, bayOp, frontPane, sidePanes, hall.ir.boxes);
  assertSpanCovered(grid, cov, flatOp, `${wall} flat control covered`);
  assertMeshSuppressionParity(res, wall, bayOp.id);
};

for (const wall of ['north', 'south', 'east', 'west'] as const) {
  assertBayAndFlatGlazing(wall, 3);
}
assertBayAndFlatGlazing('south', 4);

const assertEditedBayGlazing = (material: string, edits: string): void => {
  const { grid } = compileBayFixture('south', 3, material, edits);
  const hall = grid.interiors?.[0];
  const bay = hall?.input.openings.find((op) => op.kind === 'bay_window');
  assert.ok(hall && bay);
  const [w, h, d] = grid.size;
  const coverage = buildWindowCoverage(grid, h);
  assert.ok(coverage, 'the flat control still has replacement geometry');
  const bayPanes = hall.window_panes.filter((pane) => pane.opening_id === bay.id);
  const [minX, minY, wallZ] = bay.from;
  const [maxX, maxY] = bay.to;
  const frontZ = wallZ + 1;
  for (let y = minY; y <= maxY; y += 1) {
    for (let x = minX; x <= maxX; x += 1) {
      const index = (y * d + frontZ) * w + x;
      const carved: boolean = edits.length > 0 && y === minY && x < maxX;
      const expected = carved ? 'minecraft:air' : material;
      const covered = !carved && material === 'minecraft:glass_pane';
      assert.equal(literal(grid.states[grid.voxels[index]!]!).split('[')[0], expected);
      assert.equal(coverage[index], Number(covered), `front coverage at ${x},${y}`);
      assert.equal(
        bayPanes.some(({ box }) => boxIntersectsCell(box, x, y, frontZ)),
        covered,
        `front pane geometry at ${x},${y}`,
      );
    }
  }
  if (!edits) assert.deepEqual(bayPanes, [], 'full glass keeps only its native geometry');
};

assertEditedBayGlazing(
  'minecraft:glass_pane',
  'carve { from = (4b, 2b, 10b); to = (5b, 2b, 10b); }',
);
assertEditedBayGlazing('minecraft:glass', '');

const syntheticRoom: InteriorRoomInput = {
  ...room.input,
  room_id: 'synthetic',
  openings: [
    { id: 'bay_no_glazing', kind: 'bay_window', wall: 'south', from: [2, 2, 7], to: [4, 3, 7] },
    { id: 'flat_no_glazing', kind: 'window', wall: 'north', from: [2, 2, 0], to: [3, 3, 0] },
  ],
};
const syntheticPanes = generateTranslucentWindowPanes(syntheticRoom);
assert.equal(syntheticPanes.length, 1);
assert.equal(syntheticPanes[0]!.opening_id, 'flat_no_glazing');
assert.equal(syntheticPanes[0]!.id, 'synthetic_pane_flat_no_glazing');
