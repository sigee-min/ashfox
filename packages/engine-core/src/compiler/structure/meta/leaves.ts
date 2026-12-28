import { cellIndices, readCell } from '../bricks';

import type { RegionalLeaf } from '../../../../../library/sdk/spec/regionalIndex';
import type { Vec3 } from '../../../model/identity';
import { add3, scale3, sub3 } from '../../../math/vec3';
import type { StructureGrid } from '../contract';
import type { StructureCatalog } from '../tiles';
import type { StructureFault } from '../interior/bearing';
import { doorHingeCorner, trapdoorPivot, shapeBoxSpecs } from '../mesh/subvoxel';
import { cacheBlockState } from '../mesh/atlasTiles';
import { OUTWARD } from '../spatial';

type State = ReturnType<typeof cacheBlockState>;
const movingBlock = (cell: Vec3, state: State, lid: boolean, slide: boolean): RegionalLeaf => {
  const {
    facing,
    parsed: { properties: p },
  } = state;
  const [dx, dz] = OUTWARD[facing];
  const side = p.hinge === 'right' ? -1 : 1;
  const top = p.half === 'top';
  const axis: Vec3 =
    lid || slide ? scale3([-dz, 0, dx], lid ? (top ? -1 : 1) : side) : [0, side, 0];
  const hinge: Vec3 = lid ? trapdoorPivot(facing, top) : doorHingeCorner(facing, p.hinge);
  return {
    id: (lid ? 'lid/' : 'door/') + cell.join('/'),
    role: 'exterior',
    motion: slide ? 'slide' : 'hinge',
    axis,
    pivot: add3(scale3(cell, 16), hinge),
    rest: p.open === 'true' ? 90 : 0,
  };
};

function columnBinder(
  grid: StructureGrid,
  fail: (fault: StructureFault) => never,
  states: State[],
  leaves: Map<string, RegionalLeaf>,
  leafCells: Record<number, string>,
) {
  const [w, , d] = grid.size;
  return (x: number, y: number, z: number, height: number, slide: boolean, lid = false) => {
    const cell: Vec3 = [x, y, z];
    const start = (y * d + z) * w + x;
    const lower = states[readCell(grid.voxels, start)]!;
    const invalid = (row: number) =>
      fail({
        cell: [x, row, z],
        code: 'structure.leaf',
        message: 'Missing or ambiguous movable leaf at ' + [x, row, z],
      });
    for (let k = 0; k < height; k++) {
      const i = start + k * w * d;
      const block = grid.states[readCell(grid.voxels, i)];
      if (
        leafCells[i] ||
        (grid.customTags.get(i) ?? null) != null ||
        block?.descriptor.shape !== (lid ? 'trapdoor' : 'door')
      )
        return invalid(y + k);
      const state = states[readCell(grid.voxels, i)]!;
      const p = state.parsed.properties;
      if (
        !lid &&
        ((p.half === 'upper') !== Boolean(k) ||
          block.block !== grid.states[readCell(grid.voxels, start)]!.block ||
          lower.facing !== state.facing ||
          p.hinge !== lower.parsed.properties.hinge ||
          p.open !== lower.parsed.properties.open)
      )
        return invalid(y + k);
    }
    const leaf = movingBlock(cell, lower, lid, slide);
    const column = Array.from({ length: height }, (_, k) => start + k * w * d);
    const cover = column.some((i) => grid.states[readCell(grid.voxels, i)]!.collision)
      ? column.flatMap((i, k) => {
          const v = readCell(grid.voxels, i);
          const { parsed, facing } = states[v]!;
          const offset = sub3(scale3([x, y + k, z], 16), leaf.pivot);
          return shapeBoxSpecs(grid.states[v]!.descriptor, parsed, facing).map(
            (b) => [...add3(offset, b.from), ...add3(offset, b.to)] as const,
          );
        })
      : undefined;
    leaves.set(leaf.id, cover ? { ...leaf, cover } : leaf);
    for (const i of column) leafCells[i] = leaf.id;
  };
}

/** Facade writes own their reserved columns. Standalone doors pair only by the block
 * contract's lower/upper relation. A trapdoor owns its single cell. */
export function bindLeaves(
  grid: StructureGrid,
  catalog: StructureCatalog,
  fail: (fault: StructureFault) => never,
): StructureGrid {
  const [w, , d] = grid.size;
  const leaves = new Map<string, RegionalLeaf>();
  const leafCells: Record<number, string> = {};
  const states = grid.states.map(cacheBlockState);
  const sliding = new Set<string>();
  for (const room of grid.interiors ?? []) {
    if (catalog.style(room.input.style_dna.arch).sliding_doors) sliding.add(room.input.room_id);
    for (const { leaf } of room.ir.boxes) if (leaf) leaves.set(leaf.id, leaf);
  }
  const bind = columnBinder(grid, fail, states, leaves, leafCells);
  for (const op of grid.openings.filter((o) => o.kind === 'door')) {
    for (let x = op.from[0]; x <= op.to[0]; x++)
      for (let z = op.from[2]; z <= op.to[2]; z++)
        bind(x, op.from[1], z, op.to[1] - op.from[1] + 1, sliding.has(op.room));
  }
  for (const i of cellIndices(grid.voxels, 1)) {
    const shape = grid.states[readCell(grid.voxels, i)]?.descriptor.shape;
    if (
      (shape !== 'trapdoor' && shape !== 'door') ||
      leafCells[i] ||
      (grid.customTags.get(i) ?? null) != null
    )
      continue;
    const pair =
      shape === 'door' &&
      states[readCell(grid.voxels, i + w * d)]?.parsed.properties.half === 'upper';
    bind(
      i % w,
      Math.floor(i / (w * d)),
      Math.floor(i / w) % d,
      pair ? 2 : 1,
      false,
      shape === 'trapdoor',
    );
  }
  return leaves.size ? { ...grid, leaves: [...leaves.values()], leafCells } : grid;
}
