import { blockSchema } from '@ashfox/internal-contracts';
const placement = ['at', 'origin', 'relative', 'mirror', 'turn', 'repeat', 'anchors'];
const paint = ['id', 'op', 'material', 'tone'];
const options = ['top', 'shadow', 'finish', 'outline', 'intent', 'dither', 'clip_to', 'inset'];
export const spriteSchemas = {
  finish: blockSchema('sprite.finish', ['id', 'top', 'shadow']),
  part: blockSchema('sprite.part', [...paint, 'mask'], [...options, ...placement]),
  group: blockSchema('sprite.group', ['id', 'op', 'layers'], [...placement, 'overrides']),
  instance: blockSchema('sprite.instance', ['id', 'op', 'use'], [...placement, 'overrides']),
  definition: blockSchema(
    'sprite.definition',
    ['id', 'layers'],
    ['origin', 'anchors', 'overrides'],
  ),
  anchor: blockSchema('sprite.anchor', ['id', 'at']),
  repeat: blockSchema('sprite.repeat', ['count'], ['step', 'radius']),
  override: blockSchema(
    'sprite.override',
    ['target'],
    ['move', 'hide', 'material', 'mask', 'turn', 'mirror'],
  ),
  shape: blockSchema('sprite.shape', [...paint, 'shape'], options),
  fill: blockSchema('sprite.fill', paint, options),
  document: blockSchema('sprite.document', ['masks', 'materials', 'item'], ['finishes', 'parts']),
  item: blockSchema(
    'sprite.item',
    ['id', 'profile', 'layers'],
    ['canvas', 'slice', 'layout', 'hit', 'frames', 'clips'],
  ),
  frame: blockSchema('sprite.frame', ['id'], ['from', 'overrides']),
  clip: blockSchema('sprite.clip', ['id', 'ticks_per_second', 'loop', 'steps'], ['events', 'bind']),
  bind: blockSchema('sprite.bind', ['state'], ['enter']),
  layout: blockSchema('sprite.layout', ['minimum', 'content'], ['horizontal', 'vertical']),
  material: blockSchema('sprite.material', ['id', 'ramp'], ['opacity']),
  mask: blockSchema('sprite.mask', ['id', 'size'], ['shapes']),
  maskShape: blockSchema('sprite.maskShape', ['shape'], ['mode', 'tone']),
  slice: blockSchema('sprite.slice', ['left', 'right', 'top', 'bottom']),
  disc: blockSchema('sprite.disc', ['kind', 'at', 'size']),
  rect: blockSchema('sprite.rect', ['kind', 'at', 'size'], ['radius', 'chamfer', 'rotate']),
  ellipse: blockSchema('sprite.ellipse', ['kind', 'at', 'rx', 'ry'], ['rotate']),
  capsule: blockSchema('sprite.capsule', ['kind', 'from', 'to', 'radius'], ['r2']),
  line: blockSchema('sprite.line', ['kind', 'from', 'to', 'thickness']),
  polygon: blockSchema('sprite.polygon', ['kind', 'points'], ['radius']),
  blade: blockSchema(
    'sprite.blade',
    ['kind', 'from', 'to', 'base_width'],
    ['tip_width', 'belly', 'curve'],
  ),
  arc: blockSchema(
    'sprite.arc',
    ['kind', 'at', 'radius', 'thickness', 'start_deg', 'end_deg'],
    ['cap'],
  ),
  ring: blockSchema('sprite.ring', ['kind', 'at', 'radius', 'thickness']),
  star: blockSchema(
    'sprite.star',
    ['kind', 'at', 'outer_r', 'inner_r', 'points'],
    ['rotate', 'roundness'],
  ),
  bezier: blockSchema('sprite.bezier', ['kind', 'points', 'thickness'], ['end_thickness']),
  patch: blockSchema('sprite.patch', ['kind', 'at', 'rows'], ['index']),
};
