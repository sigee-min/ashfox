import { packCellKey } from '../tiles/voxelKey';
import {
  SUBVOXEL_UNITS_PER_BLOCK,
  type InteriorRoomInput,
  type InteriorSubVoxelIR,
  type SubVoxelBoxIR,
} from './contract';

/** Hung, wall-mounted, or raised fixtures that carry themselves and whatever rests on them. */
const SELF_SUPPORTED_TAGS = [
  'floor',
  'wall',
  'corner_post',
  'ceiling',
  'truss',
  'beam',
  'molding',
  'railing',
  'drape',
  'curtain',
  'noren',
  'banner',
  'cable',
  'pipe',
  'pendant',
  'chandelier',
  'pot_rack',
  'tool_rack',
  'shelf',
  'sconce',
  'alcove_display',
  'alcove_shrine',
  'alcove_altar',
  'alcove_tokonoma',
] as const;

/** Furniture parts need a real contact chain, whatever their part name or material suggests. */
const FURNITURE_PART_PREFIXES = ['prop:', 'clutter:', 'story:'] as const;

const CONTACT_EPS_16 = 1.5;
const FLOOR_EPS_16 = 2;

const isSelfSupported = (box: SubVoxelBoxIR): boolean => {
  const tag = (box.semantic_tag ?? '').toLowerCase();
  if (FURNITURE_PART_PREFIXES.some((p) => tag.startsWith(p))) return false;
  if (box.layer === 'translucent') return true;
  return SELF_SUPPORTED_TAGS.some((t) => tag.includes(t));
};

/** True when a box rests on the room floor or is fixed to one of the four enclosing walls. */
const touchesRoomShell = (room: InteriorRoomInput, box: SubVoxelBoxIR): boolean => {
  const u = SUBVOXEL_UNITS_PER_BLOCK;
  const [from, to] = [room.bounds_from, room.bounds_to];
  return (
    box.from_16[1] <= (from[1] + 1) * u + FLOOR_EPS_16 ||
    box.from_16[0] <= (from[0] + 1) * u + CONTACT_EPS_16 ||
    box.to_16[0] >= to[0] * u - CONTACT_EPS_16 ||
    box.from_16[2] <= (from[2] + 1) * u + CONTACT_EPS_16 ||
    box.to_16[2] >= to[2] * u - CONTACT_EPS_16
  );
};

const boxesTouch = (a: SubVoxelBoxIR, b: SubVoxelBoxIR): boolean =>
  a.from_16[0] <= b.to_16[0] + CONTACT_EPS_16 &&
  a.to_16[0] >= b.from_16[0] - CONTACT_EPS_16 &&
  a.from_16[1] <= b.to_16[1] + CONTACT_EPS_16 &&
  a.to_16[1] >= b.from_16[1] - CONTACT_EPS_16 &&
  a.from_16[2] <= b.to_16[2] + CONTACT_EPS_16 &&
  a.to_16[2] >= b.from_16[2] - CONTACT_EPS_16;

/** Block columns overlapped by a box footprint grown by `grow16`. */
const columnKeys = (box: SubVoxelBoxIR, grow16: number): readonly number[] => {
  const cell = (v: number): number => Math.floor(v / SUBVOXEL_UNITS_PER_BLOCK);
  const [x1, z1] = [cell(box.to_16[0] + grow16), cell(box.to_16[2] + grow16)];
  const keys: number[] = [];
  for (let z = cell(box.from_16[2] - grow16); z <= z1; z += 1) {
    for (let x = cell(box.from_16[0] - grow16); x <= x1; x += 1) keys.push(packCellKey(x, z));
  }
  return keys;
};

const indexByColumn = (boxes: ReadonlySet<SubVoxelBoxIR>): Map<number, SubVoxelBoxIR[]> => {
  const columns = new Map<number, SubVoxelBoxIR[]>();
  for (const box of boxes) {
    for (const key of columnKeys(box, 0)) {
      const column = columns.get(key);
      if (column) column.push(box);
      else columns.set(key, [box]);
    }
  }
  return columns;
};

/**
 * Counts compiled boxes with no contact chain to the room shell or a self-supported fixture.
 * Boxes that only touch each other stay floating, so a raised multi-box prop cannot vouch for itself.
 */
export const countFloatingBoxes = (room: InteriorRoomInput, ir: InteriorSubVoxelIR): number => {
  const supported: SubVoxelBoxIR[] = [];
  const pending = new Set<SubVoxelBoxIR>();
  for (const box of ir.boxes) {
    if (touchesRoomShell(room, box) || isSelfSupported(box)) supported.push(box);
    else pending.add(box);
  }
  const columns = indexByColumn(pending);
  for (let i = 0; i < supported.length && pending.size > 0; i += 1) {
    const support = supported[i]!;
    const nearby = columnKeys(support, CONTACT_EPS_16).flatMap((key) => columns.get(key) ?? []);
    for (const box of nearby) {
      if (boxesTouch(box, support) && pending.delete(box)) supported.push(box);
    }
  }
  return pending.size;
};
