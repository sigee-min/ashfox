import { testStructureCatalog } from '../support/look';
import { cell } from '../support/blocks';
import assert from 'node:assert/strict';
import type { StructureGrid } from '../../src/compiler/structure/contract';
import {
  SUBVOXEL_UNITS_PER_BLOCK,
  type SubVoxelBoxIR,
} from '../../src/compiler/structure/interior/contract';
import {
  buildInteriorOcclusionCtx,
  indexOpaqueBoxFaces,
  isSubQuadOccluded,
  type RoomMeshCtx,
} from '../../src/compiler/structure/interior/meshOcclusion';
import { resolveShellTiles } from '../../src/compiler/structure/interior/shell';
import { emitFloorPattern } from '../../src/compiler/structure/interior/shellFloor';
import { publishReadonly } from '../../src/readonlyBuffer';

const U = SUBVOXEL_UNITS_PER_BLOCK;
const grid: StructureGrid = {
  id: 'face_neighbors',
  trim: testStructureCatalog.trim,
  dataVersion: 3955,
  density: 1,
  seed: 1,
  size: [4, 6, 4],
  states: ['minecraft:air'].map(cell),
  voxels: publishReadonly(new Int32Array(96)),
  customTags: new Array(96).fill(null),
  customPlacements: [],
  rooms: [],
  floors: [],
  openings: [],
  sockets: [],
  hasRoofTrim: false,
  roofCount: 0,
  dormerCount: 0,
  chimneyCount: 0,
  semanticStats: {
    roomCount: 0,
    facadeCount: 0,
    stairCount: 0,
    weatheringCount: 0,
    rawSetCount: 0,
  },
};

const roomCtx = (boxes: readonly SubVoxelBoxIR[], maxY = 6): RoomMeshCtx => ({
  occ: buildInteriorOcclusionCtx(grid, maxY),
  hw: 2,
  hd: 2,
  maxY,
  floorY: U,
  faceNeighbors: indexOpaqueBoxFaces(boxes),
});

const countOverlayComparisons = (side: number) => {
  const bases = emitFloorPattern(
    [0, 0, 0],
    [side + 1, 5, side + 1],
    'packed_earth',
    resolveShellTiles(testStructureCatalog, 'rustic'),
    new Set(),
  );
  const overlays: SubVoxelBoxIR[] = bases
    .filter((_, i) => i % 3 === 0)
    .map((base, i) => ({
      ...base,
      id: `ov_${i}`,
      from_16: [base.from_16[0] + 2, base.to_16[1], base.from_16[2] + 2],
      to_16: [base.to_16[0] - 2, base.to_16[1] + 0.5, base.to_16[2] - 2],
    }));
  let comparisons = 0;
  // An upward subquad tests the opposing lower plane first, once per candidate.
  // Count that read on the actual overlay IR during queries, not during index construction.
  const trackedOverlays = overlays.map((box): SubVoxelBoxIR => {
    const from: [number, number, number] = [...box.from_16];
    const y = from[1];
    Object.defineProperty(from, 1, {
      get: () => {
        comparisons += 1;
        return y;
      },
    });
    return { ...box, from_16: from };
  });
  const ctx = roomCtx([...bases, ...trackedOverlays]);
  comparisons = 0;
  for (const box of bases) {
    const [x0, , z0] = box.from_16;
    const [x1, y1, z1] = box.to_16;
    assert.equal(
      isSubQuadOccluded(ctx, box, 'up', y1, x0, x1, z0, z1),
      false,
      'A partial overlay must not cull the full base tile',
    );
  }
  assert.equal(
    comparisons,
    overlays.length,
    'Each overlay patch is tested only by its own base tile',
  );
  for (const box of overlays) {
    const [x0, , z0] = box.from_16;
    const [x1, y1, z1] = box.to_16;
    assert.equal(
      isSubQuadOccluded(ctx, box, 'down', y1, x0, x1, z0, z1),
      true,
      'The base tile still culls the underside of its overlay patch',
    );
  }
  return overlays.length;
};

const smallOverlayCount = countOverlayComparisons(6);
const largeOverlayCount = countOverlayComparisons(48);
assert.ok(smallOverlayCount > 0 && largeOverlayCount > 16 * smallOverlayCount);

type Axis = 0 | 1 | 2;
type Range = readonly [number, number];

const orientedBox = (
  id: string,
  axes: readonly [Axis, Axis, Axis],
  normal: Range,
  u: Range,
  v: Range,
): SubVoxelBoxIR => {
  const from: [number, number, number] = [0, 0, 0];
  const to: [number, number, number] = [0, 0, 0];
  const [axis, uAxis, vAxis] = axes;
  [from[axis], to[axis]] = normal;
  [from[uAxis], to[uAxis]] = u;
  [from[vAxis], to[vAxis]] = v;
  return {
    id,
    from_16: from,
    to_16: to,
    collides: true,
    contactShade: false,
    lightSource: false,
    tile_id: 'oak_planks',
    layer: 'opaque',
  };
};

const testFaceBoundaries = (): void => {
  for (const [dir, axes, front] of [
    ['east', [0, 2, 1], true],
    ['west', [0, 2, 1], false],
    ['up', [1, 0, 2], true],
    ['down', [1, 0, 2], false],
    ['south', [2, 0, 1], true],
    ['north', [2, 0, 1], false],
  ] as const) {
    const at = 20.25;
    const query = orientedBox(
      'query',
      axes,
      front ? [at - 1, at] : [at, at + 1],
      [-17, 33],
      [-17, 33],
    );
    const opposite: Range = front ? [at, at + 1] : [at - 1, at];
    const candidate = (u: Range, v: Range, normal = opposite) =>
      orientedBox('candidate', axes, normal, u, v);
    const culled = (box: SubVoxelBoxIR, u: Range, v: Range) =>
      isSubQuadOccluded(roomCtx([query, box]), query, dir, query.to_16[1], ...u, ...v);
    // Faces crossing multiple (including negative) tile cells must be found in every cell.
    const broad = candidate([-17, 33], [-17, 33]);
    for (const u of [-U, 0, U]) {
      for (const v of [-U, 0, U]) {
        assert.equal(culled(broad, [u, u + U], [v, v + U]), true, dir);
      }
    }
    const oneCell = candidate([0, U], [0, U]);
    assert.equal(culled(oneCell, [0, U], [0, U]), true, dir);
    assert.equal(culled(oneCell, [U, 2 * U], [0, U]), false, dir);
    assert.equal(culled(oneCell, [0, U], [U, 2 * U]), false, dir);

    // Preserve the exact coverage epsilon and quantized opposing-plane test.
    const almostFull = candidate([0.0000005, U - 0.0000005], [0.0000005, U - 0.0000005]);
    assert.equal(culled(almostFull, [0, U], [0, U]), true, dir);
    assert.equal(culled(candidate([0.000002, U], [0, U]), [0, U], [0, U]), false, dir);
    // At this magnitude subtraction leaves a span just above EPS, while
    // addition of EPS rounds its start onto the next tile boundary.
    const tinyStart = 2 * U - 0.000001;
    assert.ok(2 * U - tinyStart > 0.000001);
    assert.equal(culled(candidate([2 * U, 3 * U], [0, U]), [tinyStart, 2 * U], [0, U]), true, dir);
    const behind = front ? -0.00001 : 0.00001;
    const moved = (delta: number): Range => [opposite[0] + delta, opposite[1] + delta];
    assert.equal(culled(candidate([0, U], [0, U], moved(behind)), [0, U], [0, U]), true, dir);
    assert.equal(culled(candidate([0, U], [0, U], moved(-behind)), [0, U], [0, U]), false, dir);
    assert.equal(culled(candidate([0, U], [0, U], moved(10 * behind)), [0, U], [0, U]), false, dir);
    assert.equal(
      culled(candidate([0, U], [0, U], front ? [at - 1, at] : [at, at + 1]), [0, U], [0, U]),
      false,
      dir,
    );

    for (const layer of ['cutout', 'emissive', 'translucent'] as const) {
      assert.equal(culled({ ...oneCell, layer }, [0, U], [0, U]), false, dir);
    }
    assert.equal(culled({ ...oneCell, rotation_y_deg: 90 }, [0, U], [0, U]), false, dir);
    assert.equal(culled({ ...oneCell, rotation_y_deg: 0.01 }, [0, U], [0, U]), true, dir);
  }
};

testFaceBoundaries();

const query = orientedBox('cut', [1, 0, 2], [5 * U, 7 * U], [U, 2 * U], [U, 2 * U]);
const above = orientedBox('above', [1, 0, 2], [6 * U, 8 * U], [U, 2 * U], [U, 2 * U]);
assert.equal(
  isSubQuadOccluded(roomCtx([query, above]), query, 'up', 6 * U, U, 2 * U, U, 2 * U),
  false,
  'A cutaway top remains visible even with an indexed opaque box directly above',
);
const side = orientedBox('side', [0, 2, 1], [20, 20.25], [U, 2 * U], [5 * U, 7 * U]);
const neighbor = orientedBox('neighbor', [0, 2, 1], [20.25, 21], [U, 2 * U], [5 * U, 6 * U]);
const cutCtx = roomCtx([side, neighbor]);
assert.equal(isSubQuadOccluded(cutCtx, side, 'east', 6 * U, U, 2 * U, 5 * U, 6 * U), true);
assert.equal(isSubQuadOccluded(cutCtx, side, 'east', 7 * U, U, 2 * U, 6 * U, 7 * U), false);
console.log('ashfox interior face index locality and boundary tests ok');
