import { type LocalBoxSpec, slabBoxSpec } from '../mesh/shapes';
import { EAVE_BOARDS } from './profile';
import { type StripSpec } from './emit';
import { isInteriorRoomAirCell, nativeVoxelAt, packVoxelKey, PERP_DIRS } from '../spatial';
import type { CardinalFacing } from '../../../project/structure/contract';
import { chimneyCapSpecs } from '../mesh/subvoxel';
import { CARDINALS, OPPOSITE, OUTWARD } from '../spatial';
import {
  orderedRows,
  resolveTrimProfileAt,
  type RoofCandidates,
  type TrimCtx,
  type V3,
} from './context';
import {
  DIR_BIT,
  emitTrimBox,
  emitTrimSpecs,
  emitTrimStrip,
  splitTrimRun,
  trimSolid,
  trimVox,
} from './emit';
import type { TrimProfile } from './profile';

const emitEaveRunDetail = (
  t: TrimCtx,
  dir: CardinalFacing,
  at: (u: number) => V3,
  u0: number,
  u1: number,
  prof: TrimProfile,
): number => {
  const c = prof.slots.crown;
  const span = (u1 - u0 + 1) * 16;
  const { depth, bottom, top } = EAVE_BOARDS[c.eaveStyle];
  const fascia: StripSpec = [depth, 0, span, bottom, top, c.eaveTile];
  if (c.eaveStyle === 'sleek_fascia') {
    return (
      emitTrimStrip(t, at(u0), dir, [1.2, 0, span, 1.5, bottom, c.bracketTile]) +
      emitTrimStrip(t, at(u0), dir, fascia)
    );
  }
  let sub = emitTrimStrip(t, at(u0), dir, fascia);
  if (c.eaveStyle === 'dentil_course') {
    for (let k = u0; k <= u1; k += 1) {
      sub +=
        emitTrimStrip(t, at(k), dir, [1.6, 2, 6, 0, bottom, c.bracketTile, DIR_BIT.up]) +
        emitTrimStrip(t, at(k), dir, [1.6, 10, 14, 0, bottom, c.bracketTile, DIR_BIT.up]);
    }
    return sub;
  }
  const step = c.eaveStyle === 'armored_eave' ? 3 : 2;
  const [dTail, uA, uB] = c.eaveStyle === 'armored_eave' ? [2.5, 5, 11] : [3.2, 6, 10];
  for (let k = u0; k <= u1; k += step) {
    sub += emitTrimStrip(t, at(k), dir, [dTail, uA, uB, 0, bottom, c.bracketTile, DIR_BIT.up]);
  }
  return sub;
};

const emitEaveRow = (
  t: TrimCtx,
  dir: CardinalFacing,
  ax: boolean,
  y: number,
  fixed: number,
  offsets: readonly number[],
): number => {
  const at = (u: number): V3 => [ax ? u : fixed, y, ax ? fixed : u];
  const [ox, oz] = OUTWARD[dir];
  const exposed = (u: number) => {
    const [x, , z] = at(u);
    return trimVox(t, x + ox, y, z + oz) <= 0 && trimVox(t, x + ox, y - 1, z + oz) <= 0;
  };
  let count = 0;
  for (let i = 0; i < offsets.length; i++) {
    const start = offsets[i]!;
    if (!exposed(start)) continue;
    let end = start;
    while (offsets[i + 1] === end + 1 && exposed(end + 1)) {
      i++;
      end++;
    }
    count += splitTrimRun(t, at, start, end, 'crown', (lo, hi, prof) =>
      emitEaveRunDetail(t, dir, at, lo, hi, prof),
    );
  }
  return count;
};

const emitBargeboardCell = (t: TrimCtx, x: number, y: number, z: number): number => {
  const v = trimVox(t, x, y, z);
  const cached = t.ctx.parsedStates[v]!;
  const occSkip =
    (trimVox(t, x, y - 1, z) > 0 ? DIR_BIT.down : 0) |
    (trimVox(t, x, y + 1, z) > 0 ? DIR_BIT.up : 0);
  const crown = resolveTrimProfileAt(t.ctx.grid, x, y, z, t.profile).slots.crown;
  const { depth, bottom, top } = EAVE_BOARDS[crown.eaveStyle];
  let count = 0;
  for (const perp of PERP_DIRS[OPPOSITE[cached.facing]]) {
    const [px, pz] = OUTWARD[perp];
    if (trimVox(t, x + px, y, z + pz) <= 0 && trimVox(t, x - px, y, z - pz) > 0) {
      count += emitTrimStrip(t, [x, y, z], perp, [
        depth,
        0,
        16,
        0,
        top - bottom,
        crown.eaveTile,
        occSkip,
      ]);
      if (trimVox(t, x, y - 1, z) <= 0) {
        count += emitTrimStrip(t, [x, y, z], perp, [2.8, 5.5, 10.5, 0, 2.6, crown.bracketTile]);
      }
    }
  }
  return count;
};

export const emitRoofEavesAndBargeboards = (
  t: TrimCtx,
  stairs: RoofCandidates['stairs'],
): number => {
  let count = 0;
  for (const [y, layer] of stairs) {
    for (const dir of CARDINALS) {
      const rows = layer.rows.get(dir);
      if (!rows) continue;
      for (const [v, offsets] of orderedRows(rows))
        count += emitEaveRow(t, dir, OUTWARD[dir][1] !== 0, y, v, offsets);
    }
    for (const [x, , z] of layer.cells) count += emitBargeboardCell(t, x, y, z);
  }
  return count;
};

const emitChimneyCell = (t: TrimCtx, x: number, y: number, z: number): number => {
  const v = trimVox(t, x, y, z);
  const desc = t.ctx.descriptors[v]!;
  if (nativeVoxelAt(t.ctx.grid, x, y - 1, z) !== v || nativeVoxelAt(t.ctx.grid, x, y - 2, z) !== v)
    return 0;
  let openSides = 0;
  for (const c of CARDINALS)
    if (trimVox(t, x + OUTWARD[c][0], y, z + OUTWARD[c][1]) <= 0) openSides += 1;
  if (openSides < 3) return 0;
  const ab = trimVox(t, x, y + 1, z);
  const onSlab =
    nativeVoxelAt(t.ctx.grid, x, y + 1, z) > 0 &&
    t.ctx.descriptors[ab]!.shape === 'slab' &&
    trimVox(t, x, y + 2, z) <= 0;
  if (ab > 0 && !onSlab) return 0;
  const specs = chimneyCapSpecs(desc.top, t.profile.slots.details.pipeTile, onSlab);
  return emitTrimSpecs(t, [x, y + 1, z], specs, DIR_BIT.down, [x, onSlab ? y + 2 : y + 1, z]);
};

export const emitChimneyCaps = (t: TrimCtx, bricks: RoofCandidates['bricks']): number => {
  let count = 0;
  for (const [x, y, z] of bricks) count += emitChimneyCell(t, x, y, z);
  return count;
};

const ridgeTop = (t: TrimCtx, x: number, y: number, z: number) => {
  const v = nativeVoxelAt(t.ctx.grid, x, y, z);
  if (v <= 0 || trimVox(t, x, y + 1, z) > 0) return null;
  const shape = t.ctx.descriptors[v]!.shape;
  if (shape === 'full') return y + 1;
  if (shape !== 'slab') return null;
  const box = slabBoxSpec(t.ctx.parsedStates[v]!.parsed.properties);
  return box.from[1] === 0 ? y + box.to[1] / 16 : null;
};

const emitRidgeFinial = (
  t: TrimCtx,
  pos: V3,
  smp: V3,
  axisX: boolean,
  atStart: boolean,
  baseY: number,
  prof: TrimProfile,
): number => {
  const [a0, a1] = atStart ? [1, 5] : [11, 15];
  const spec: LocalBoxSpec = {
    from: [axisX ? a0 : 6, baseY, axisX ? 6 : a0],
    to: [axisX ? a1 : 10, baseY + 4.2, axisX ? 10 : a1],
    layer: prof.accentLayer,
    tileOverride: prof.slots.crown.finialTile,
  };
  return emitTrimBox(t, pos, smp, spec, DIR_BIT.down);
};

const emitRidgeFinials = (
  t: TrimCtx,
  p0: V3,
  p1: V3,
  y: number,
  emitY: number,
  yBase: number,
  axisX: boolean,
  hasEnd: boolean,
  prof: TrimProfile,
): number => {
  const [dx, dz] = [axisX ? 1 : 0, axisX ? 0 : 1];
  let count = 0;
  if (trimVox(t, p0[0] - dx, y, p0[2] - dz) <= 0) {
    count += emitRidgeFinial(
      t,
      [p0[0], emitY, p0[2]],
      [p0[0], emitY, p0[2]],
      axisX,
      true,
      yBase + 3.2,
      prof,
    );
  }
  if (hasEnd && trimVox(t, p1[0] + dx, y, p1[2] + dz) <= 0) {
    count += emitRidgeFinial(
      t,
      [p1[0], emitY, p1[2]],
      [p1[0], emitY, p1[2]],
      axisX,
      false,
      yBase + 3.2,
      prof,
    );
  }
  return count;
};

const emitRidgeRun = (
  t: TrimCtx,
  axisX: boolean,
  y: number,
  fixed: number,
  u0: number,
  u1: number,
  top: number,
  hasEnd: boolean,
): number => {
  const at = (u: number): V3 => [axisX ? u : fixed, y, axisX ? fixed : u];
  const [p0, p1] = [at(u0), at(u1)];
  if (top >= t.ctx.maxY) return 0;
  const emitY = Math.floor(top);
  const yBase = (top - emitY) * 16;
  const mid = at(Math.floor((u0 + u1) / 2));
  const prof = resolveTrimProfileAt(t.ctx.grid, mid[0], y, mid[2], t.profile);
  const span = (u1 - u0 + 1) * 16;
  const beamSpec: LocalBoxSpec = {
    from: [axisX ? 0 : 4.5, yBase, axisX ? 4.5 : 0],
    to: [axisX ? span : 11.5, yBase + 3.2, axisX ? 11.5 : span],
    layer: 'opaque',
    tileOverride: prof.slots.crown.ridgeBeamTile,
  };
  return (
    emitTrimBox(t, [p0[0], emitY, p0[2]], [mid[0], emitY, mid[2]], beamSpec, DIR_BIT.down) +
    emitRidgeFinials(t, p0, p1, y, emitY, yBase, axisX, hasEnd, prof)
  );
};

type Stairs = RoofCandidates['stairs'];

// The stair index uses outward directions. Either flank can be one level lower.
function flanks(stairs: Stairs, y: number, dir: CardinalFacing, offset: number) {
  const rows = new Map<number, Set<number>>();
  for (const level of [y - 1, y]) {
    for (const [fixed, cells] of stairs.get(level)?.rows.get(dir) ?? []) {
      const v = fixed + offset;
      const row = rows.get(v) ?? new Set<number>();
      for (const u of cells) row.add(u);
      rows.set(v, row);
    }
  }
  return rows;
}

function ridgeCells(
  t: TrimCtx,
  y: number,
  axisX: boolean,
  v: number,
  row: Set<number>,
  opposite: Set<number>,
  seen: Set<number>,
) {
  const cells: { u: number; top: number }[] = [];
  for (const u of row) {
    if (!opposite.has(u)) continue;
    const x = axisX ? u : v,
      z = axisX ? v : u;
    const key = packVoxelKey(x, y, z);
    if (seen.has(key)) continue;
    const top = ridgeTop(t, x, y, z);
    if (top === null) continue;
    seen.add(key);
    cells.push({ u, top });
  }
  return cells.sort((a, b) => a.u - b.u);
}

function emitRidgeRow(
  t: TrimCtx,
  y: number,
  axisX: boolean,
  v: number,
  row: Set<number>,
  opposite: Set<number>,
  seen: Set<number>,
) {
  let count = 0;
  const cells = ridgeCells(t, y, axisX, v, row, opposite, seen);
  for (let i = 0; i < cells.length; i++) {
    const { u: start, top } = cells[i]!;
    const hasPrevious = cells[i - 1]?.u === start - 1;
    while (cells[i + 1]?.u === cells[i]!.u + 1 && cells[i + 1]!.top === top) i++;
    const end = cells[i]!.u;
    const hasEnd = cells[i + 1]?.u !== end + 1 && (hasPrevious || end > start);
    count += emitRidgeRun(t, axisX, y, v, start, end, top, hasEnd);
  }
  return count;
}

function emitRidgeAxisAtY(
  t: TrimCtx,
  y: number,
  axisX: boolean,
  stairs: Stairs,
  seen: Set<number>,
) {
  const low = flanks(stairs, y, axisX ? 'north' : 'west', 1);
  if (!low.size) return 0;
  const high = flanks(stairs, y, axisX ? 'south' : 'east', -1);
  let count = 0;
  for (const [v, row] of orderedRows(low)) {
    const opposite = high.get(v);
    if (!opposite) continue;
    count += emitRidgeRow(t, y, axisX, v, row, opposite, seen);
  }
  return count;
}

function emitRidgeCrests(t: TrimCtx, stairs: Stairs) {
  const levels = new Set<number>();
  for (const y of stairs.keys()) {
    levels.add(y);
    levels.add(y + 1);
  }
  const seen = new Set<number>();
  let count = 0;
  for (const y of [...levels].sort((a, b) => a - b)) {
    if (y < 2 || y >= t.ctx.maxY) continue;
    count += emitRidgeAxisAtY(t, y, true, stairs, seen);
    count += emitRidgeAxisAtY(t, y, false, stairs, seen);
  }
  return count;
}

const isParapetCandidate = (t: TrimCtx, x: number, y: number, z: number): TrimProfile | null => {
  if (y < 1 || y + 1 >= t.ctx.maxY) return null;
  if (!trimSolid(t, x, y, z) || trimVox(t, x, y + 1, z) > 0 || !trimSolid(t, x, y - 1, z))
    return null;
  const desc = t.ctx.descriptors[trimVox(t, x, y, z)]!;
  if (desc.chimney) return null;
  for (const dir of CARDINALS) {
    const nv = nativeVoxelAt(t.ctx.grid, x + OUTWARD[dir][0], y, z + OUTWARD[dir][1]);
    if (nv > 0 && t.ctx.descriptors[nv]!.shape === 'stair') return null;
  }
  const prof = resolveTrimProfileAt(t.ctx.grid, x, y, z, t.profile);
  return prof.slots.crown.parapetStyle === 'none' ? null : prof;
};

const exposedMask = (t: TrimCtx, x: number, y: number, z: number): number => {
  let mask = 0;
  for (const dir of CARDINALS) {
    const [ox, oz] = OUTWARD[dir];
    if (
      trimVox(t, x + ox, y, z + oz) <= 0 &&
      !isInteriorRoomAirCell(t.ctx.grid, x + ox, y, z + oz)
    ) {
      mask |= DIR_BIT[dir];
    }
  }
  return mask;
};

const cornerAxisSpan = (neg: boolean, pos: boolean): readonly [number, number] =>
  neg ? [-1.5, 5.5] : pos ? [10.5, 17.5] : [5, 11];

const emitParapetCornerAccent = (t: TrimCtx, pos: V3, exp: number, prof: TrimProfile): number => {
  const n = (exp & DIR_BIT.north) !== 0;
  const s = (exp & DIR_BIT.south) !== 0;
  const e = (exp & DIR_BIT.east) !== 0;
  const w = (exp & DIR_BIT.west) !== 0;
  if (!(w || e) || !(n || s)) return 0;
  const [x0, x1] = cornerAxisSpan(w, e);
  const [z0, z1] = cornerAxisSpan(n, s);
  const cornerSpec: LocalBoxSpec = {
    from: [x0, 2.2, z0],
    to: [x1, 4.4, z1],
    layer: prof.accentLayer,
    tileOverride: prof.slots.crown.copingAccentTile,
  };
  return emitTrimBox(t, pos, pos, cornerSpec, DIR_BIT.down);
};

const emitParapetCell = (
  t: TrimCtx,
  x: number,
  y: number,
  z: number,
  prof: TrimProfile,
  columns: ReadonlyMap<number, number>,
): number => {
  const exp = exposedMask(t, x, y, z);
  if (exp === 0) return 0;
  const crown = prof.slots.crown;
  const pos: V3 = [x, y + 1, z];
  const capSpec: LocalBoxSpec = {
    from: [(exp & DIR_BIT.west) !== 0 ? -1.2 : 0, 0, (exp & DIR_BIT.north) !== 0 ? -1.2 : 0],
    to: [(exp & DIR_BIT.east) !== 0 ? 17.2 : 16, 2.2, (exp & DIR_BIT.south) !== 0 ? 17.2 : 16],
    layer: 'opaque',
    tileOverride: crown.copingTile,
  };
  let skip = DIR_BIT.down;
  for (const dir of CARDINALS) {
    if ((exp & DIR_BIT[dir]) !== 0) continue;
    const [ox, oz] = OUTWARD[dir];
    if (y < (columns.get((z + oz) * t.ctx.grid.size[0] + x + ox) ?? Infinity)) continue;
    if (isParapetCandidate(t, x + ox, y, z + oz) && exposedMask(t, x + ox, y, z + oz) !== 0) {
      skip |= DIR_BIT[dir];
    }
  }
  return emitTrimBox(t, pos, pos, capSpec, skip) + emitParapetCornerAccent(t, pos, exp, prof);
};

function parapetColumns(t: TrimCtx) {
  const [w, , d] = t.ctx.grid.size;
  const columns = new Map<number, number>();

  for (const room of t.ctx.grid.rooms) {
    if (!room.enclosed || room.to[1] >= t.ctx.maxY - 1) continue;
    for (let z = Math.max(0, room.from[2] - 1); z <= Math.min(d - 1, room.to[2] + 1); z++) {
      for (let x = Math.max(0, room.from[0] - 1); x <= Math.min(w - 1, room.to[0] + 1); x++) {
        const key = z * w + x;
        columns.set(key, Math.min(columns.get(key) ?? Infinity, room.to[1]));
      }
    }
  }
  return columns;
}

function emitParapetCopings(t: TrimCtx) {
  const [w] = t.ctx.grid.size;
  const columns = parapetColumns(t);
  if (!columns.size) return 0;
  const starts = new Map<number, number[]>();
  let count = 0;
  for (const [cell, y] of columns) {
    const start = Math.max(2, y);
    const list = starts.get(start) ?? [];
    list.push(cell);
    starts.set(start, list);
  }
  const cells: number[] = [];
  for (let y = 2; y < t.ctx.maxY - 1; y++) {
    const added = starts.get(y);
    if (added) {
      for (const cell of added) cells.push(cell);
      cells.sort((a, b) => a - b);
    }
    for (const cell of cells) {
      const x = cell % w,
        z = Math.floor(cell / w);
      const prof = isParapetCandidate(t, x, y, z);
      if (prof) count += emitParapetCell(t, x, y, z, prof, columns);
    }
  }
  return count;
}

export const emitRoofCrowns = (t: TrimCtx, stairs: Stairs) =>
  emitRidgeCrests(t, stairs) + emitParapetCopings(t);
