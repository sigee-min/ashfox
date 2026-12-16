import { SourceFailureError } from '../../../project/source/failure';
import { partitionBoxes } from './partition';
import type { Vec3 } from '../../../model/identity';
import type { CardinalFacing } from '../../../project/structure/contract';
import type { ParsedBlockState } from '../../../project/structure/state';
import type { BlockDescriptor, BlockRenderLayer } from '../tiles/blocks';
import { bx, em, rotateBox, type LocalBoxSpec } from './subvoxelBox';

const stairStepBoxes = (
  shape: string,
  y0: number,
  y1: number,
  d: number,
): readonly LocalBoxSpec[] => {
  const depth = Math.min(16, Math.max(0, d));
  if (depth === 0 || y1 <= y0) return [];
  if (depth >= 16 || shape === 'straight') return [{ from: [0, y0, 0], to: [16, y1, depth] }];
  if (shape === 'outer_left') return [{ from: [0, y0, 0], to: [depth, y1, depth] }];
  if (shape === 'outer_right') return [{ from: [16 - depth, y0, 0], to: [16, y1, depth] }];
  if (shape === 'inner_left') {
    return [
      { from: [0, y0, 0], to: [16, y1, depth] },
      { from: [0, y0, depth], to: [depth, y1, 16] },
    ];
  }
  if (shape === 'inner_right') {
    return [
      { from: [0, y0, 0], to: [16, y1, depth] },
      { from: [16 - depth, y0, depth], to: [16, y1, 16] },
    ];
  }
  return [{ from: [0, y0, 0], to: [16, y1, depth] }];
};

export const stairBoxes = (
  props: Readonly<Record<string, string>>,
  facing: CardinalFacing,
): readonly LocalBoxSpec[] => {
  const topHalf = props.half === 'top';
  const shape = props.shape ?? 'straight';
  const out: LocalBoxSpec[] = [];
  for (let i = 0; i < 4; i += 1) {
    const y0 = topHalf ? 12 - i * 4 : i * 4;
    const d = 16 - i * 4;
    for (const box of stairStepBoxes(shape, y0, y0 + 4, d)) out.push(rotateBox(box, facing));
  }
  return out;
};

/**
 * Open door leaf: a quarter turn about the hinge post. In the north frame the closed leaf lies
 * along x at z 13..16 (Minecraft: the side opposite `facing`); the hinge is at x = 0 (left) or
 * x = 16 (right), and the open leaf runs along z on that side, x 0..3 or 13..16.
 */
const openDoorLeaf = (spec: LocalBoxSpec, hingeLeft: boolean): LocalBoxSpec => {
  const [x0, y0, z0] = spec.from;
  const [x1, y1, z1] = spec.to;
  return hingeLeft
    ? { ...spec, from: [z0 - 13, y0, 16 - x1], to: [z1 - 13, y1, 16 - x0] }
    : { ...spec, from: [29 - z1, y0, x0], to: [29 - z0, y1, x1] };
};

/** Shifts a door box authored against z = 0 to the Minecraft leaf slot z 13..16. */
const toLeafSlot = (spec: LocalBoxSpec): LocalBoxSpec => ({
  ...spec,
  from: [spec.from[0], spec.from[1], spec.from[2] + 13],
  to: [spec.to[0], spec.to[1], spec.to[2] + 13],
});

/** Grid-local [0..16] corner of the hinge post of a door, Minecraft `facing`/`hinge`. */
export const doorHingeCorner = (facing: CardinalFacing, hinge: string | undefined): Vec3 =>
  rotateBox(
    { from: [hinge === 'right' ? 16 : 0, 0, 16], to: [hinge === 'right' ? 16 : 0, 0, 16] },
    facing,
  ).from;

const doorParts = (desc: BlockDescriptor) => {
  if (!desc.doorParts)
    throw new SourceFailureError([
      { file: desc.front, code: 'structure.door', message: 'Missing door parts for ' + desc.front },
    ]);
  return desc.doorParts;
};
export const doorPanelTile = (desc: BlockDescriptor) => doorParts(desc).panel;

export const doorBoxes = (
  desc: BlockDescriptor,
  props: Readonly<Record<string, string>>,
  facing: CardinalFacing,
  trimTile: string,
): readonly LocalBoxSpec[] => {
  const { panel, window, handle, trim: frame } = doorParts(desc);
  const trim = frame ?? trimTile;
  const hingeLeft = props.hinge !== 'right';
  const raw: LocalBoxSpec[] = [
    bx(0, 0, 0, 2.5, 16, 3, trim),
    bx(13.5, 0, 0, 16, 16, 3, trim),
    bx(2.5, 13.5, 0, 13.5, 16, 3, trim),
  ];
  if (props.half === 'upper') {
    raw.push(
      bx(2.5, 0, 0, 13.5, 2, 3, trim),
      bx(2.5, 2, 0.75, 13.5, 13.5, 2.25, window, 'cutout'),
      bx(7.25, 2, 0.5, 8.75, 13.5, 2.5, trim),
      bx(2.5, 7, 0.5, 13.5, 8.5, 2.5, trim),
    );
  } else {
    const hx = hingeLeft ? 11.5 : 3;
    raw.push(
      bx(2.5, 0, 0, 13.5, 2.5, 3, trim),
      bx(2.5, 2.5, 0.5, 13.5, 13.5, 2.5, panel),
      bx(hx, 12, -0.4, hx + 1.5, 14, 3.4, handle),
    );
  }
  return partitionBoxes(raw).map((b) => {
    const leaf = toLeafSlot(b);
    return rotateBox(desc.doorOpen ? openDoorLeaf(leaf, hingeLeft) : leaf, facing);
  });
};

/** Minecraft trapdoor: closed on the `half` floor/ceiling, open against the side opposite `facing`. */
export const trapdoorBoxes = (
  p: Readonly<Record<string, string>>,
  f: CardinalFacing,
): readonly LocalBoxSpec[] => [
  rotateBox(
    p.open === 'true'
      ? { from: [0, 0, 13], to: [16, 16, 16] }
      : { from: [0, p.half === 'top' ? 13 : 0, 0], to: [16, p.half === 'top' ? 16 : 3, 16] },
    f,
  ),
];

const VINE_FACES: readonly (readonly [string, LocalBoxSpec])[] = [
  ['north', { from: [0, 0, 0], to: [16, 16, 0.8] }],
  ['south', { from: [0, 0, 15.2], to: [16, 16, 16] }],
  ['east', { from: [15.2, 0, 0], to: [16, 16, 16] }],
  ['west', { from: [0, 0, 0], to: [0.8, 16, 16] }],
  ['up', { from: [0, 15.2, 0], to: [16, 16, 16] }],
];

/**
 * Minecraft vine: one thin leafy plane on each attached face (`north`..`up` = true). A vine with
 * no attached face draws all four sides, as Minecraft's vine blockstate does.
 */
export const vineBoxes = (props: Readonly<Record<string, string>>): readonly LocalBoxSpec[] => {
  const on = VINE_FACES.filter(([k]) => props[k] === 'true').map(([, b]) => b);
  return on.length > 0 ? on : VINE_FACES.slice(0, 4).map(([, b]) => b);
};

const paneCullBox = (
  x0: number,
  y0: number,
  z0: number,
  x1: number,
  y1: number,
  z1: number,
  tile: string,
  layer: BlockRenderLayer,
  glow: boolean,
): LocalBoxSpec =>
  glow ? em(x0, y0, z0, x1, y1, z1, tile) : bx(x0, y0, z0, x1, y1, z1, tile, layer);

const mullionSpan = (low: boolean, high: boolean): readonly [number, number] => [
  low ? 0 : 6.75,
  high ? 16 : 9.25,
];

const appendPaneMullions = (
  boxes: LocalBoxSpec[],
  n: boolean,
  s: boolean,
  e: boolean,
  w: boolean,
  trimTile: string,
): void => {
  const ew = e || w;
  const ns = n || s;
  const rx = ew && !ns ? 0.75 : 1.25;
  const rz = ns && !ew ? 0.75 : 1.25;
  boxes.push(bx(8 - rx, 0, 8 - rz, 8 + rx, 16, 8 + rz, trimTile));
  if (ew) {
    const [x0, x1] = mullionSpan(w, e);
    boxes.push(bx(x0, 7.25, 6.75, x1, 8.75, 9.25, trimTile));
  }
  if (ns) {
    const [z0, z1] = mullionSpan(n, s);
    boxes.push(bx(6.75, 7.25, z0, 9.25, 8.75, z1, trimTile));
  }
};

export const glassPaneBoxes = (
  parsed: ParsedBlockState,
  glow: boolean,
  trimTile: string,
  paneTile: string,
  glowTile: string,
): readonly LocalBoxSpec[] => {
  const p = parsed.properties;
  const [n, s, e, w] = [
    p.north === 'true',
    p.south === 'true',
    p.east === 'true',
    p.west === 'true',
  ];
  const gTile = glow ? glowTile : paneTile;
  const g = (x0: number, z0: number, x1: number, z1: number) =>
    paneCullBox(x0, 0, z0, x1, 16, z1, gTile, 'cutout', glow);
  // An isolated pane is all glazing. A central mullion would enclose it entirely.
  if (!n && !s && !e && !w) return [g(7, 7, 9, 9)];
  const [x0, x1] = [w ? 0 : 7, e ? 16 : 9];
  const [z0, z1] = [n ? 0 : 7, s ? 16 : 9];
  const boxes: LocalBoxSpec[] = [];
  if (!e && !w) {
    boxes.push(g(7, z0, 9, z1));
  } else {
    boxes.push(g(x0, 7, x1, 9));
    if (n) boxes.push(g(7, 0, 9, 7));
    if (s) boxes.push(g(7, 9, 9, 16));
  }
  appendPaneMullions(boxes, n, s, e, w, trimTile);
  return partitionBoxes(boxes);
};
