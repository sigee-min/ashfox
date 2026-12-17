import { facingToNormal } from '../../../hooks/transform';
import { add3 } from '../../../math/vec3';
import type { Vec3 } from '../../../model/identity';
import type { CardinalFacing } from '../../../project/structure/contract';
import { MAX_DRAPERY_PANELS, MAX_DRAPERY_PLEATS } from '../../../project/structure/interiorItems';
import { type InteriorDraperySpec, type SubVoxelBoxIR } from '../contract';
import { defaultBlock, type StructureCatalog } from '../tiles';

interface DraperyTiles {
  readonly trim: string;
  readonly metal: string;
  readonly highlight: string;
  readonly fabric: string;
  readonly screen: string;
  readonly foliage: string;
  readonly emissive: string;
  readonly pipeAccent: string;
}

export const resolveDraperyTiles = (catalog: StructureCatalog, arch: string): DraperyTiles => {
  const style = catalog.style(arch);
  const trim = catalog.trim.profiles[style.trim_profile];
  const foliageBlock = defaultBlock(catalog.blocks, 'overgrowth');
  const foliage = catalog.blocks.get(foliageBlock.block)?.value.surface;
  if (!trim || !foliage) {
    throw new Error(`Missing drapery surface metadata for architecture "${arch}".`);
  }
  return {
    trim: style.furnishings.trim,
    metal: style.furnishings.metal,
    highlight: style.furnishings.highlight_tile,
    fabric: style.furnishings.fabric,
    screen: style.wall_tile,
    foliage,
    emissive: trim.slots.opening.paneTile,
    pipeAccent: trim.slots.details.pipeBracketTile,
  };
};

const DRAPERY_STIFFNESS = 1.6;

const DRAPERY_SAG_DENOM = Math.cosh(DRAPERY_STIFFNESS) - 1;

/** Computes a true hyperbolic catenary sag displacement at t in [0, 1]. */
const catenarySagFactor = (t: number): number => {
  const u = Math.max(0, Math.min(1, t));
  return (
    (Math.cosh(DRAPERY_STIFFNESS) - Math.cosh(DRAPERY_STIFFNESS * (2 * u - 1))) / DRAPERY_SAG_DENOM
  );
};

/** Samples a 3D point in 1/16 coordinates along a catenary curve sagging downward in -Y. */
const sampleCatenaryPoint = (from16: Vec3, to16: Vec3, sag16: number, t: number): Vec3 => {
  const u = Math.max(0, Math.min(1, t));
  const drop = Math.max(0, sag16) * catenarySagFactor(u);
  return [
    from16[0] + (to16[0] - from16[0]) * u,
    from16[1] + (to16[1] - from16[1]) * u - drop,
    from16[2] + (to16[2] - from16[2]) * u,
  ];
};

const makeBox = (
  id: string,
  from: Vec3,
  to: Vec3,
  tile: string,
  tag: string,
  color?: string,
): SubVoxelBoxIR => ({
  id,
  from_16: [Math.min(from[0], to[0]), Math.min(from[1], to[1]), Math.min(from[2], to[2])],
  to_16: [Math.max(from[0], to[0]), Math.max(from[1], to[1]), Math.max(from[2], to[2])],
  collides: false,
  contactShade: false,
  lightSource: false,
  fixture: 'fabric',
  tile_id: tile,
  layer: 'opaque',
  ...(color ? { color_tint: color } : {}),
  semantic_tag: tag,
});

const makePaddedBox = (
  id: string,
  from: Vec3,
  to: Vec3,
  radius: number,
  tile: string,
  tag: string,
  color?: string,
): SubVoxelBoxIR =>
  makeBox(
    id,
    [
      Math.min(from[0], to[0]) - radius,
      Math.min(from[1], to[1]) - radius,
      Math.min(from[2], to[2]) - radius,
    ],
    [
      Math.max(from[0], to[0]) + radius,
      Math.max(from[1], to[1]) + radius,
      Math.max(from[2], to[2]) + radius,
    ],
    tile,
    tag,
    color,
  );

/** Resolve the signed normal of the cardinal routing frame in authored coordinates.
 * Facing wins; otherwise the ordered dominant span determines the tangent.
 * Diagonal ties rotate with the span, and a vertical span defaults to south.
 */
export const resolveRoutingFacing = (
  from: Vec3,
  to: Vec3,
  facing?: CardinalFacing,
): CardinalFacing => {
  if (facing) return facing;
  const dx = to[0] - from[0];
  const dz = to[2] - from[2];
  if (dx === 0 && dz === 0) return 'south';
  const ax = Math.abs(dx);
  const az = Math.abs(dz);
  const alongX = ax === az ? Math.sign(dx) === Math.sign(dz) : ax > az;
  if (alongX) return dx > 0 ? 'south' : 'north';
  return dz > 0 ? 'west' : 'east';
};

const spanAxes = (from16: Vec3, to16: Vec3, facing?: CardinalFacing) => {
  const dx = Math.abs(to16[0] - from16[0]);
  const dz = Math.abs(to16[2] - from16[2]);
  const alongX = facing ? facing === 'north' || facing === 'south' : dx >= dz;
  const u0 = alongX ? Math.min(from16[0], to16[0]) : Math.min(from16[2], to16[2]);
  const u1 = alongX ? Math.max(from16[0], to16[0]) : Math.max(from16[2], to16[2]);
  const fixed = alongX ? (from16[2] + to16[2]) / 2 : (from16[0] + to16[0]) / 2;
  const yTop = Math.max(from16[1], to16[1]);
  const yBot = Math.min(from16[1], to16[1]);
  return { alongX, u0, u1, fixed, yTop, yBot, width: Math.max(4, u1 - u0) };
};

const axisBox = (
  id: string,
  alongX: boolean,
  u: readonly [number, number],
  y: readonly [number, number],
  n: readonly [number, number],
  tile: string,
  tag: string,
  color?: string,
): SubVoxelBoxIR =>
  alongX
    ? makeBox(id, [u[0], y[0], n[0]], [u[1], y[1], n[1]], tile, tag, color)
    : makeBox(id, [n[0], y[0], u[0]], [n[1], y[1], u[1]], tile, tag, color);

const curtainPleatOffset = (pleatCount: number, r: number, p: number, c: number): number =>
  pleatCount === 1
    ? Math.sin((r + p) * 1.6) * 0.8
    : (c % 2 === 0 ? 0.7 : -0.7) + Math.sin((r + p) * 1.6) * 0.3;

type PanelSpan = readonly [number, number];

const positivePanelSpan = (id: string, from: number, to: number): PanelSpan => {
  if (!Number.isFinite(from) || !Number.isFinite(to) || !(to > from))
    throw new RangeError(`Drapery ${id}: split_panels cannot fit positive widths within the span`);
  return [from, to];
};

const slicePanel = (id: string, panel: PanelSpan, start: number, end: number): PanelSpan => {
  const [u0, u1] = panel;
  const width = u1 - u0;
  return positivePanelSpan(id, u0 + width * start, end === 1 ? u1 : u0 + width * end);
};

const resolvePanelSpans = (spec: InteriorDraperySpec, bounds: PanelSpan): readonly PanelSpan[] => {
  const curtains = spec.kind === 'curtains';
  const count = spec.split_panels ?? (curtains ? 2 : 3);
  if (!Number.isInteger(count) || count < 1 || count > MAX_DRAPERY_PANELS) {
    throw new RangeError(`Drapery ${spec.id}: split_panels within 1..${MAX_DRAPERY_PANELS}`);
  }
  const span = positivePanelSpan(spec.id, ...bounds);
  const width = span[1] - span[0];
  // Curtains retain their drawn-open silhouette; noren slits shrink with the available span.
  const gap = Math.min(0.8 / width, 1 / (2 * count - 1));
  const fraction = curtains
    ? Math.min(8 / width, 1 / (count + 1))
    : (1 - (count - 1) * gap) / count;
  const stride = count === 1 ? 0 : (1 - fraction) / (count - 1);
  return Array.from({ length: count }, (_, p) => {
    const start = p * stride;
    const end = count > 1 && p === count - 1 ? 1 : start + fraction;
    return slicePanel(spec.id, span, start, end);
  });
};

const curtainRowSpan = (id: string, panel: PanelSpan, tied: boolean, isLeft: boolean): PanelSpan =>
  tied ? slicePanel(id, panel, isLeft ? 0 : 0.35, isLeft ? 0.65 : 1) : panel;

const curtainBoxId = (id: string, p: number, r: number, c: number, pleatCount: number): string =>
  pleatCount === 1 ? `${id}:p${p}_${r}` : `${id}:p${p}_${r}_${c}`;

const buildCurtainPanel = (
  spec: InteriorDraperySpec,
  p: number,
  panel: PanelSpan,
  isLeft: boolean,
  alongX: boolean,
  fixed: number,
  yTop: number,
  drop: number,
  tile: string,
): readonly SubVoxelBoxIR[] => {
  const rows = 4;
  const pleatCount = Math.max(1, Math.min(MAX_DRAPERY_PLEATS, Math.floor(spec.pleats ?? 1)));
  const out: SubVoxelBoxIR[] = [];
  for (let r = 0; r < rows; r += 1) {
    const row = curtainRowSpan(spec.id, panel, Boolean(spec.tieback && r === 2), isLeft);
    const [y0, y1] = [yTop - 1 - ((r + 1) * drop) / rows, yTop - 1 - (r * drop) / rows];
    for (let c = 0; c < pleatCount; c += 1) {
      const pleat = curtainPleatOffset(pleatCount, r, p, c);
      out.push(
        axisBox(
          curtainBoxId(spec.id, p, r, c, pleatCount),
          alongX,
          slicePanel(spec.id, row, c / pleatCount, (c + 1) / pleatCount),
          [y0, y1],
          [fixed - 1 + pleat, fixed + 1 + pleat],
          tile,
          'drapery:curtains',
          spec.color,
        ),
      );
    }
  }
  return out;
};

const buildCurtainHardware = (
  id: string,
  alongX: boolean,
  u0: number,
  u1: number,
  fixed: number,
  yTop: number,
  tiles: DraperyTiles,
): SubVoxelBoxIR[] => [
  axisBox(
    `${id}:rod`,
    alongX,
    [u0 - 1.2, u1 + 1.2],
    [yTop - 1.0, yTop - 0.1],
    [fixed - 0.5, fixed + 0.5],
    tiles.trim,
    'drapery:curtains',
  ),
  ...(
    [
      ['fin_l', u0 - 2.0, u0 - 1.2],
      ['fin_r', u1 + 1.2, u1 + 2.0],
    ] as const
  ).map(([name, a, b]) =>
    axisBox(
      `${id}:${name}`,
      alongX,
      [a, b],
      [yTop - 1.3, yTop + 0.2],
      [fixed - 0.8, fixed + 0.8],
      tiles.metal,
      'drapery:curtains',
    ),
  ),
];

const buildPanelHardware = (
  spec: InteriorDraperySpec,
  p: number,
  panel: PanelSpan,
  isLeft: boolean,
  alongX: boolean,
  fixed: number,
  yTop: number,
  drop: number,
  tiles: DraperyTiles,
): SubVoxelBoxIR[] => {
  const out: SubVoxelBoxIR[] = [];
  const width = panel[1] - panel[0];
  const ring = Math.min(0.7 / width, 0.25);
  const inset = Math.min(1 / width, 0.125);
  for (const [rk, start] of [inset, 1 - inset - ring].entries()) {
    out.push(
      axisBox(
        `${spec.id}:ring_${p}_${rk}`,
        alongX,
        slicePanel(spec.id, panel, start, start + ring),
        [yTop - 1.3, yTop + 0.1],
        [fixed - 0.7, fixed + 0.7],
        tiles.metal,
        'drapery:curtains',
      ),
    );
  }
  if (spec.tieback) {
    const ty = yTop - 1 - drop * 0.62;
    out.push(
      axisBox(
        `${spec.id}:tie_${p}`,
        alongX,
        curtainRowSpan(spec.id, panel, true, isLeft),
        [ty - 0.5, ty + 0.5],
        [fixed - 1.2, fixed + 1.2],
        tiles.highlight,
        'drapery:curtains',
      ),
    );
  }
  return out;
};

const buildCurtains = (
  spec: InteriorDraperySpec,
  tiles: DraperyTiles,
): readonly SubVoxelBoxIR[] => {
  const { alongX, u0, u1, fixed, yTop, yBot } = spanAxes(spec.from_16, spec.to_16, spec.facing);
  const drop = Math.max(12, yTop - yBot);
  const tile = spec.tile_id ?? (spec.color ? tiles.screen : tiles.fabric);
  const panels = resolvePanelSpans(spec, [u0, u1]);
  const out = buildCurtainHardware(spec.id, alongX, u0, u1, fixed, yTop, tiles);
  for (const [p, panel] of panels.entries()) {
    const isLeft = p < panels.length / 2;
    out.push(...buildPanelHardware(spec, p, panel, isLeft, alongX, fixed, yTop, drop, tiles));
    out.push(...buildCurtainPanel(spec, p, panel, isLeft, alongX, fixed, yTop, drop, tile));
  }
  return out;
};

const buildNoren = (spec: InteriorDraperySpec, tiles: DraperyTiles): readonly SubVoxelBoxIR[] => {
  const { alongX, u0, u1, fixed, yTop } = spanAxes(spec.from_16, spec.to_16, spec.facing);
  const panels = resolvePanelSpans(spec, [u0, u1]);
  const tile = spec.tile_id ?? (spec.color ? tiles.screen : tiles.fabric);
  const drop = Math.max(8, Math.min(14, Math.abs(spec.from_16[1] - spec.to_16[1]) || 10));
  const out: SubVoxelBoxIR[] = [
    axisBox(
      `${spec.id}:pole`,
      alongX,
      [u0 - 0.5, u1 + 0.5],
      [yTop - 1, yTop],
      [fixed - 0.6, fixed + 0.6],
      tiles.trim,
      'drapery:noren',
    ),
  ];
  for (const [i, panel] of panels.entries()) {
    const flutter = ((i % 2) * 2 - 1) * 0.4;
    const hemDip = catenarySagFactor((i + 0.5) / panels.length) * Math.min(2, spec.sag_16 * 0.3);
    out.push(
      axisBox(
        `${spec.id}:slit_${i}`,
        alongX,
        panel,
        [yTop - 1 - drop - hemDip, yTop - 1],
        [fixed - 0.5 + flutter, fixed + 0.5 + flutter],
        tile,
        'drapery:noren',
        spec.color,
      ),
    );
  }
  return out;
};

const buildTrailingVine = (
  spec: InteriorDraperySpec,
  tiles: DraperyTiles,
): readonly SubVoxelBoxIR[] => {
  const { alongX, u0, fixed, yTop, width } = spanAxes(spec.from_16, spec.to_16, spec.facing);
  const strands = Math.max(3, Math.min(64, Math.floor(width / 4)));
  const tile = spec.tile_id ?? tiles.foliage;
  const out: SubVoxelBoxIR[] = [];
  for (let s = 0; s < strands; s += 1) {
    const u = u0 + ((s + 0.5) * width) / strands;
    const len = 6 + ((s * 7) % Math.max(4, Math.round(spec.sag_16 + 6)));
    const steps = Math.max(3, Math.ceil(len / 3));
    for (let k = 0; k < steps; k += 1) {
      const y1 = yTop - (k * len) / steps;
      const y0 = yTop - ((k + 1) * len) / steps;
      const sway = Math.sin(s * 1.7 + k * 0.9) * 0.9;
      out.push(
        axisBox(
          `${spec.id}:v${s}_${k}`,
          alongX,
          [u - 0.9 + sway, u + 0.9 + sway],
          [y0, y1],
          [fixed - 0.9, fixed + 0.9],
          tile,
          'drapery:trailing_vine',
          spec.color,
        ),
      );
    }
  }
  return out;
};

const buildWallHanging = (
  spec: InteriorDraperySpec,
  isBanner: boolean,
  tiles: DraperyTiles,
): readonly SubVoxelBoxIR[] => {
  const { alongX, u0, u1, fixed, yTop, yBot, width } = spanAxes(
    spec.from_16,
    spec.to_16,
    spec.facing,
  );
  const drop = Math.max(12, yTop - yBot);
  const tile = spec.tile_id ?? tiles.fabric;
  const out: SubVoxelBoxIR[] = [
    axisBox(
      `${spec.id}:bar`,
      alongX,
      [u0 - 1, u1 + 1],
      [yTop - 1, yTop],
      [fixed - 0.7, fixed + 0.7],
      tiles.trim,
      `drapery:${spec.kind}`,
    ),
  ];
  const segs = 4;
  for (let i = 0; i < segs; i += 1) {
    const t = (i + 0.5) / segs;
    const billow = catenarySagFactor(t) * Math.min(2.5, spec.sag_16 * 0.4);
    const y1 = yTop - 1 - (i * drop) / segs;
    const y0 = yTop - 1 - ((i + 1) * drop) / segs;
    const inset = isBanner && i === segs - 1 ? width * 0.2 : 0;
    out.push(
      axisBox(
        `${spec.id}:seg_${i}`,
        alongX,
        [u0 + inset, u1 - inset],
        [y0, y1],
        [fixed - 0.6 + billow, fixed + 0.6 + billow],
        tile,
        `drapery:${spec.kind}`,
        spec.color,
      ),
    );
  }
  return out;
};

const buildCatenaryStrand = (
  id: string,
  from16: Vec3,
  to16: Vec3,
  sag16: number,
  radius: number,
  tile: string,
  tag: string,
  color?: string,
  links = false,
): readonly SubVoxelBoxIR[] => {
  const span = Math.hypot(...to16.map((v, i) => v - from16[i]!));
  const steps = Math.max(4, Math.min(24, Math.ceil(span / 2.5)));
  const out: SubVoxelBoxIR[] = [];
  for (let i = 0; i < steps; i += 1) {
    const p0 = sampleCatenaryPoint(from16, to16, sag16, i / steps);
    const p1 = sampleCatenaryPoint(from16, to16, sag16, (i + 1) / steps);
    const r = links && i % 2 === 1 ? radius * 1.25 : radius;
    out.push(makePaddedBox(`${id}_${i}`, p0, p1, r, tile, tag, color));
  }
  return out;
};

const buildCables = (
  spec: InteriorDraperySpec,
  normal: Vec3,
  tiles: DraperyTiles,
): readonly SubVoxelBoxIR[] => {
  const tile = spec.tile_id ?? tiles.metal;
  const main = buildCatenaryStrand(
    `${spec.id}:main`,
    spec.from_16,
    spec.to_16,
    spec.sag_16,
    0.9,
    tile,
    'drapery:cables',
  );
  const subOffset: Vec3 = [normal[0], -0.5, normal[2]];
  const sub = buildCatenaryStrand(
    `${spec.id}:sub`,
    add3(spec.from_16, subOffset),
    add3(spec.to_16, subOffset),
    spec.sag_16 + 1.5,
    0.6,
    tiles.emissive,
    'drapery:cables',
    spec.color ?? '#4ce8ff',
  );
  return [...main, ...sub];
};

const buildPipes = (
  spec: InteriorDraperySpec,
  alongX: boolean,
  tiles: DraperyTiles,
): readonly SubVoxelBoxIR[] => {
  const tile = spec.tile_id ?? tiles.metal;
  const { from_16: from, to_16: to } = spec;
  const axis = alongX ? 0 : 2;
  const mid = (from[axis] + to[axis]) / 2;
  const a: Vec3 = alongX ? [mid, from[1], from[2]] : [from[0], from[1], mid];
  const b: Vec3 = alongX ? [mid, to[1], to[2]] : [to[0], to[1], mid];
  return [
    makePaddedBox(`${spec.id}:run_a`, from, a, 1, tile, 'drapery:pipes', spec.color),
    makePaddedBox(`${spec.id}:elbow`, a, b, 1.3, tiles.pipeAccent, 'drapery:pipes'),
    makePaddedBox(`${spec.id}:run_b`, b, to, 1, tile, 'drapery:pipes', spec.color),
  ];
};

const buildCablesOrPipes = (
  spec: InteriorDraperySpec,
  tiles: DraperyTiles,
): readonly SubVoxelBoxIR[] => {
  const normal = facingToNormal(resolveRoutingFacing(spec.from_16, spec.to_16, spec.facing));
  return spec.kind === 'cables'
    ? buildCables(spec, normal, tiles)
    : buildPipes(spec, normal[0] === 0, tiles);
};

const openingFabric = (box: SubVoxelBoxIR): SubVoxelBoxIR => ({
  ...box,
  fixture: 'curtain',
});

export const compileDrapery = (
  spec: InteriorDraperySpec,
  tiles: DraperyTiles,
): readonly SubVoxelBoxIR[] => {
  if (spec.kind === 'curtains') return buildCurtains(spec, tiles).map(openingFabric);
  if (spec.kind === 'noren') return buildNoren(spec, tiles).map(openingFabric);
  if (spec.kind === 'trailing_vine') return buildTrailingVine(spec, tiles);
  if (spec.kind === 'tapestry' || spec.kind === 'banner') {
    return buildWallHanging(spec, spec.kind === 'banner', tiles);
  }
  if (spec.kind === 'chains') {
    const { id, from_16: a, to_16: b, sag_16: sag, color } = spec;
    const tile = spec.tile_id ?? tiles.metal;
    return buildCatenaryStrand(id, a, b, sag, 0.85, tile, 'drapery:chains', color, true);
  }
  return buildCablesOrPipes(spec, tiles);
};
