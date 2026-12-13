import { blockSchema } from '@ashfox/internal-contracts';
const tileNumber = (max: number, defaultValue?: number) => ({
  type: { kind: 'number' as const, unit: 'none' as const, min: 0, max },
  optional: true,
  doc: 'tile',
  ...(defaultValue === undefined ? {} : { default: defaultValue }),
});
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
  part: blockSchema(
    'sprite.part',
    ['id', 'op', 'mask', 'material', 'at', 'shade'],
    ['scale', 'grain', 'mirror', 'pattern', 'clip_to', 'inset', 'alpha', 'feather'],
  ),
  fill: blockSchema('sprite.fill', ['id', 'op', 'material', 'pattern'], ['grain', 'alpha']),
  shape: blockSchema(
    'sprite.shape',
    ['id', 'op', 'shape', 'material', 'shade'],
    ['grain', 'mirror', 'pattern', 'clip', 'clip_to', 'inset', 'alpha', 'feather'],
  ),
  outline: blockSchema('sprite.outline', ['id', 'op', 'mode'], ['strength', 'inner_rim']),
  pattern: blockSchema(
    'sprite.pattern',
    ['id', 'op', 'material', 'pattern'],
    ['clip', 'clip_to', 'inset', 'alpha'],
  ),
  erase: blockSchema('sprite.erase', ['id', 'op', 'shape'], ['mirror', 'clip_to', 'inset']),
  document: blockSchema('sprite.document', ['masks', 'materials', 'item']),
  item: blockSchema('sprite.item', ['id', 'profile', 'layers'], ['canvas', 'slice']),
  solid: blockSchema('sprite.solid', ['kind']),
  gradient: blockSchema('sprite.gradient', ['kind', 'axis'], ['to_material', 'dither']),
  blotch: blockSchema('sprite.blotch', ['kind', 'scale', 'density', 'seed'], ['to_material']),
  stripe: blockSchema(
    'sprite.stripe',
    ['kind', 'axis', 'period', 'width'],
    ['offset', 'to_material'],
  ),
  brick: blockSchema(
    'sprite.brick',
    ['kind', 'width', 'height', 'seed'],
    ['mortar', 'stagger', 'mortar_material'],
  ),
  plank: blockSchema('sprite.plank', ['kind', 'height', 'seed'], ['joint', 'mortar_material']),
  bayer: blockSchema('sprite.bayer', ['kind', 'mode', 'density'], ['to_material']),
  cluster: blockSchema('sprite.cluster', ['kind', 'mode', 'density'], ['seed', 'to_material']),
  voronoi: blockSchema(
    'sprite.voronoi',
    ['kind', 'cells', 'seed'],
    ['jitter', 'edge_width', 'edge_material'],
  ),
  crack: blockSchema('sprite.crack', ['kind', 'count', 'seed'], ['crack_material']),
  lit: (axisRequired: boolean, axisOptional: boolean, supportsBevelWidth: boolean) =>
    blockSchema(
      'sprite.lit',
      axisRequired ? ['form', 'light', 'contrast', 'axis'] : ['form', 'light', 'contrast'],
      [
        'model',
        'specular',
        ...(axisOptional ? ['axis'] : []),
        ...(supportsBevelWidth ? ['bevel_width'] : []),
      ],
    ),
  flat: blockSchema('sprite.flat', ['form'], ['model']),
  grain: (mode: string) =>
    blockSchema(
      'sprite.grain',
      mode === 'directional' ? ['mode', 'axis', 'amount', 'seed'] : ['mode', 'amount', 'seed'],
    ),
  auto: blockSchema('sprite.auto', ['mode', 'base', 'preset']),
  explicit: blockSchema('sprite.explicit', ['mode', 'colors']),
  material: blockSchema('sprite.material', ['id', 'ramp']),
  mask: blockSchema('sprite.mask', ['id', 'width', 'height'], ['shape', 'shapes', 'mirror']),
  maskShape: blockSchema('sprite.maskShape', ['shape'], ['mode']),
  slice: blockSchema('sprite.slice', ['left', 'right', 'top', 'bottom']),
  rect: blockSchema(
    'sprite.rect',
    ['kind', 'x', 'y', 'width', 'height'],
    ['radius', 'chamfer', 'rotation'],
  ),
  ellipse: blockSchema('sprite.ellipse', ['kind', 'cx', 'cy', 'rx', 'ry'], ['rotation']),
  capsule: blockSchema('sprite.capsule', ['kind', 'x1', 'y1', 'x2', 'y2', 'radius'], ['r2']),
  line: blockSchema('sprite.line', ['kind', 'x1', 'y1', 'x2', 'y2', 'thickness']),
  polygon: blockSchema('sprite.polygon', ['kind', 'points'], ['radius']),
  blade: blockSchema(
    'sprite.blade',
    ['kind', 'x1', 'y1', 'x2', 'y2', 'base_width'],
    ['tip_width', 'belly', 'curve'],
  ),
  arc: blockSchema(
    'sprite.arc',
    ['kind', 'cx', 'cy', 'radius', 'thickness', 'start_deg', 'end_deg'],
    ['cap'],
  ),
  ring: blockSchema('sprite.ring', ['kind', 'cx', 'cy', 'radius', 'thickness']),
  star: blockSchema(
    'sprite.star',
    ['kind', 'cx', 'cy', 'outer_r', 'inner_r', 'points'],
    ['rotation', 'roundness'],
  ),
  bezier: blockSchema('sprite.bezier', ['kind', 'points', 'thickness'], ['end_thickness']),
  badge: blockSchema(
    'sprite.badge',
    ['kind', 'variant', 'cx', 'cy', 'rx', 'ry'],
    ['rotation', 'text', 'stroke'],
  ),
};
