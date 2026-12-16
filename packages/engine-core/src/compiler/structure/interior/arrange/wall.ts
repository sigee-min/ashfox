import type { CardinalFacing, IntVec3 } from '../../../../project/structure/contract';
import {
  SUBVOXEL_UNITS_PER_BLOCK,
  type InteriorOpeningSpan,
  type InteriorPropSpec,
  type InteriorRoomInput,
  type InteriorVolumeSpec,
  type SubVoxelBoxIR,
} from '../contract';
import type { StructureCatalog } from '../../tiles/catalog';
import {
  isOpeningAt,
  openingWallCellSpan,
  wallCellKey,
  wallStripBox as strip,
  type TileTuple,
  type WallSpan,
} from '../shellTrim';

const U = SUBVOXEL_UNITS_PER_BLOCK;

const isVolumeBlockedWallCell = (
  volumes: readonly InteriorVolumeSpec[],
  from: IntVec3,
  wall: CardinalFacing,
  u: number,
): boolean => {
  const ax = wall === 'north' || wall === 'south';
  const baseU = (ax ? from[0] : from[2]) + 1;
  return volumes.some((v) => {
    if (v.kind === 'alcove' && v.wall === wall) {
      return u >= baseU + v.at_u && u < baseU + v.at_u + v.width_b;
    }
    return v.kind === 'mezzanine' && v.on === wall;
  });
};

const isWallCellFree = (
  wc: WallSpan,
  u: number,
  input: InteriorRoomInput,
  wallSkipCells: ReadonlySet<number>,
  used: ReadonlySet<number>,
): boolean => {
  if (u < wc.uMin + 1 || u > wc.uMax - 1 || used.has(u)) return false;
  if (wallSkipCells.has(wallCellKey(wc, u))) return false;
  if (isOpeningAt(input.openings, wc.wall, u, input.bounds_from[1] + 1, input.bounds_to[1] - 1)) {
    return false;
  }
  return !isVolumeBlockedWallCell(input.volumes, input.bounds_from, wc.wall, u);
};

const emitSconce = (
  wc: WallSpan,
  u: number,
  fy: number,
  p: TileTuple,
  input: WallInput,
  out: SubVoxelBoxIR[],
): void => {
  const u0 = u * U;
  const id = `ws_${wc.wall}_${u}`;
  const parts = [
    strip(`${id}_bp`, wc, [u0 + 6.5, u0 + 9.5, fy + 33, fy + 40, 0.9], p[4], 'wall_sconce'),
    strip(
      `${id}_arm`,
      wc,
      [u0 + 7.3, u0 + 8.7, fy + 35, fy + 36.2, 1.75, 0.85],
      input.metal,
      'wall_sconce',
    ),
    strip(
      `${id}_gl`,
      wc,
      [u0 + 6.7, u0 + 9.3, fy + 36.2, fy + 39.5, 1.95, 0.9],
      input.emissive,
      'wall_sconce',
      'emissive',
      input.fixture_tint,
    ),
    strip(
      `${id}_cp`,
      wc,
      [u0 + 6.3, u0 + 9.7, fy + 39.5, fy + 40.5, 1.98, 0.75],
      input.metal,
      'wall_sconce',
    ),
  ];
  for (const part of parts) out.push({ ...part, contactShade: false });
};

const emitFocalTapestry = (
  wc: WallSpan,
  u: number,
  fy: number,
  p: TileTuple,
  input: WallInput,
  out: SubVoxelBoxIR[],
): void => {
  const u0 = u * U;
  const id = `wt_${wc.wall}_${u}`;
  out.push(
    strip(
      `${id}_rod`,
      wc,
      [u0 + 2.0, u0 + 14.0, fy + 43.0, fy + 44.2, 1.4],
      input.metal,
      'wall_frame',
    ),
    strip(`${id}_fr`, wc, [u0 + 3.0, u0 + 13.0, fy + 31.0, fy + 43.0, 1.1], p[2], 'wall_frame'),
    strip(
      `${id}_art`,
      wc,
      [u0 + 4.2, u0 + 11.8, fy + 32.2, fy + 41.8, 1.5, 1.0],
      input.art,
      'wall_frame',
    ),
    strip(
      `${id}_crest`,
      wc,
      [u0 + 6.5, u0 + 9.5, fy + 35.5, fy + 38.5, 1.8, 1.4],
      input.highlight,
      'wall_frame',
    ),
  );
};

const emitHangingRail = (
  wc: WallSpan,
  u: number,
  fy: number,
  p: TileTuple,
  input: WallInput,
  out: SubVoxelBoxIR[],
): void => {
  const u0 = u * U;
  const id = `wkr_${wc.wall}_${u}`;
  out.push(
    strip(
      `${id}_bar`,
      wc,
      [u0 + 1.5, u0 + 14.5, fy + 39.5, fy + 40.8, 2.2],
      input.metal,
      input.utilityTag,
    ),
    strip(`${id}_pl`, wc, [u0 + 1.5, u0 + 14.5, fy + 34.0, fy + 35.4, 3.8], p[2], input.utilityTag),
    strip(
      `${id}_it`,
      wc,
      [u0 + 6.8, u0 + 8.8, fy + 35.4, fy + 38.4, 3.2, 1.0],
      input.display_tile,
      input.utilityTag,
    ),
  );
};

const emitHookRack = (
  wc: WallSpan,
  u: number,
  fy: number,
  p: TileTuple,
  input: WallInput,
  out: SubVoxelBoxIR[],
): void => {
  const u0 = u * U;
  const id = `wtr_${wc.wall}_${u}`;
  out.push(
    strip(`${id}_bd`, wc, [u0 + 1.5, u0 + 14.5, fy + 34.5, fy + 37.5, 1.2], p[2], input.utilityTag),
    strip(
      `${id}_t1`,
      wc,
      [u0 + 3.0, u0 + 4.2, fy + 29.5, fy + 36.5, 1.8, 1.0],
      input.metal,
      input.utilityTag,
    ),
    strip(
      `${id}_t2`,
      wc,
      [u0 + 7.4, u0 + 8.6, fy + 30.0, fy + 36.5, 1.8, 1.0],
      input.metal,
      input.utilityTag,
    ),
    strip(
      `${id}_t3`,
      wc,
      [u0 + 11.4, u0 + 12.8, fy + 31.0, fy + 36.5, 1.8, 1.0],
      input.metal,
      input.utilityTag,
    ),
  );
};

const emitShelf = (
  wc: WallSpan,
  u: number,
  sy: number,
  p: TileTuple,
  input: WallInput,
  out: SubVoxelBoxIR[],
): void => {
  const u0 = u * U;
  const id = `wsh_${wc.wall}_${u}`;
  out.push(
    strip(`${id}_bl`, wc, [u0 + 2.6, u0 + 3.8, sy, sy + 1.8, 3.4], input.metal, input.utilityTag),
    strip(`${id}_br`, wc, [u0 + 12.2, u0 + 13.4, sy, sy + 1.8, 3.4], input.metal, input.utilityTag),
    strip(`${id}_pl`, wc, [u0 + 2.0, u0 + 14.0, sy + 1.8, sy + 3.2, 4.2], p[2], input.utilityTag),
    strip(
      `${id}_it`,
      wc,
      [u0 + 4.2, u0 + 6.6, sy + 3.2, sy + 6.4, 3.6, 1.0],
      input.display_tile,
      input.utilityTag,
    ),
  );
};

const propCenterUOnWall = (
  prop: InteriorPropSpec,
  wc: WallSpan,
  from: IntVec3,
  to: IntVec3,
): number | null => {
  const [wB, dB] = prop.size ?? [1, 1];
  const [rw, rd] = prop.facing === 'east' || prop.facing === 'west' ? [dB, wB] : [wB, dB];
  const near =
    (wc.wall === 'north' && prop.at[2] <= from[2] + 2) ||
    (wc.wall === 'south' && prop.at[2] + rd >= to[2] - 1) ||
    (wc.wall === 'west' && prop.at[0] <= from[0] + 2) ||
    (wc.wall === 'east' && prop.at[0] + rw >= to[0] - 1);
  if (!near) return null;
  return Math.floor(wc.alongX ? prop.at[0] + rw * 0.5 : prop.at[2] + rd * 0.5);
};

const collectFlankingCells = (
  wc: WallSpan,
  openings: readonly InteriorOpeningSpan[],
): readonly number[] => {
  const out: number[] = [];
  for (const op of openings) {
    if (op.wall !== wc.wall || (op.kind !== 'door' && op.kind !== 'arch')) continue;
    const [u0, u1] = openingWallCellSpan(op, wc.alongX);
    out.push(u0 - 1, u1 + 1);
  }
  return out;
};

type WallInput = InteriorRoomInput & {
  readonly utilityTag: string;
  readonly fixture_tint: string;
  readonly art: string;
  readonly display_tile: string;
  readonly metal: string;
  readonly highlight: string;
  readonly emissive: string;
};
const emitFlankingSconces = (
  wc: WallSpan,
  cells: readonly number[],
  fy: number,
  input: WallInput,
  p: TileTuple,
  wallSkipCells: ReadonlySet<number>,
  used: Set<number>,
  sconces: number,
  out: SubVoxelBoxIR[],
): number => {
  let count = sconces;
  for (const flank of cells) {
    if (count >= 2) break;
    if (!isWallCellFree(wc, flank, input, wallSkipCells, used)) continue;
    emitSconce(wc, flank, fy, p, input, out);
    used.add(flank);
    count += 1;
  }
  return count;
};

const placePropFocalDecor = (
  wc: WallSpan,
  input: WallInput,
  props: readonly InteriorPropSpec[],
  p: TileTuple,
  wallSkipCells: ReadonlySet<number>,
  used: Set<number>,
  out: SubVoxelBoxIR[],
): number => {
  const fy = (input.bounds_from[1] + 1) * U;
  const finish = input.program?.finish;
  let sconces = 0;
  for (const prop of props) {
    if (prop.against !== 'wall') continue;
    const cu = propCenterUOnWall(prop, wc, input.bounds_from, input.bounds_to);
    if (cu === null) continue;
    if (finish?.focal_art !== false && isWallCellFree(wc, cu, input, wallSkipCells, used)) {
      if (finish?.hanging_rail) emitHangingRail(wc, cu, fy, p, input, out);
      else emitFocalTapestry(wc, cu, fy, p, input, out);
      used.add(cu);
    }
    sconces = emitFlankingSconces(
      wc,
      [cu - 2, cu + 2],
      fy,
      input,
      p,
      wallSkipCells,
      used,
      sconces,
      out,
    );
  }
  return sconces;
};

const emitBarnLoftLadder = (
  wc: WallSpan,
  u: number,
  fy: number,
  cy: number,
  p: TileTuple,
  out: SubVoxelBoxIR[],
): void => {
  const u0 = u * U;
  const id = `wld_${wc.wall}_${u}`;
  const topY = Math.min(cy - 2.0, fy + 64.0);
  out.push(
    strip(`${id}_rl`, wc, [u0 + 2.4, u0 + 3.8, fy, topY, 2.2], p[2], 'wall_frame_ladder'),
    strip(`${id}_rr`, wc, [u0 + 12.2, u0 + 13.6, fy, topY, 2.2], p[2], 'wall_frame_ladder'),
  );
  for (let ry = fy + 8; ry < topY - 4; ry += 10) {
    out.push(
      strip(
        `${id}_rg_${ry}`,
        wc,
        [u0 + 3.8, u0 + 12.2, ry, ry + 1.4, 2.0, 0.5],
        p[0],
        'wall_frame_ladder',
      ),
    );
  }
};

const emitWallFixtureAt = (
  wc: WallSpan,
  u: number,
  fy: number,
  input: WallInput,
  p: TileTuple,
  placedUtil: number,
  sconces: number,
  out: SubVoxelBoxIR[],
): 'sconce' | 'other' | 'skip' => {
  const finish = input.program?.finish;
  if (finish?.hanging_rail) {
    emitHangingRail(wc, u, fy, p, input, out);
    return 'other';
  }
  if (finish?.loft_access && placedUtil === 0 && wc.wall === 'north') {
    emitBarnLoftLadder(wc, u, fy, input.bounds_to[1] * U, p, out);
    return 'other';
  }
  if (finish?.wall_hooks) {
    emitHookRack(wc, u, fy, p, input, out);
    return 'other';
  }
  if (finish?.wall_lighting || (placedUtil > 0 && sconces === 0)) {
    emitSconce(wc, u, fy, p, input, out);
    return 'sconce';
  }
  if (placedUtil === 0 && (wc.wall === 'north' || wc.wall === 'west')) {
    emitFocalTapestry(wc, u, fy, p, input, out);
    return 'other';
  }
  if (sconces === 0) {
    emitSconce(wc, u, fy, p, input, out);
    return 'sconce';
  }
  if (input.bounds_to[1] * U - fy < 56) return 'skip';
  emitShelf(wc, u, fy + 38, p, input, out);
  return 'other';
};

const placeWallFocalAndFlanks = (
  wc: WallSpan,
  input: WallInput,
  props: readonly InteriorPropSpec[],
  p: TileTuple,
  wallSkipCells: ReadonlySet<number>,
  out: SubVoxelBoxIR[],
): void => {
  const fy = (input.bounds_from[1] + 1) * U;
  const used = new Set<number>();
  let sconces = placePropFocalDecor(wc, input, props, p, wallSkipCells, used, out);
  sconces = emitFlankingSconces(
    wc,
    collectFlankingCells(wc, input.openings),
    fy,
    input,
    p,
    wallSkipCells,
    used,
    sconces,
    out,
  );
  const midU = Math.floor((wc.uMin + wc.uMax) * 0.5);
  const finish = input.program?.finish;
  const utilCap = finish?.wall_hooks || finish?.hanging_rail || finish?.wall_lighting ? 1 : 2;
  let placedUtil = 0;
  for (const u of [midU, wc.uMin + 2, wc.uMax - 2]) {
    if (placedUtil >= utilCap || !isWallCellFree(wc, u, input, wallSkipCells, used)) continue;
    const res = emitWallFixtureAt(wc, u, fy, input, p, placedUtil, sconces, out);
    if (res === 'skip') continue;
    if (res === 'sconce') sconces += 1;
    used.add(u);
    placedUtil += 1;
  }
};

/** Emits furniture-aware and program-driven wall composition (focal art, flanking sconces, utility racks). */
export const emitWallDecor = (
  catalog: StructureCatalog,
  walls: readonly WallSpan[],
  input: InteriorRoomInput,
  p: TileTuple,
  wallSkipCells: ReadonlySet<number>,
  props: readonly InteriorPropSpec[],
): readonly SubVoxelBoxIR[] => {
  const [from, to] = [input.bounds_from, input.bounds_to];
  if (to[1] * U - (from[1] + 1) * U < 48) return [];
  const out: SubVoxelBoxIR[] = [];
  const style = catalog.style(input.style_dna.arch);
  const trim = catalog.trim.profiles[style.trim_profile];
  if (!trim) {
    throw new Error(`Unknown trim profile "${style.trim_profile}" for room "${input.room_id}".`);
  }
  const {
    art,
    display_tile,
    metal,
    highlight_tile: highlight,
    utility_tag: utilityTag,
  } = style.furnishings;
  const { fixture_tint } = catalog.mood(input.style_dna.mood, input.room_id);
  const wallInput: WallInput = {
    ...input,
    art,
    display_tile,
    metal,
    highlight,
    emissive: trim.slots.opening.paneTile,
    fixture_tint,
    utilityTag,
  };
  for (const wc of walls) {
    placeWallFocalAndFlanks(wc, wallInput, props, p, wallSkipCells, out);
  }
  return out.map((box) => ({ ...box, fixture: 'mounted' }));
};
