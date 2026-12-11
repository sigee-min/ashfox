import type { CardinalFacing } from '../../../project/structure/contract';
import {
  SUBVOXEL_UNITS_PER_BLOCK,
  type AlcoveKind,
  type AlcoveVolumeSpec,
  type InteriorRoomInput,
  type SubVoxelBoxIR,
} from './contract';
import { resolveRoomProfile } from './roomProfile';

const U = SUBVOXEL_UNITS_PER_BLOCK;

export type ProjectedAlcoveForm = 'fireplace' | 'altar' | 'niche';

export interface ProjectedAlcoveSpan {
  readonly form: ProjectedAlcoveForm;
  readonly u0: number;
  readonly u1: number;
  readonly y0: number;
  readonly y1: number;
  readonly uMin: number;
  readonly uMax: number;
  readonly projDepth: number;
}

const PROJECTED_ALCOVE_MIN_SPAN: Readonly<Record<ProjectedAlcoveForm, readonly [number, number]>> =
  {
    fireplace: [14, 16],
    altar: [12, 27],
    niche: [4, 6],
  };

const projectedAlcoveForm = (kind: AlcoveKind): ProjectedAlcoveForm => {
  if (kind === 'fireplace') return 'fireplace';
  if (kind === 'altar' || kind === 'shrine') return 'altar';
  return 'niche';
};

/** Single canonical clipped-span policy for projected alcove and hearth emitters. */
export const resolveProjectedAlcoveSpan = (
  room: InteriorRoomInput,
  spec: AlcoveVolumeSpec,
  ax: boolean,
  u0: number,
  u1: number,
  y0: number,
  y1: number,
): ProjectedAlcoveSpan | null => {
  const form = projectedAlcoveForm(spec.alcove_kind);
  const effY0 =
    form === 'niche' && (spec.y_offset_16 ?? 0) === 0 && y1 - y0 >= 2 * U ? y0 + 12 : y0;
  const [minU, minY] = PROJECTED_ALCOVE_MIN_SPAN[form];
  if (u1 - u0 < minU || y1 - effY0 < minY) return null;
  const projDepth =
    form === 'fireplace'
      ? Math.min(10, Math.max(6, spec.depth_16 ?? 8))
      : form === 'altar'
        ? Math.min(10, Math.max(7, spec.depth_16 ?? 8))
        : Math.min(8, Math.max(6, spec.depth_16 ?? 6));
  const uMin = ((ax ? room.bounds_from[0] : room.bounds_from[2]) + 1) * U;
  const uMax = (ax ? room.bounds_to[0] : room.bounds_to[2]) * U;
  return { form, u0, u1, y0: effY0, y1, uMin, uMax, projDepth };
};

interface HearthVolCtx {
  readonly room: InteriorRoomInput;
  readonly tile: string;
  readonly boxes: SubVoxelBoxIR[];
}

type B6 = readonly [number, number, number, number, number, number];
type Row = readonly [
  string,
  number,
  number,
  number,
  number,
  number,
  number,
  string,
  SubVoxelBoxIR['layer']?,
  string?,
];

const axBox = (
  ax: boolean,
  u0: number,
  y0: number,
  z0: number,
  u1: number,
  y1: number,
  z1: number,
): B6 => (ax ? [u0, y0, z0, u1, y1, z1] : [z0, y0, u0, z1, y1, u1]);

const spanInward = (
  wall: CardinalFacing,
  wallB: number,
  p0: number,
  p1: number,
): readonly [number, number] => {
  if (wall === 'north' || wall === 'west') {
    const inFace = (wallB + 1) * U;
    return [inFace + p0, inFace + p1];
  }
  const inFace = wallB * U;
  return [inFace - p1, inFace - p0];
};

const emitRows = (
  c: HearthVolCtx,
  spec: AlcoveVolumeSpec,
  ax: boolean,
  rows: readonly Row[],
  tagOverride?: string,
): void => {
  const tag = tagOverride ?? `alcove_${spec.alcove_kind}`;
  for (const [suf, u0, y0, z0, u1, y1, z1, tile, layer = 'opaque', tint] of rows) {
    const b = axBox(ax, u0, y0, z0, u1, y1, z1);
    c.boxes.push({
      id: `alc_${spec.id}_${suf}`,
      from_16: [b[0], b[1], b[2]],
      to_16: [b[3], b[4], b[5]],
      tile_id: tile,
      layer,
      semantic_tag: tag,
      ...(tint ? { color_tint: tint } : {}),
    });
  }
};

const emitFireboxCore = (
  c: HearthVolCtx,
  spec: AlcoveVolumeSpec,
  ax: boolean,
  wallB: number,
  u0: number,
  u1: number,
  y0: number,
  jambTop: number,
  projDepth: number,
): void => {
  const sp = (a: number, b: number) => spanInward(spec.wall, wallB, a, b);
  const [b0, b1] = sp(0, 2.2);
  const [fb0, fb1] = sp(2.2, 3.0);
  const [e0, e1] = sp(2.6, Math.min(projDepth - 1.2, 6.8));
  const [g0, g1] = sp(2.8, Math.min(projDepth - 0.8, 7.2));
  const mid = (u0 + u1) * 0.5;
  const solidCore: Row[] = [
    ['bk', u0 + 4.8, y0 + 3.2, b0, u1 - 4.8, jambTop, b1, 'deepslate_bricks'],
  ];
  const rows: Row[] = [
    ['fb', u0 + 6, y0 + 4, fb0, u1 - 6, jambTop - 2, fb1, 'iron_flue'],
    ['anl', u0 + 5.2, y0 + 3, g0, u0 + 6.4, y0 + 6.2, g1, 'iron_flue'],
    ['anr', u1 - 6.4, y0 + 3, g0, u1 - 5.2, y0 + 6.2, g1, 'iron_flue'],
    ['gr', u0 + 5.4, y0 + 4.2, g0, u1 - 5.4, y0 + 5.0, g1, 'iron_flue'],
    ['em', u0 + 5.6, y0 + 3.0, e0, u1 - 5.6, y0 + 5.0, e1, 'hearth_ember', 'emissive', '#ff5a14'],
    ['lga', u0 + 6.2, y0 + 4.8, e0, u1 - 6.2, y0 + 6.6, e0 + 2.0, 'dark_oak_planks'],
    [
      'flm',
      mid - 3.2,
      y0 + 6.4,
      e0 + 0.4,
      mid + 3.2,
      Math.min(jambTop - 3, y0 + 11.4),
      e1 - 0.4,
      'hearth_ember',
      'emissive',
      '#ffe680',
    ],
  ];
  if (jambTop >= y0 + 14 && u1 - u0 >= 18) {
    const [k0, k1] = sp(3.0, Math.min(projDepth - 1.5, 6.2));
    rows.push(
      ['arm', u0 + 4.5, jambTop - 3.6, k0, mid + 1.0, jambTop - 2.8, k0 + 1.0, 'iron_flue'],
      ['chn', mid - 0.5, jambTop - 6.8, k0 + 0.1, mid + 0.5, jambTop - 3.6, k0 + 0.9, 'iron_flue'],
      ['ktl', mid - 2.2, jambTop - 10.6, k0 - 0.6, mid + 2.2, jambTop - 6.8, k1, 'iron_flue'],
    );
  }
  emitRows(c, spec, ax, solidCore, spec.width_b >= 2 ? undefined : 'molding_hearth');
  emitRows(c, spec, ax, rows, 'clutter:hearth');
};

const hoodTierRows = (
  u0: number,
  u1: number,
  mantelTop: number,
  hoodTop: number,
  projDepth: number,
  sp: (a: number, b: number) => readonly [number, number],
): Row[] => {
  const hSpan = hoodTop - mantelTop;
  const [t1Top, t2Top] = [mantelTop + hSpan * 0.42, mantelTop + hSpan * 0.82];
  const [h1a, h1b] = sp(0, Math.max(4.5, projDepth - 1.0));
  const [h2a, h2b] = sp(0, Math.max(3.5, projDepth - 2.6));
  const [h3a, h3b] = sp(0, Math.max(4.2, projDepth - 1.8));
  return [
    ['hd1', u0 + 1.8, mantelTop, h1a, u1 - 1.8, t1Top, h1b, 'stone_bricks'],
    ['hd2', u0 + 3.6, t1Top, h2a, u1 - 3.6, t2Top, h2b, 'deepslate_bricks'],
    ['hd3', u0 + 2.8, t2Top, h3a, u1 - 2.8, hoodTop, h3b, 'stone_bricks'],
  ];
};

const mantelDecorRows = (
  u0: number,
  u1: number,
  jambTop: number,
  mantelTop: number,
  y1: number,
  projDepth: number,
  tile: string,
  sp: (a: number, b: number) => readonly [number, number],
): Row[] => {
  const [cb0, cb1] = sp(projDepth - 1.5, projDepth + 1.4);
  const rows: Row[] = [
    ['cbl', u0 + 0.5, jambTop - 3.0, cb0, u0 + 4.0, jambTop, cb1, tile],
    ['cbr', u1 - 4.0, jambTop - 3.0, cb0, u1 - 0.5, jambTop, cb1, tile],
  ];
  if (mantelTop + 3.8 <= y1) {
    const [mc0, mc1] = sp(projDepth - 0.4, projDepth + 1.4);
    rows.push(
      ['cdl', u0 + 1.2, mantelTop, mc0, u0 + 2.8, mantelTop + 2.6, mc1, 'gold_block'],
      [
        'cfl',
        u0 + 1.6,
        mantelTop + 2.6,
        mc0 + 0.4,
        u0 + 2.4,
        mantelTop + 3.8,
        mc1 - 0.4,
        'hearth_ember',
        'emissive',
        '#ffe680',
      ],
      ['cdr', u1 - 2.8, mantelTop, mc0, u1 - 1.2, mantelTop + 2.6, mc1, 'gold_block'],
      [
        'cfr',
        u1 - 2.4,
        mantelTop + 2.6,
        mc0 + 0.4,
        u1 - 1.6,
        mantelTop + 3.8,
        mc1 - 0.4,
        'hearth_ember',
        'emissive',
        '#ffe680',
      ],
    );
  }
  return rows;
};

const emitMantelClutterAndHood = (
  c: HearthVolCtx,
  spec: AlcoveVolumeSpec,
  ax: boolean,
  wallB: number,
  u0: number,
  u1: number,
  jambTop: number,
  y1: number,
  projDepth: number,
): void => {
  const sp = (a: number, b: number) => spanInward(spec.wall, wallB, a, b);
  const mantelTop = Math.min(y1, jambTop + 3.2);
  const [m0, m1] = sp(0, projDepth + 1.5);
  const solidRows: Row[] = [['lt', u0, jambTop, m0, u1, mantelTop, m1, c.tile]];
  emitRows(c, spec, ax, solidRows, spec.width_b >= 2 ? undefined : 'molding_hearth');
  const hoodTop = Math.max(y1, c.room.bounds_to[1] * U - 0.5);
  if (hoodTop > mantelTop + 2 && u1 - u0 > 8) {
    emitRows(
      c,
      spec,
      ax,
      hoodTierRows(u0, u1, mantelTop, hoodTop, projDepth, sp),
      'molding_hearth',
    );
  }
  emitRows(
    c,
    spec,
    ax,
    mantelDecorRows(u0, u1, jambTop, mantelTop, y1, projDepth, c.tile, sp),
    'clutter:hearth',
  );
};

const emitSmithyForgeExtras = (
  c: HearthVolCtx,
  spec: AlcoveVolumeSpec,
  ax: boolean,
  wallB: number,
  u0: number,
  u1: number,
  y0: number,
  projDepth: number,
): void => {
  if (!resolveRoomProfile(c.room).forgeDetail || u1 - u0 < 32) return;
  const [bl0, bl1] = spanInward(spec.wall, wallB, projDepth - 2.2, projDepth + 1.8);
  emitRows(
    c,
    spec,
    ax,
    [
      ['blw_b', u0 + 0.4, y0 + 2.4, bl0, u0 + 4.4, y0 + 4.2, bl1, 'dark_oak_planks'],
      ['blw_l', u0 + 0.8, y0 + 4.2, bl0 + 0.4, u0 + 4.0, y0 + 6.8, bl1 - 0.4, 'terracotta'],
      ['blw_t', u0 + 0.4, y0 + 6.8, bl0, u0 + 4.4, y0 + 8.0, bl1, 'oak_planks'],
      ['coal_box', u1 - 4.4, y0 + 2.2, bl0, u1 - 0.4, y0 + 6.2, bl1, 'dark_oak_planks'],
      [
        'coal_heap',
        u1 - 4.0,
        y0 + 6.2,
        bl0 + 0.4,
        u1 - 0.8,
        y0 + 7.8,
        bl1 - 0.4,
        'deepslate_tiles',
      ],
    ],
    'clutter:hearth',
  );
};

/** Emits a sculpted stone masonry hearth, recessed firebox, iron grate, kettle arm, mantel & stepped hood. */
export const emitSculptedFireplaceAlcove = (
  c: HearthVolCtx,
  spec: AlcoveVolumeSpec,
  ax: boolean,
  wallB: number,
  span: ProjectedAlcoveSpan,
): void => {
  const { u0, u1, y0, y1, projDepth } = span;
  const sp = (a: number, b: number) => spanInward(spec.wall, wallB, a, b);
  const jambTop = Math.max(y0 + 12, Math.min(y0 + 24, y1 - 6));
  const [h0, h1] = sp(0, projDepth + 3.0);
  const [j0, j1] = sp(0, projDepth);
  const [p0, p1] = sp(projDepth - 2.0, projDepth + 0.8);
  emitRows(
    c,
    spec,
    ax,
    [
      ['jl', u0, y0 + 3.2, j0, u0 + 4.8, jambTop, j1, 'stone_bricks'],
      ['jr', u1 - 4.8, y0 + 3.2, j0, u1, jambTop, j1, 'stone_bricks'],
    ],
    spec.width_b >= 2 ? undefined : 'molding_hearth',
  );
  emitRows(
    c,
    spec,
    ax,
    [
      ['hb', u0, y0, h0, u1, y0 + 2.2, h1, 'stone_bricks'],
      ['hl', u0 + 0.6, y0 + 2.2, h0, u1 - 0.6, y0 + 3.2, h1 - 1.0, 'deepslate_bricks'],
      ['pl', u0 + 0.8, y0 + 3.2, p0, u0 + 3.6, jambTop, p1, 'deepslate_bricks'],
      ['pr', u1 - 3.6, y0 + 3.2, p0, u1 - 0.8, jambTop, p1, 'deepslate_bricks'],
    ],
    'molding_hearth',
  );
  if (u1 - u0 >= 14) emitFireboxCore(c, spec, ax, wallB, u0, u1, y0, jambTop, projDepth);
  emitMantelClutterAndHood(c, spec, ax, wallB, u0, u1, jambTop, y1, projDepth);
  emitSmithyForgeExtras(c, spec, ax, wallB, u0, u1, y0, projDepth);
};

/** Emits a carved stone chapel altar / sanctuary shrine with linen cloth, lectern tome & twin candelabra. */
export const emitSculptedAltarAlcove = (
  c: HearthVolCtx,
  spec: AlcoveVolumeSpec,
  ax: boolean,
  wallB: number,
  span: ProjectedAlcoveSpan,
): void => {
  const { u0, u1, y0, y1, uMin, uMax, projDepth } = span;
  const sp = (a: number, b: number) => spanInward(spec.wall, wallB, a, b);
  const mid = (u0 + u1) * 0.5;
  const [b0, b1] = sp(0, projDepth + 3.0);
  const [t0, t1] = sp(0.8, projDepth + 2.2);
  const [c0, c1] = sp(projDepth + 1.8, projDepth + 2.6);
  const [k0, k1] = sp(2.4, 5.2);
  const rows: Row[] = [
    ['pl', u0 + 1, y0, b0, u1 - 1, y0 + 3.0, b1, 'stone_bricks'],
    ['bd', u0 + 2.5, y0 + 3.0, t0, u1 - 2.5, y0 + 13.5, t1, 'stone_bricks'],
    ['cl', u0 + 1.5, y0 + 13.5, b0, u1 - 1.5, y0 + 15.0, b1, 'plaster_white'],
    ['ap', mid - 4.0, y0 + 4.5, c0, mid + 4.0, y0 + 13.5, c1, 'carpet_red'],
    ['cr', mid - 0.8, y0 + 6.5, c0, mid + 0.8, y0 + 12.0, c1 + 0.3, 'gold_block'],
    ['tm', mid - 3.2, y0 + 15.0, t0 + 1.5, mid + 3.2, y0 + 16.4, t1 - 1.5, 'plaster_cream'],
  ];
  for (const [suf, cu] of [
    ['l', u0 + 4.0],
    ['r', u1 - 4.0],
  ] as const) {
    rows.push(
      [`cb_${suf}`, cu - 1.4, y0 + 15.0, k0, cu + 1.4, y0 + 16.2, k1, 'gold_block'],
      [`cs_${suf}`, cu - 0.5, y0 + 16.2, k0 + 0.8, cu + 0.5, y0 + 21.5, k1 - 0.8, 'gold_block'],
      [`cw_${suf}`, cu - 0.7, y0 + 21.5, k0 + 0.6, cu + 0.7, y0 + 24.5, k1 - 0.6, 'plaster_cream'],
      [
        `cf_${suf}`,
        cu - 0.5,
        y0 + 24.5,
        k0 + 0.8,
        cu + 0.5,
        y0 + 26.2,
        k1 - 0.8,
        'hearth_ember',
        'emissive',
        '#ffe680',
      ],
    );
  }
  if (y1 > y0 + 28) {
    const [r0, r1] = sp(0, 2.8);
    const [rt0, rt1] = sp(0, 3.8);
    rows.push(
      ['rl', u0, y0 + 3, r0, u0 + 2.4, y1, r1, 'stone_bricks'],
      ['rr', u1 - 2.4, y0 + 3, r0, u1, y1, r1, 'stone_bricks'],
      ['rt', Math.max(uMin, u0 - 1), y1 - 3, rt0, Math.min(uMax, u1 + 1), y1, rt1, 'stone_bricks'],
    );
  }
  emitRows(c, spec, ax, rows);
};
