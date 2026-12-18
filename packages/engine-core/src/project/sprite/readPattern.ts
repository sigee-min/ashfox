import { declarationSchemas } from '../program/syntax/schemas';
import { declSpec, execSpec, type DeclSpec, type FieldSpec } from '../program/syntax/domainFields';
import type { SpritePatternSpec } from './contract';
import {
  failSprite,
  readBool,
  spriteEnum,
  readInt,
  readPixelSize,
  readNum,
  spriteObject,
  spriteBlock,
} from './readLayer';

interface PCtx {
  readonly file: string;
  readonly materials: ReadonlySet<string>;
  readonly pointer: string;
}
type PF = FieldSpec<unknown, PCtx>;

const p = (c: PCtx, k: string) => `${c.pointer}/${k}`;
const pInt = (min: number, max: number, def?: number): PF => ({
  ...(def !== undefined ? { optional: true, default: def } : {}),
  read: (v, c, k) => readInt(c.file, v, p(c, k), min, max),
});
const pNum = (min: number, max: number, def?: number): PF => ({
  ...(def !== undefined ? { optional: true, default: def } : {}),
  read: (v, c, k) => readNum(c.file, v, p(c, k), min, max),
});
const pEnum = (choices: readonly string[]): PF => ({
  read: (v, c, k) => spriteEnum(c.file, v, p(c, k), choices),
});
const pMat: PF = {
  optional: true,
  read: (v, c, k) =>
    typeof v === 'string' && c.materials.has(v)
      ? v
      : failSprite(c.file, p(c, k), 'declared material', v),
};
const pSeed = (def?: number) => pInt(0, 0xffffffff, def);

const pat = (
  kind: string,
  fields: Readonly<Record<string, PF>>,
  extra: Readonly<Record<string, unknown>> = { kind },
  finalize?: (o: Record<string, unknown>, c: PCtx) => SpritePatternSpec,
): DeclSpec<unknown, PCtx, SpritePatternSpec> =>
  declSpec(`sprite.${kind}`, fields, { extra, finalize });

const PATTERN_SPECS = {
  solid: pat('solid', {}),
  gradient: pat('gradient', {
    axis: pEnum(['x', 'y', 'radial']),
    to_material: pMat,
    dither: { optional: true, default: false, read: (v, c, k) => readBool(c.file, v, p(c, k)) },
  }),
  blotch: pat('blotch', {
    scale: pInt(1, 128),
    density: pNum(0, 1),
    seed: pSeed(),
    to_material: pMat,
  }),
  stripe: pat(
    'stripe',
    {
      period: pInt(2, 256),
      width: { read: (v, c, k) => readInt(c.file, v, p(c, k), 1, 255) },
      axis: pEnum(['x', 'y', 'diag_pos', 'diag_neg']),
      offset: pInt(-256, 256, 0),
      to_material: pMat,
    },
    { kind: 'stripe' },
    (o, c) => {
      if ((o.width as number) >= (o.period as number)) {
        failSprite(c.file, p(c, 'width'), `integer 1..${(o.period as number) - 1}`, o.width);
      }
      return o as SpritePatternSpec;
    },
  ),
  brick: pat(
    'brick',
    {
      size: { read: (v, c, k) => readPixelSize(c.file, v, p(c, k), 2) },
      mortar: pInt(0, 8, 1),
      stagger: { optional: true, read: (v, c, k) => readInt(c.file, v, p(c, k), 0, 256) },
      seed: pSeed(),
      mortar_material: pMat,
    },
    { kind: 'brick' },
    (o, c) => {
      const [width, height] = o.size as readonly [number, number];
      const stagger = o.stagger === undefined ? Math.floor(width / 2) : (o.stagger as number);
      if (stagger > width) failSprite(c.file, p(c, 'stagger'), `integer 0..${width}`, stagger);
      return {
        kind: 'brick',
        width,
        height,
        mortar: o.mortar as number,
        stagger,
        seed: o.seed as number,
        ...(o.mortar_material !== undefined
          ? { mortar_material: o.mortar_material as string }
          : {}),
      };
    },
  ),
  plank: pat('plank', {
    height: pInt(2, 128),
    joint: pInt(0, 8, 1),
    seed: pSeed(),
    mortar_material: pMat,
  }),
  voronoi: pat('voronoi', {
    cells: pInt(2, 128),
    jitter: pNum(0, 1, 0.7),
    edge_width: pInt(0, 8, 1),
    seed: pSeed(),
    edge_material: pMat,
  }),
  bayer: pat(
    'bayer',
    { density: pNum(0, 1), to_material: pMat },
    { kind: 'dither', mode: 'bayer' },
  ),
  cluster: pat(
    'cluster',
    { density: pNum(0, 1), seed: pSeed(0), to_material: pMat },
    { kind: 'dither', mode: 'cluster' },
  ),
  crack: pat('crack', { count: pInt(1, 32), seed: pSeed(), crack_material: pMat }),
};

const PATTERN_KINDS = [
  'solid',
  'gradient',
  'blotch',
  'stripe',
  'brick',
  'plank',
  'voronoi',
  'dither',
  'crack',
] as const;

export const checkTilePeriod = (
  spec: SpritePatternSpec,
  width: number,
  height: number,
  file: string,
  pointer: string,
): void => {
  const divides = (key: 'period' | 'size' | 'height', value: number, axis: 'x' | 'y'): void => {
    const size = axis === 'x' ? width : height;
    if (size % value !== 0) {
      failSprite(file, `${pointer}/${key}`, `divisor of tile ${axis} extent (${size}px)`, value);
    }
  };
  if (spec.kind === 'stripe') {
    if (spec.axis !== 'y') divides('period', spec.period, 'x');
    if (spec.axis !== 'x') divides('period', spec.period, 'y');
  }
  if (spec.kind === 'plank') divides('height', spec.height, 'y');
  if (spec.kind === 'brick') {
    divides('size', spec.height, 'y');
    divides('size', spec.width, 'x');
    if (spec.stagger !== 0 && (height / spec.height) % 2 !== 0) {
      failSprite(file, `${pointer}/size`, 'even row count for staggered tile bricks', spec.height);
    }
  }
};

export const readPattern = (
  file: string,
  raw: unknown,
  materials: ReadonlySet<string>,
  pointer: string,
): SpritePatternSpec => {
  const rec = spriteObject(file, raw, pointer);
  const kind = spriteEnum(file, rec.kind, `${pointer}/kind`, PATTERN_KINDS);
  const key =
    kind === 'dither'
      ? spriteEnum(file, rec.mode, `${pointer}/mode`, ['bayer', 'cluster'] as const)
      : kind;
  spriteBlock(file, rec, pointer, declarationSchemas.sprite[key]);
  return execSpec(PATTERN_SPECS[key], (k) => rec[k], { file, materials, pointer });
};
