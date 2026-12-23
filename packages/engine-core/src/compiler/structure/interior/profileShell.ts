/**
 * The one box language of the interior: a pack profile lists anchored boxes, and every layer
 * (floor, walls, ceiling, partition, railing, alcove) places them into its own frame.
 */
import type { SurfaceSlot } from '../../../project/structure/interiorDef';
import { SUBVOXEL_UNITS_PER_BLOCK, type SubVoxelBoxIR } from '../contract';
import type { BoxBounds6 } from './shellTypes';
import type { InteriorProfile } from './contract';

type ProfilePart = InteriorProfile['parts'][number];
type Fixture = NonNullable<SubVoxelBoxIR['fixture']>;

export interface ProfilePaint {
  readonly surfaces: Readonly<Record<SurfaceSlot, string>>;
  readonly glow?: string;
}

/** One placed box of a part, in frame coordinates [u0, y0, v0, u1, y1, v1]. */
interface PartBox {
  readonly part: ProfilePart;
  readonly key: string;
  readonly at: BoxBounds6;
}

type Extent = readonly [number, number, number];

const end = (part: ProfilePart, extent: Extent, hi: 0 | 1): readonly [number, number, number] => [
  part.u_at[hi] * extent[0] + part.u[hi],
  part.y_at[hi] * extent[1] + part.y[hi],
  part.v_at[hi] * extent[2] + part.v[hi],
];

/** Offsets of one axis: the anchored ends once, or the offsets repeated along the extent. */
const repeats = (
  part: ProfilePart,
  axis: 0 | 1,
  extent: number,
  once: readonly [number, number],
): readonly (readonly [number, number])[] => {
  const every = part.every[axis];
  if (every <= 0) return [once];
  const offsets = axis === 0 ? part.u : part.v;
  const out: (readonly [number, number])[] = [];
  for (let p = part.start[axis]; p <= extent - Math.max(part.start[axis], 1); p += every) {
    out.push([p + offsets[0], p + offsets[1]]);
  }
  return out;
};

/** A rising box becomes steps across v, never a slope. */
const steps = (at: BoxBounds6, rise: number): readonly BoxBounds6[] => {
  if (rise === 0) return [at];
  const [u0, y0, v0, u1, y1, v1] = at;
  const count = Math.max(4, Math.round((v1 - v0) / 8));
  return Array.from({ length: count }, (_, i): BoxBounds6 => {
    const lift = ((rise > 0 ? i : count - 1 - i) * Math.abs(rise)) / count;
    const [a, b] = [v0 + (i / count) * (v1 - v0), v0 + ((i + 1) / count) * (v1 - v0)];
    return [u0, y0 + lift, a, u1, y1 + lift, b];
  });
};

/** Every box the parts draw in a frame of the given length, height and width. */
export const partBoxes = (
  parts: readonly ProfilePart[],
  extent: Extent,
  variant = 0,
): readonly PartBox[] => {
  const variants = 1 + Math.max(0, ...parts.map((part) => part.variant ?? 0));
  const out: PartBox[] = [];
  for (const [index, part] of parts.entries()) {
    if (part.variant !== undefined && part.variant !== variant % variants) continue;
    if (part.min.some((least, axis) => extent[axis]! < least)) continue;
    const [lo, hi] = [end(part, extent, 0), end(part, extent, 1)];
    let n = 0;
    for (const [u0, u1] of repeats(part, 0, extent[0], [lo[0], hi[0]])) {
      for (const [v0, v1] of repeats(part, 1, extent[2], [lo[2], hi[2]])) {
        for (const at of steps([u0, lo[1], v0, u1, hi[1], v1], part.rise)) {
          if (at[3] > at[0] && at[4] > at[1] && at[5] > at[2]) {
            out.push({ part, key: `${index}_${n++}`, at });
          }
        }
      }
    }
  }
  return out;
};

interface PaintSpec {
  readonly id: string;
  readonly tag: string;
  readonly fixture: Fixture;
  /** Shell layers never collide; volume layers collide unless they are doors or recesses. */
  readonly solid?: boolean;
  readonly odd?: boolean;
  readonly zone?: string;
}

export const paintBox = (
  { part }: PartBox,
  bounds: BoxBounds6,
  paint: ProfilePaint,
  spec: PaintSpec,
): SubVoxelBoxIR => {
  const fixture = part.role ?? spec.fixture;
  const layer = part.layer ?? (part.glow ? 'emissive' : 'opaque');
  const slot = spec.odd ? (part.odd_tile ?? part.tile) : part.tile;
  const tint =
    (part.glow ? paint.glow : undefined) ?? (spec.odd ? (part.odd_tint ?? part.tint) : part.tint);
  return {
    id: spec.id,
    from_16: [bounds[0], bounds[1], bounds[2]],
    to_16: [bounds[3], bounds[4], bounds[5]],
    tile_id: paint.surfaces[slot],
    layer,
    collides: Boolean(spec.solid) && fixture !== 'door' && fixture !== 'recess',
    contactShade: part.shade,
    lightSource: layer === 'emissive',
    fixture,
    semantic_tag: spec.tag,
    ...(tint ? { color_tint: tint } : {}),
    ...(part.flat ? { skip_mask: 15 } : {}),
    ...(spec.zone ? { zone_id: spec.zone } : {}),
  };
};

/**
 * Cuts a box into the runs whose block columns are all free, along its longer floor side. An
 * area box wider than one block is cut row by row. An untouched box keeps its id.
 */
export const clipByColumns = (
  box: SubVoxelBoxIR,
  blocked: (x: number, z: number) => boolean,
): readonly SubVoxelBoxIR[] => {
  const [from, to] = [box.from_16, box.to_16];
  const u = SUBVOXEL_UNITS_PER_BLOCK;
  const axis = to[0] - from[0] >= to[2] - from[2] ? 0 : 2;
  const cross = axis === 0 ? 2 : 0;
  const cells = (a: number, b: number) => [Math.floor(a / u), Math.floor((b - 0.01) / u)] as const;
  const [first, last] = cells(from[axis], to[axis]);
  const [c0, c1] = cells(from[cross], to[cross]);
  const rows = Array.from({ length: c1 - c0 + 1 }, (_, i) => c0 + i);
  const open = Array.from({ length: last - first + 1 }, (_, i) =>
    rows.every((row) => !blocked(axis === 0 ? first + i : row, axis === 0 ? row : first + i)),
  );
  if (open.every(Boolean)) return [box];
  const part = (on: 0 | 2, lo: number, hi: number, id: number): SubVoxelBoxIR => {
    const moved = (p: typeof from, v: number): typeof from =>
      on === 0 ? [v, p[1], p[2]] : [p[0], p[1], v];
    return {
      ...box,
      id: `${box.id}_${id}`,
      from_16: moved(from, Math.max(from[on], lo * u)),
      to_16: moved(to, Math.min(to[on], hi * u)),
    };
  };
  if (to[cross] - from[cross] > u) {
    return rows
      .map((row) => part(cross, row, row + 1, row))
      .flatMap((row) => clipByColumns(row, blocked));
  }
  const out: SubVoxelBoxIR[] = [];
  for (let i = 0, start = -1; i <= open.length; i += 1) {
    if (open[i] && start < 0) start = i;
    if (open[i] || start < 0) continue;
    out.push(part(axis, first + start, first + i, first + start));
    start = -1;
  }
  return out;
};
