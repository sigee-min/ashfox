import { blockSchema, type DeclSchema } from '@ashfox/internal-contracts';

const tileNumber = (max: number, defaultValue?: number) => ({
  type: { kind: 'number' as const, unit: 'none' as const, min: 0, max },
  optional: true,
  doc: 'tile',
  ...(defaultValue === undefined ? {} : { default: defaultValue }),
});

type KeySpec = readonly [req: readonly string[], opt?: readonly string[], px?: readonly string[]];

const SPECS = {
  part: [
    ['id', 'op', 'mask', 'material', 'at', 'shade'],
    ['scale', 'grain', 'mirror', 'pattern', 'clip_to', 'inset', 'alpha', 'feather'],
    ['at', 'scale', 'inset', 'feather'],
  ],
  fill: [
    ['id', 'op', 'material', 'pattern'],
    ['grain', 'alpha'],
  ],
  shape: [
    ['id', 'op', 'shape', 'material', 'shade'],
    ['grain', 'mirror', 'pattern', 'clip', 'clip_to', 'inset', 'alpha', 'feather'],
    ['inset', 'feather'],
  ],
  outline: [
    ['id', 'op', 'mode'],
    ['strength', 'inner_rim'],
  ],
  pattern: [['id', 'op', 'material', 'pattern'], ['clip', 'clip_to', 'inset', 'alpha'], ['inset']],
  erase: [['id', 'op', 'shape'], ['mirror', 'clip_to', 'inset'], ['inset']],
  document: [['masks', 'materials', 'item']],
  item: [
    ['id', 'profile', 'layers'],
    ['canvas', 'slice'],
    ['canvas', 'slice'],
  ],
  solid: [['kind']],
  gradient: [
    ['kind', 'axis'],
    ['to_material', 'dither'],
  ],
  blotch: [['kind', 'scale', 'density', 'seed'], ['to_material'], ['scale']],
  stripe: [
    ['kind', 'axis', 'period', 'width'],
    ['offset', 'to_material'],
    ['period', 'width', 'offset'],
  ],
  brick: [
    ['kind', 'size', 'seed'],
    ['mortar', 'stagger', 'mortar_material'],
    ['size', 'mortar', 'stagger'],
  ],
  plank: [
    ['kind', 'height', 'seed'],
    ['joint', 'mortar_material'],
    ['height', 'joint'],
  ],
  bayer: [['kind', 'mode', 'density'], ['to_material']],
  cluster: [
    ['kind', 'mode', 'density'],
    ['seed', 'to_material'],
  ],
  voronoi: [['kind', 'cells', 'seed'], ['jitter', 'edge_width', 'edge_material'], ['edge_width']],
  crack: [['kind', 'count', 'seed'], ['crack_material']],
  flat: [['form'], ['model']],
  auto: [['mode', 'base', 'preset']],
  explicit: [['mode', 'colors']],
  material: [['id', 'ramp']],
  mask: [['id', 'size'], ['shape', 'shapes', 'mirror'], ['size']],
  maskShape: [['shape'], ['mode']],
  slice: [['left', 'right', 'top', 'bottom']],
  rect: [
    ['kind', 'at', 'size'],
    ['radius', 'chamfer', 'rotate'],
    ['at', 'size', 'radius', 'chamfer'],
  ],
  ellipse: [['kind', 'at', 'rx', 'ry'], ['rotate'], ['at', 'rx', 'ry']],
  capsule: [['kind', 'from', 'to', 'radius'], ['r2'], ['from', 'to', 'radius', 'r2']],
  line: [['kind', 'from', 'to', 'thickness'], [], ['from', 'to', 'thickness']],
  polygon: [['kind', 'points'], ['radius'], ['points', 'radius']],
  blade: [
    ['kind', 'from', 'to', 'base_width'],
    ['tip_width', 'belly', 'curve'],
    ['from', 'to', 'base_width', 'tip_width', 'belly', 'curve'],
  ],
  arc: [
    ['kind', 'at', 'radius', 'thickness', 'start_deg', 'end_deg'],
    ['cap'],
    ['at', 'radius', 'thickness'],
  ],
  ring: [['kind', 'at', 'radius', 'thickness'], [], ['at', 'radius', 'thickness']],
  star: [
    ['kind', 'at', 'outer_r', 'inner_r', 'points'],
    ['rotate', 'roundness'],
    ['at', 'outer_r', 'inner_r', 'roundness'],
  ],
  bezier: [
    ['kind', 'points', 'thickness'],
    ['end_thickness'],
    ['points', 'thickness', 'end_thickness'],
  ],
  badge: [
    ['kind', 'variant', 'at', 'rx', 'ry'],
    ['rotate', 'text', 'stroke'],
    ['at', 'rx', 'ry', 'stroke'],
  ],
} as const satisfies Record<string, KeySpec>;

type SpriteKey = keyof typeof SPECS;
const built = Object.fromEntries(
  (Object.entries(SPECS) as [SpriteKey, KeySpec][]).map(([k, [req, opt]]) => [
    k,
    blockSchema(`sprite.${k}`, req, opt ?? []),
  ]),
) as Record<SpriteKey, DeclSchema>;

const litCache = new Map<string, DeclSchema>();
const lit = (axisReq: boolean, axisOpt: boolean, bevel: boolean) => {
  const key = `${Number(axisReq)}${Number(axisOpt)}${Number(bevel)}`;
  let s = litCache.get(key);
  if (!s) {
    s = blockSchema(
      'sprite.lit',
      axisReq ? ['form', 'light', 'contrast', 'axis'] : ['form', 'light', 'contrast'],
      ['model', 'specular', ...(axisOpt ? ['axis'] : []), ...(bevel ? ['bevel_width'] : [])],
    );
    litCache.set(key, s);
  }
  return s;
};
const grainDir = blockSchema('sprite.grain', ['mode', 'axis', 'amount', 'seed']);
const grainStd = blockSchema('sprite.grain', ['mode', 'amount', 'seed']);

export const SPRITE_PIXEL_KEYS: ReadonlySet<string> = new Set([
  'axis',
  'bevel_width',
  ...Object.values(SPECS).flatMap((spec) => spec[2] ?? []),
]);

export const spriteSchemas = {
  tile: {
    id: 'sprite.tile',
    since: 1 as const,
    doc: 'sprite',
    fields: {
      roughness: tileNumber(1, 0.85),
      metallic: tileNumber(1, 0),
      normal_strength: tileNumber(4),
    },
  },
  ...built,
  lit,
  grain: (mode: string) => (mode === 'directional' ? grainDir : grainStd),
};
