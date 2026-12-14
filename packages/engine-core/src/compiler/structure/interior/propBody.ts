import { propSpanY } from './zoneRect';
import {
  SUBVOXEL_UNITS_PER_BLOCK,
  type InteriorPropSpec,
  type InteriorRoomInput,
} from './contract';
import { resolvePropGeometry } from './propsDefinition';
import { materialsForStyle, NO_JOINS } from './propsGeo';

export interface BodySpan {
  readonly y0: number;
  readonly y1: number;
}

/** Resolve the suspension length before measuring and emitting the same geometry. */
export const resolveCeilingDrop = (spec: InteriorPropSpec, ceilY: number): InteriorPropSpec =>
  spec.mount_on === 'ceiling' && spec.drop_b === undefined && spec.at[1] < ceilY
    ? { ...spec, drop_b: ceilY - spec.at[1] }
    : spec;

/** Read the same draft geometry used by prop emission, once per immutable placement spec. */
export const bindPropBodySpans = (
  room: InteriorRoomInput,
): ((spec: InteriorPropSpec) => BodySpan) => {
  const cache = new WeakMap<InteriorPropSpec, BodySpan>();
  return (spec) => {
    const hit = cache.get(spec);
    if (hit) return hit;
    if (spec.profile) return propSpanY(spec);
    const { style, variant, poseSizeB, localSizeB } = resolvePropGeometry(
      spec,
      room.style_dna.furn,
    );
    const u = SUBVOXEL_UNITS_PER_BLOCK;
    const { boxes } = variant.build({
      spec,
      w16: poseSizeB[0] * u,
      d16: localSizeB[1] * u,
      mat: materialsForStyle(style, room.style_dna.mood),
      joins: NO_JOINS,
      style,
      seed: room.seed,
    });
    const span = {
      y0: spec.at[1] + (boxes.length === 0 ? 0 : Math.min(...boxes.map((box) => box.from[1])) / u),
      y1:
        spec.at[1] +
        Math.max(
          Math.max(0, ...boxes.map((box) => box.to[1])) / u,
          boxes.length === 0 && spec.mount_on === 'ceiling' ? (spec.drop_b ?? 0) : 0,
        ),
    };
    cache.set(spec, span);
    return span;
  };
};
