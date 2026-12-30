import type { Vec3 } from '../../model/identity';
import { cellIndices, readCell } from './bricks';
import type {
  StructureGrid,
  StructureOpeningMeta,
  StructurePanel,
  SubVoxelBoxIR,
} from './contract';
import { cacheBlockState } from './mesh/atlasTiles';
import { DOOR_LEAF_CENTER, trapdoorPivot } from './mesh/subvoxel';
import { northForwardInstanceYaw } from './spatial';
import type { StructureCatalog } from './tiles';

export const PANEL_JOINT = 'panel';

function openingsByCell(grid: StructureGrid) {
  const [w, , d] = grid.size;
  const byCell = new Map<number, StructureOpeningMeta>();
  for (const op of grid.openings) {
    if (op.kind !== 'door') continue;
    for (let y = op.from[1]; y <= op.to[1]; y++)
      for (let z = op.from[2]; z <= op.to[2]; z++)
        for (let x = op.from[0]; x <= op.to[0]; x++) {
          const index = (y * d + z) * w + x;
          if (byCell.has(index)) throw new Error(grid.id + ' ambiguous aperture at ' + [x, y, z]);
          byCell.set(index, op);
        }
  }
  return byCell;
}

function cellPanel(
  grid: StructureGrid,
  i: number,
  byCell: ReadonlyMap<number, StructureOpeningMeta>,
  sliding: ReadonlySet<string>,
): StructurePanel | undefined {
  const [w, , d] = grid.size;
  const s = grid.states[readCell(grid.voxels, i)]!;
  const lid = s.descriptor.shape === 'trapdoor';
  if ((!lid && s.descriptor.shape !== 'door') || grid.customTags.has(i)) return;
  const cell: Vec3 = [i % w, Math.floor(i / (w * d)), Math.floor(i / w) % d];
  const { parsed, facing } = cacheBlockState(s);
  const p = parsed.properties,
    top = p.half === 'top',
    right = p.hinge === 'right';
  const opening = lid ? undefined : byCell.get(i);
  const slide = opening?.enclosedRoom && sliding.has(opening.enclosedRoom);
  return {
    placement: 'cell:' + cell.join(':'),
    source: i,
    cell,
    facing,
    opening,
    rotation: northForwardInstanceYaw(facing),
    state: Number(p.open === 'true'),
    motion: lid ? 'hinge_x' : slide ? 'slide_x' : 'hinge_y',
    pivot: lid ? trapdoorPivot('north', top) : [right ? 14.5 : 1.5, 0, DOOR_LEAF_CENTER],
    travel: ((lid ? top : right) ? -1 : 1) * (slide ? 16 : 90),
  };
}

export function compilePanels(grid: StructureGrid, catalog: StructureCatalog) {
  const byCell = openingsByCell(grid);
  const sliding = new Set(
    (grid.interiors ?? [])
      .filter((r) => catalog.style(r.input.style_dna.arch).sliding_doors)
      .map((r) => r.room_id),
  );
  const panels: StructurePanel[] = [];
  for (const i of cellIndices(grid.voxels, 1)) {
    const panel = cellPanel(grid, i, byCell, sliding);
    if (panel) panels.push(panel);
  }
  const leaves = new Map<NonNullable<SubVoxelBoxIR['panel']>, SubVoxelBoxIR[]>();
  for (const room of grid.interiors ?? [])
    for (const box of room.ir.boxes) {
      if (!box.panel) continue;
      const boxes = leaves.get(box.panel);
      if (boxes) boxes.push(box);
      else leaves.set(box.panel, [box]);
    }
  for (const [{ cell, axis, state, travel, profile, offset }, boxes] of leaves) {
    const facing = axis === 'x' ? 'north' : 'east';
    panels.push({
      placement: 'cell:' + cell.join(':'),
      source: { boxes, profile, axis, offset },
      cell,
      facing,
      rotation: northForwardInstanceYaw(facing),
      state,
      motion: 'slide_x',
      pivot: [8, 0, 8],
      travel,
    });
  }
  return panels;
}
