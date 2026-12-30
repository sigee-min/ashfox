import {
  SUBVOXEL_UNITS_PER_BLOCK,
  type InteriorPropSpec,
  type InteriorRoomInput,
  type StructureOpeningMeta,
  type SubVoxelBoxIR,
} from '../contract';
import { strip, type TileTuple, type WallSpan } from './shellTypes';
import { openingWallCellSpan } from './shellTrim';
import { isWallCellFree } from './millwork';
import type { IntVec3 } from '../../../project/structure/contract';
import { type StructureCatalog } from '../tiles';

type WallInput = InteriorRoomInput & {
  readonly clear: (box: SubVoxelBoxIR) => boolean;
  readonly fixture_tint: string;
  readonly art: string;
  readonly display_tile: string;
  readonly metal: string;
  readonly highlight: string;
  readonly emissive: string;
};

type StripPart = readonly [
  suffix: string,
  span: readonly [number, number, number, number, number, number?],
  tile: string,
  layer?: 'emissive',
  tint?: string,
];

const emitParts = (
  prefix: string,
  wc: WallSpan,
  u0: number,
  y0: number,
  tag: string,
  parts: readonly StripPart[],
  out: SubVoxelBoxIR[],
  contactShade?: boolean,
): void => {
  for (const [suf, [a, b, ya, yb, d, back], tile, layer, tint] of parts) {
    const s = strip(
      `${prefix}_${suf}`,
      wc,
      back === undefined
        ? [u0 + a, u0 + b, y0 + ya, y0 + yb, d]
        : [u0 + a, u0 + b, y0 + ya, y0 + yb, d, back],
      tile,
      tag,
      layer,
      tint,
    );
    out.push(contactShade === undefined ? s : { ...s, contactShade });
  }
};

const emitSconce = (
  wc: WallSpan,
  u: number,
  fy: number,
  p: TileTuple,
  i: WallInput,
  out: SubVoxelBoxIR[],
) =>
  emitParts(
    `ws_${wc.wall}_${u}`,
    wc,
    u * SUBVOXEL_UNITS_PER_BLOCK,
    fy,
    'wall_sconce',
    [
      ['bp', [6.5, 9.5, 33, 40, 0.9], p[4]],
      ['arm', [7.3, 8.7, 35, 36.2, 1.75, 0.85], i.metal],
      ['gl', [6.7, 9.3, 36.2, 39.5, 1.95, 0.9], i.emissive, 'emissive', i.fixture_tint],
      ['cp', [6.3, 9.7, 39.5, 40.5, 1.98, 0.75], i.metal],
    ],
    out,
    false,
  );

const emitFocalTapestry = (
  wc: WallSpan,
  u: number,
  fy: number,
  p: TileTuple,
  i: WallInput,
  out: SubVoxelBoxIR[],
) =>
  emitParts(
    `wt_${wc.wall}_${u}`,
    wc,
    u * SUBVOXEL_UNITS_PER_BLOCK,
    fy,
    'wall_frame',
    [
      ['rod', [2.0, 14.0, 43.0, 44.2, 1.4], i.metal],
      ['fr', [3.0, 13.0, 31.0, 43.0, 1.1], p[2]],
      ['art', [4.2, 11.8, 32.2, 41.8, 1.5, 1.0], i.art],
      ['crest', [6.5, 9.5, 35.5, 38.5, 1.8, 1.4], i.highlight],
    ],
    out,
  );

const emitHangingRail = (
  wc: WallSpan,
  u: number,
  fy: number,
  p: TileTuple,
  i: WallInput,
  out: SubVoxelBoxIR[],
) =>
  emitParts(
    `wkr_${wc.wall}_${u}`,
    wc,
    u * SUBVOXEL_UNITS_PER_BLOCK,
    fy,
    'wall_rail',
    [
      ['bar', [1.5, 14.5, 39.5, 40.8, 2.2], i.metal],
      ['pl', [1.5, 14.5, 34.0, 35.4, 3.8], p[2]],
      ['it', [6.8, 8.8, 35.4, 38.4, 3.2, 1.0], i.display_tile],
    ],
    out,
  );

const emitHookRack = (
  wc: WallSpan,
  u: number,
  fy: number,
  p: TileTuple,
  i: WallInput,
  out: SubVoxelBoxIR[],
) =>
  emitParts(
    `wtr_${wc.wall}_${u}`,
    wc,
    u * SUBVOXEL_UNITS_PER_BLOCK,
    fy,
    'wall_hooks',
    [
      ['bd', [1.5, 14.5, 34.5, 37.5, 1.2], p[2]],
      ['t1', [3.0, 4.2, 29.5, 36.5, 1.8, 1.0], i.metal],
      ['t2', [7.4, 8.6, 30.0, 36.5, 1.8, 1.0], i.metal],
      ['t3', [11.4, 12.8, 31.0, 36.5, 1.8, 1.0], i.metal],
    ],
    out,
  );

const emitShelf = (
  wc: WallSpan,
  u: number,
  sy: number,
  p: TileTuple,
  i: WallInput,
  out: SubVoxelBoxIR[],
) =>
  emitParts(
    `wsh_${wc.wall}_${u}`,
    wc,
    u * SUBVOXEL_UNITS_PER_BLOCK,
    sy,
    'wall_shelf',
    [
      ['bl', [2.6, 3.8, 0, 1.8, 3.4], i.metal],
      ['br', [12.2, 13.4, 0, 1.8, 3.4], i.metal],
      ['pl', [2.0, 14.0, 1.8, 3.2, 4.2], p[2]],
      ['it', [4.2, 6.6, 3.2, 6.4, 3.6, 1.0], i.display_tile],
    ],
    out,
  );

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
  openings: readonly StructureOpeningMeta[],
): readonly number[] =>
  openings.flatMap((op) => {
    if (op.side !== wc.wall || (op.kind !== 'door' && op.kind !== 'arch')) return [];
    const [u0, u1] = openingWallCellSpan(op, wc.alongX);
    return [u0 - 1, u1 + 1];
  });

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
    const parts: SubVoxelBoxIR[] = [];
    emitSconce(wc, flank, fy, p, input, parts);
    if (!parts.every(input.clear)) continue;
    out.push(...parts);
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
  const fy = (input.bounds_from[1] + 1) * SUBVOXEL_UNITS_PER_BLOCK;
  const finish = input.program?.finish;
  let sconces = 0;
  for (const prop of props) {
    if (prop.against !== 'wall') continue;
    const cu = propCenterUOnWall(prop, wc, input.bounds_from, input.bounds_to);
    if (cu === null) continue;
    if (finish?.focal_art !== false && isWallCellFree(wc, cu, input, wallSkipCells, used)) {
      const parts: SubVoxelBoxIR[] = [];
      const emit = finish?.hanging_rail ? emitHangingRail : emitFocalTapestry;
      emit(wc, cu, fy, p, input, parts);
      if (parts.every(input.clear)) {
        out.push(...parts);
        used.add(cu);
      }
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
  const u0 = u * SUBVOXEL_UNITS_PER_BLOCK;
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
    emitBarnLoftLadder(wc, u, fy, input.bounds_to[1] * SUBVOXEL_UNITS_PER_BLOCK, p, out);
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
  if (input.bounds_to[1] * SUBVOXEL_UNITS_PER_BLOCK - fy < 56) return 'skip';
  emitShelf(wc, u, fy + 38, p, input, out);
  return 'other';
};

const markMountedWallProps = (
  wc: WallSpan,
  input: WallInput,
  props: readonly InteriorPropSpec[],
  used: Set<number>,
): boolean => {
  let hasWallLight = false;
  for (const prop of props) {
    if (prop.mount_on !== 'wall') continue;
    const cu = propCenterUOnWall(prop, wc, input.bounds_from, input.bounds_to);
    if (cu === null) continue;
    const [wB, dB] = prop.size ?? [1, 1];
    const span = wc.alongX
      ? prop.facing === 'east' || prop.facing === 'west'
        ? dB
        : wB
      : prop.facing === 'east' || prop.facing === 'west'
        ? wB
        : dB;
    const half = Math.max(0, Math.floor(span * 0.5));
    for (let u = cu - half; u <= cu + half; u += 1) used.add(u);
    if (prop.profile?.activities.includes('illuminate')) hasWallLight = true;
  }
  return hasWallLight;
};

const placeWallFocalAndFlanks = (
  wc: WallSpan,
  input: WallInput,
  props: readonly InteriorPropSpec[],
  p: TileTuple,
  wallSkipCells: ReadonlySet<number>,
  out: SubVoxelBoxIR[],
): void => {
  const fy = (input.bounds_from[1] + 1) * SUBVOXEL_UNITS_PER_BLOCK;
  const used = new Set<number>();
  const hasAuthoredWallLight = markMountedWallProps(wc, input, props, used);
  let sconces = hasAuthoredWallLight
    ? 2
    : placePropFocalDecor(wc, input, props, p, wallSkipCells, used, out);
  if (hasAuthoredWallLight) {
    placePropFocalDecor(wc, input, props, p, wallSkipCells, used, out);
  }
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
    const parts: SubVoxelBoxIR[] = [];
    const res = emitWallFixtureAt(wc, u, fy, input, p, placedUtil, sconces, parts);
    if (res === 'skip' || !parts.every(input.clear)) continue;
    out.push(...parts);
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
  clear: WallInput['clear'],
): readonly SubVoxelBoxIR[] => {
  const [from, to] = [input.bounds_from, input.bounds_to];
  if (to[1] * SUBVOXEL_UNITS_PER_BLOCK - (from[1] + 1) * SUBVOXEL_UNITS_PER_BLOCK < 48) return [];
  const out: SubVoxelBoxIR[] = [];
  const style = catalog.style(input.style_dna.arch);
  const trim = catalog.trim.profiles[style.trim_profile];
  if (!trim) {
    throw new Error(`Unknown trim profile "${style.trim_profile}" for room "${input.room_id}".`);
  }
  const { art, display_tile, metal, highlight_tile: highlight } = style.furnishings;
  const wallInput: WallInput = {
    ...input,
    clear,
    art,
    display_tile,
    metal,
    highlight,
    emissive: trim.opening.pane_tile,
    fixture_tint: catalog.mood(input.style_dna.mood).fixture_tint,
  };
  for (const wc of walls) placeWallFocalAndFlanks(wc, wallInput, props, p, wallSkipCells, out);
  return out.map((box) => ({ ...box, fixture: 'mounted' }));
};
