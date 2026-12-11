import {
  MAX_STRUCTURE_DIM,
  type CardinalFacing,
  type IntVec2,
  type IntVec3,
} from '../../../project/structure/contract';
import type { InteriorVolumeAst } from '../../../project/structure/interiorDef';
import { packCellKey } from '../tiles/voxelKey';
import {
  SUBVOXEL_UNITS_PER_BLOCK,
  type InteriorOpeningSpan,
  type InteriorPropKind,
  type InteriorPropSpec,
  type InteriorRoomInput,
  type InteriorVolumeSpec,
  type MezzanineVolumeSpec,
  type PartitionVolumeSpec,
  type PlatformVolumeSpec,
  type VolumeAnchor,
} from './contract';

interface VolumeRect {
  readonly ox: number;
  readonly oz: number;
  readonly w: number;
  readonly d: number;
}

export interface ZoneFootprint {
  readonly x0: number;
  readonly x1: number;
  readonly z0: number;
  readonly z1: number;
}

const WEST = new Set<VolumeAnchor>(['west', 'nw', 'sw']);
const EAST = new Set<VolumeAnchor>(['east', 'ne', 'se']);
const NORTH = new Set<VolumeAnchor>(['north', 'nw', 'ne']);
const SOUTH = new Set<VolumeAnchor>(['south', 'sw', 'se']);

/** Anchors a [w, d] footprint inside inclusive [ix0..ix1, iz0..iz1] interior bounds. */
export const resolveAnchor = (
  anchor: VolumeAnchor,
  ix0: number,
  ix1: number,
  iz0: number,
  iz1: number,
  w: number,
  d: number,
): IntVec2 => {
  const [cx, cz] = [Math.floor((ix0 + ix1 - w + 1) / 2), Math.floor((iz0 + iz1 - d + 1) / 2)];
  return [
    Math.max(ix0, WEST.has(anchor) ? ix0 : EAST.has(anchor) ? ix1 - w + 1 : cx),
    Math.max(iz0, NORTH.has(anchor) ? iz0 : SOUTH.has(anchor) ? iz1 - d + 1 : cz),
  ];
};

const mezSpan = (
  min: number,
  max: number,
  on: CardinalFacing,
  lo: CardinalFacing,
  hi: CardinalFacing,
  depth: number,
): IntVec2 =>
  on === hi
    ? [Math.max(min, max - depth + 1), max]
    : on === lo
      ? [min, Math.min(max, min + depth - 1)]
      : [min, max];

/** Resolves block footprint [ox, oz, w, d] for a platform or sunken volume inside room bounds. */
export const resolvePlatformRect = (
  room: Pick<InteriorRoomInput, 'bounds_from' | 'bounds_to'>,
  spec: PlatformVolumeSpec,
): VolumeRect => {
  const [bf, bt] = [room.bounds_from, room.bounds_to];
  const [w, d] = [
    Math.max(1, Math.min(spec.size[0], bt[0] - bf[0] - 1)),
    Math.max(1, Math.min(spec.size[1], bt[2] - bf[2] - 1)),
  ];
  const [ox, oz] =
    spec.from ??
    resolveAnchor(spec.on ?? 'north', bf[0] + 1, bt[0] - 1, bf[2] + 1, bt[2] - 1, w, d);
  return { ox, oz, w, d };
};

/** Resolves block footprint [ox, oz, w, d] for a mezzanine deck inside room bounds. */
export const resolveMezzanineRect = (
  room: Pick<InteriorRoomInput, 'bounds_from' | 'bounds_to'>,
  spec: MezzanineVolumeSpec,
): VolumeRect => {
  const [bf, bt] = [room.bounds_from, room.bounds_to];
  const [ox0, ox1] = mezSpan(bf[0] + 1, bt[0] - 1, spec.on, 'west', 'east', spec.depth);
  const [oz0, oz1] = mezSpan(bf[2] + 1, bt[2] - 1, spec.on, 'north', 'south', spec.depth);
  return { ox: ox0, oz: oz0, w: ox1 - ox0 + 1, d: oz1 - oz0 + 1 };
};

export const rectToFootprint = (rect: VolumeRect): ZoneFootprint => ({
  x0: rect.ox,
  x1: rect.ox + rect.w - 1,
  z0: rect.oz,
  z1: rect.oz + rect.d - 1,
});

/** Resolves inclusive interior [x0..x1, z0..z1] cell bounds for a zone_id or the full room. */
export const resolveZoneRect = (room: InteriorRoomInput, zoneId?: string): ZoneFootprint => {
  if (zoneId) {
    const vol: InteriorVolumeSpec | undefined = room.volumes.find((v) => v.id === zoneId);
    if (vol?.kind === 'platform' || vol?.kind === 'sunken') {
      return rectToFootprint(resolvePlatformRect(room, vol));
    }
    if (vol?.kind === 'mezzanine') {
      return rectToFootprint(resolveMezzanineRect(room, vol));
    }
  }
  return {
    x0: room.bounds_from[0] + 1,
    x1: room.bounds_to[0] - 1,
    z0: room.bounds_from[2] + 1,
    z1: room.bounds_to[2] - 1,
  };
};

/** Clamps a partition span to the room interior XZ footprint, returning null if empty or out-of-room. */
export const resolvePartitionSpan = (
  room: Pick<InteriorRoomInput, 'bounds_from' | 'bounds_to'>,
  spec: Pick<PartitionVolumeSpec, 'axis' | 'at_pos' | 'span_from' | 'span_to'>,
): readonly [number, number] | null => {
  const ax = spec.axis === 'x';
  const minU = (ax ? room.bounds_from[0] : room.bounds_from[2]) + 1;
  const maxU = (ax ? room.bounds_to[0] : room.bounds_to[2]) - 1;
  const minF = (ax ? room.bounds_from[2] : room.bounds_from[0]) + 1;
  const maxF = (ax ? room.bounds_to[2] : room.bounds_to[0]) - 1;
  if (spec.at_pos < minF || spec.at_pos > maxF) return null;
  const lo = Math.max(minU, spec.span_from);
  const hi = Math.min(maxU, spec.span_to);
  if (lo > hi || hi - lo + 1 > MAX_STRUCTURE_DIM) return null;
  return [lo, hi];
};

/** Resolves the shared doorway interval; compiled widths are exact, including single cells. */
export const resolvePartitionDoorway = (
  spec: Pick<PartitionVolumeSpec, 'span_from' | 'span_to' | 'doorway_at' | 'doorway_width'>,
): { readonly doorAt: number; readonly doorW: number } => ({
  doorAt: spec.doorway_at ?? Math.floor((spec.span_from + spec.span_to) / 2),
  doorW: spec.doorway_width ?? 2,
});

/** Resolves authored partition coordinates and the actual doorway interval in local room space. */
export const resolveLocalPartition = (
  room: Pick<InteriorRoomInput, 'bounds_from' | 'bounds_to'>,
  ast: Extract<InteriorVolumeAst, { kind: 'partition' }>,
) => {
  const [u, f] = ast.axis === 'x' ? ([0, 2] as const) : ([2, 0] as const);
  const resolved = {
    ...ast,
    at_pos: ast.at_pos > 0 ? ast.at_pos : Math.floor((room.bounds_from[f] + room.bounds_to[f]) / 2),
    span_from: ast.span_from ?? room.bounds_from[u] + 1,
    span_to: ast.span_to ?? room.bounds_to[u] - 1,
  };
  const span = resolvePartitionSpan(room, resolved);
  const { doorAt, doorW } = resolvePartitionDoorway(resolved);
  // The minimum authored opening is two cells, but clipping may leave just one.
  const authoredWidth = doorW === 0 ? 0 : Math.max(2, doorW);
  const start = Math.max(span?.[0] ?? resolved.span_from, doorAt);
  const width = span ? Math.max(0, Math.min(span[1] + 1, doorAt + authoredWidth) - start) : 0;
  return {
    ...resolved,
    doorway_at: width > 0 ? start : resolved.span_from,
    doorway_width: width,
  };
};

/** Resolves clamped mezzanine deck vertical offset in blocks above the interior floor. */
export const resolveMezzanineYOffset = (
  room: Pick<InteriorRoomInput, 'bounds_from' | 'bounds_to'>,
  requestedYOffsetB?: number,
): number => {
  const [iy0, iy1] = [room.bounds_from[1] + 1, room.bounds_to[1] - 1];
  const fallback = Math.max(3, Math.floor((iy1 - iy0 + 1) * 0.5));
  return Math.max(2, Math.min(iy1 - iy0 - 1, requestedYOffsetB ?? fallback));
};

interface RotatableBox16 {
  readonly from_16: readonly [number, number, number];
  readonly to_16: readonly [number, number, number];
  readonly pivot_16?: readonly [number, number, number];
  readonly rotation_y_deg?: number;
}

/** Authored and generated prop yaws at or below the emission threshold have no geometric effect. */
export const effectivePropYaw = (deg = 0): number => (Math.abs(deg) > 0.01 ? deg : 0);

/** The rotation metadata shared by footprint boxes and compiled prop boxes. */
export const propBoxRotation16 = (
  pivot16: readonly [number, number, number],
  rotationYDeg: number,
): Pick<RotatableBox16, 'rotation_y_deg' | 'pivot_16'> => {
  const yaw = effectivePropYaw(rotationYDeg);
  return yaw !== 0 ? { rotation_y_deg: yaw, pivot_16: pivot16 } : {};
};

const QUARTER_TURN_COS_SIN: readonly (readonly [number, number])[] = [
  [1, 0],
  [0, 1],
  [-1, 0],
  [0, -1],
];

const exactQuarterTurn = (deg: number): 0 | 1 | 2 | 3 | null => {
  if (!Number.isFinite(deg)) return null;
  const turns = Math.round(deg / 90);
  if (turns * 90 !== deg) return null;
  return (((turns % 4) + 4) % 4) as 0 | 1 | 2 | 3;
};

const quarterTurnBounds16 = (
  x0: number,
  z0: number,
  x1: number,
  z1: number,
  px: number,
  pz: number,
  turn: 0 | 1 | 2 | 3,
): readonly [number, number, number, number] => {
  const [loX, hiX] = x0 <= x1 ? [x0, x1] : [x1, x0];
  const [loZ, hiZ] = z0 <= z1 ? [z0, z1] : [z1, z0];
  if (turn === 1) return [px - (hiZ - pz), pz + (loX - px), px - (loZ - pz), pz + (hiX - px)];
  if (turn === 2) return [px - (hiX - px), pz - (hiZ - pz), px - (loX - px), pz - (loZ - pz)];
  if (turn === 3) return [px + (loZ - pz), pz - (hiX - px), px + (hiZ - pz), pz - (loX - px)];
  return [loX, loZ, hiX, hiZ];
};

/** Computes world XZ sub-voxel AABB [minX, minZ, maxX, maxZ] after Y-rotation around pivot_16. */
export const rotatedBoxBounds16 = (
  box: RotatableBox16,
): readonly [number, number, number, number] => {
  const [x0, , z0] = box.from_16;
  const [x1, , z1] = box.to_16;
  const deg = box.rotation_y_deg ?? 0;
  if (!box.pivot_16) return [x0, z0, x1, z1];
  const turn = exactQuarterTurn(deg);
  const [px, , pz] = box.pivot_16;
  if (turn !== null) return quarterTurnBounds16(x0, z0, x1, z1, px, pz, turn);
  const [cos, sin] = boxYawCosSin(deg);
  let [minX, minZ, maxX, maxZ] = [Infinity, Infinity, -Infinity, -Infinity];
  for (const cx of [x0, x1]) {
    for (const cz of [z0, z1]) {
      const rx = px + (cx - px) * cos - (cz - pz) * sin;
      const rz = pz + (cx - px) * sin + (cz - pz) * cos;
      minX = Math.min(minX, rx);
      minZ = Math.min(minZ, rz);
      maxX = Math.max(maxX, rx);
      maxZ = Math.max(maxZ, rz);
    }
  }
  return [minX, minZ, maxX, maxZ];
};

/**
 * Estimate the rounding uncertainty of a trigonometric corner transform in sub-voxels.
 * Products and sums involving the local extent accumulate a few machine epsilons, and
 * adding the pivot introduces another rounding step. Exact quarter turns need no inset.
 */
const rotatedEdgeRoundoff16 = (box: RotatableBox16): readonly [number, number] => {
  if (!box.pivot_16 || exactQuarterTurn(box.rotation_y_deg ?? 0) !== null) return [0, 0];
  const [px, , pz] = box.pivot_16;
  const [x0, , z0] = box.from_16;
  const [x1, , z1] = box.to_16;
  const dx = Math.max(Math.abs(x0 - px), Math.abs(x1 - px));
  const dz = Math.max(Math.abs(z0 - pz), Math.abs(z1 - pz));
  const localError = 8 * Number.EPSILON * (dx + dz);
  return [
    localError + 2 * Number.EPSILON * Math.abs(px),
    localError + 2 * Number.EPSILON * Math.abs(pz),
  ];
};

const snapGridEdge16 = (edge: number, roundoff: number): number => {
  if (roundoff === 0) return edge;
  const u = SUBVOXEL_UNITS_PER_BLOCK;
  const line = (Math.round(edge / u) || 0) * u;
  return Math.abs(edge - line) <= roundoff ? line : edge;
};

/** Half-open cell conversion without an inset, even when division underflows near zero. */
const firstCell16 = (edge: number): number => {
  const u = SUBVOXEL_UNITS_PER_BLOCK;
  const cell = Math.floor(edge / u);
  return cell * u > edge ? cell - 1 : cell === 0 ? 0 : cell;
};

const lastCell16 = (edge: number): number => {
  const cell = firstCell16(edge);
  return cell * SUBVOXEL_UNITS_PER_BLOCK === edge ? cell - 1 : cell;
};

/** Returns inclusive block cell [bx0, bz0, bx1, bz1] range overlapped by a possibly yawed box. */
export const boxCellRange16 = (box: RotatableBox16): readonly [number, number, number, number] => {
  const [rx0, rz0, rx1, rz1] = rotatedBoxBounds16(box);
  const [errX, errZ] = rotatedEdgeRoundoff16(box);
  return [
    firstCell16(snapGridEdge16(rx0, errX)),
    firstCell16(snapGridEdge16(rz0, errZ)),
    lastCell16(snapGridEdge16(rx1, errX)),
    lastCell16(snapGridEdge16(rz1, errZ)),
  ];
};

export const DIRS_4: readonly (readonly [number, number])[] = [
  [1, 0],
  [-1, 0],
  [0, 1],
  [0, -1],
];

export const TALL_WALL_PROPS = new Set<InteriorPropKind>(
  'shelving,cabinet,wardrobe,fireplace,cooking_stove,barrel_rack,display_case,loom'.split(
    ',',
  ) as InteriorPropKind[],
);

export const DEFAULT_PROP_SIZE: Readonly<Record<string, IntVec2>> = {
  dining_set: [3, 1],
  hearth_lounge: [4, 4],
  study_nook: [2, 2],
  tavern_bar: [3, 4],
  bedroom_suite: [3, 2],
  bed: [1, 2],
  rug: [2, 2],
  low_table: [2, 1],
  sofa: [2, 1],
  counter: [3, 1],
  l_counter: [3, 1],
  console_terminal: [3, 1],
  fireplace: [2, 1],
  cooking_stove: [2, 1],
  pot_rack: [2, 1],
  washstand: [1, 1],
  loom: [2, 1],
  woodpile: [1, 1],
  grain_sacks: [1, 1],
  linen_basket: [1, 1],
  spice_shelf: [1, 1],
  tool_rack: [1, 1],
  quench_trough: [2, 1],
  anvil: [1, 1],
  bench: [2, 1],
  shelving: [2, 1],
  barrel_rack: [2, 1],
};

export const openingInwardCell = (op: InteriorOpeningSpan): IntVec3 => {
  const cx = Math.floor((op.from[0] + op.to[0]) / 2);
  const cz = Math.floor((op.from[2] + op.to[2]) / 2);
  if (op.wall === 'north') return [cx, op.from[1], cz + 1];
  if (op.wall === 'south') return [cx, op.from[1], cz - 1];
  if (op.wall === 'west') return [cx + 1, op.from[1], cz];
  return [cx - 1, op.from[1], cz];
};

interface CellSpan {
  readonly y0: number;
  readonly y1: number;
}
export type OccupiedMap = Map<number, CellSpan[]>;
export type ReadonlyOccupiedMap = ReadonlyMap<number, readonly CellSpan[]>;

export const addOccupied = (map: OccupiedMap, k: number, y0: number, y1: number): void => {
  const list = map.get(k);
  if (list) list.push({ y0, y1 });
  else map.set(k, [{ y0, y1 }]);
};

export const isCellBlockedAt = (map: ReadonlyOccupiedMap, k: number, span: CellSpan): boolean =>
  map.get(k)?.some((s) => s.y0 < span.y1 - 1e-3 && span.y0 < s.y1 - 1e-3) ?? false;

export const propSpanY = (spec: InteriorPropSpec): CellSpan => ({
  y0: spec.at[1],
  y1: spec.at[1] + (TALL_WALL_PROPS.has(spec.kind) ? 1.95 : 1.5),
});

/** XZ step from a wall toward the room interior. */
export const WALL_INWARD: Readonly<Record<CardinalFacing, IntVec2>> = {
  north: [0, 1],
  south: [0, -1],
  west: [1, 0],
  east: [-1, 0],
};

const addOpeningClearSpan = (zones: OccupiedMap, op: InteriorOpeningSpan): void => {
  const [dx, dz] = WALL_INWARD[op.wall];
  const [y0, y1] = [op.from[1], op.to[1] + 1];
  for (let z = op.from[2]; z <= op.to[2]; z += 1) {
    for (let x = op.from[0]; x <= op.to[0]; x += 1) {
      addOccupied(zones, packCellKey(x + dx, z + dz), y0, y1);
      addOccupied(zones, packCellKey(x + dx * 2, z + dz * 2), y0, y1);
    }
  }
};

export const collectDoorClearZones = (openings: readonly InteriorOpeningSpan[]): OccupiedMap => {
  const zones: OccupiedMap = new Map();
  for (const op of openings) {
    if (op.kind !== 'window' && op.kind !== 'bay_window') addOpeningClearSpan(zones, op);
  }
  return zones;
};

export const collectWindowZones = (openings: readonly InteriorOpeningSpan[]): OccupiedMap => {
  const zones: OccupiedMap = new Map();
  for (const o of openings) {
    if (o.kind !== 'window' && o.kind !== 'bay_window') continue;
    const [x, , z] = openingInwardCell(o);
    addOccupied(zones, packCellKey(x, z), o.from[1], o.to[1] + 1);
  }
  return zones;
};

export const boxYawCosSin = (deg?: number): readonly [number, number] => {
  const angle = deg ?? 0;
  if (!Number.isFinite(angle)) return [1, 0];
  const turn = exactQuarterTurn(angle);
  if (turn !== null) return QUARTER_TURN_COS_SIN[turn]!;
  // Bound the degree-to-radian conversion error even for multi-revolution angles.
  const rad = ((angle % 360) * Math.PI) / 180;
  return [Math.cos(rad), Math.sin(rad)];
};

export const rotateBoxCorner = (
  x: number,
  y: number,
  z: number,
  pivot: readonly [number, number, number] | undefined,
  cos: number,
  sin: number,
): readonly [number, number, number] => {
  if (!pivot || (cos === 1 && sin === 0)) return [x, y, z];
  const [dx, dz] = [x - pivot[0], z - pivot[2]];
  return [pivot[0] + dx * cos - dz * sin, y, pivot[2] + dx * sin + dz * cos];
};
