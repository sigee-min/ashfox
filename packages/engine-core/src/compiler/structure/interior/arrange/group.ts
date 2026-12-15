import { tagMatcher } from '../../../assets/tagQuery';
import type { TypedDesign } from '../../../../project/program/syntax/schemas';
import { CLOCKWISE_FACING, type CardinalFacing } from '../../../../project/structure/facings';
import { OPPOSITE } from '../../gridQuery';
import { failEval, type EvalState } from '../../weather/weathering';
import type { InteriorPropSpec, InteriorOpeningSpan } from '../contract';
import { packCellKey } from '../../tiles/voxelKey';
import { propCellRect, propFootprintCoords } from '../propFootprint';
import { propHeight, propSpanY, type ZoneFootprint } from '../zoneRect';

type Item = Extract<TypedDesign, { schema: 'arrangement' }>['value']['items'][number];

export const resolveArrangement = (
  state: EvalState,
  owner: string,
  spec: InteriorPropSpec,
  ref: string,
) => {
  const [alias, name, ...rest] = ref.split('.');
  const imp = name && state.units.get(owner)?.imports.find((i) => i.alias === alias);
  const file = imp ? state.relative(owner, imp.path) : owner;
  const record = state.units.get(file)?.records?.[imp ? name! : ref];
  if (rest.length || record?.schema !== 'arrangement')
    return failEval(owner, 'structure.unknown-arrangement', 'Unknown arrangement ' + ref);
  if (imp) state.usedImports.get(owner)?.add(imp.alias);
  if (!spec.profile || !tagMatcher(record.value.anchor.query)(spec.profile.tags))
    return failEval(owner, 'structure.invalid-anchor', spec.id + ' does not match ' + ref);
  return record.value;
};

const centered = (low: number, high: number, size: number) =>
  Math.floor((low + high + 1 - size) / 2);
const beside = (r: ZoneFootprint, w: number, d: number, side: CardinalFacing, n: number) => {
  const x = centered(r.x0, r.x1, w),
    z = centered(r.z0, r.z1, d);
  const offset = Math.ceil(n / 2) * (n % 2 ? 1 : -1);
  switch (side) {
    case 'north':
      return [x + offset * w, r.z0 - d] as const;
    case 'south':
      return [x + offset * w, r.z1 + 1] as const;
    case 'east':
      return [r.x1 + 1, z + offset * d] as const;
    case 'west':
      return [r.x0 - w, z + offset * d] as const;
  }
};

export const projectedSize = (spec: InteriorPropSpec, facing: CardinalFacing) => {
  const [w, d] = spec.size!;
  return facing === 'east' || facing === 'west' ? ([d, w] as const) : ([w, d] as const);
};

const atOpening = (
  child: InteriorPropSpec,
  opening: InteriorOpeningSpan | undefined,
  owner: string,
): InteriorPropSpec => {
  if (!opening) return failEval(owner, 'structure.missing-opening', 'No opening for ' + child.id);
  const facing = OPPOSITE[opening.wall];
  const [w, d] = projectedSize(child, facing);
  const [x, y, z] = opening.from;
  const [u, , v] = opening.to;
  const at = [centered(x, u, w), y, centered(z, v, d)] as const;
  return { ...child, at, facing, facing_explicit: true, at_explicit: true };
};

const stacked = (
  anchor: InteriorPropSpec,
  child: InteriorPropSpec,
  relation: 'above' | 'under',
  r: ZoneFootprint,
  owner: string,
): InteriorPropSpec => {
  const { facing } = anchor;
  const [w, d] = projectedSize(child, facing);
  const x = centered(r.x0, r.x1, w),
    z = centered(r.z0, r.z1, d);
  const member = { ...child, group_id: anchor.id, facing, facing_explicit: true };
  if (child.mount_on === 'ceiling') return { ...member, at: [x, child.at[1], z] };
  // Both poses translate together, so their footprint contact is invariant during search.
  const cells = propFootprintCoords(anchor, anchor.at[0], anchor.at[2], undefined, r);
  const support = new Set(cells.map((cell) => packCellKey(...cell)));
  if (!propFootprintCoords(member, x, z).some((cell) => support.has(packCellKey(...cell))))
    return failEval(owner, 'structure.interior-prop-unplaced', child.id + ' misses ' + anchor.id);
  const span = propSpanY(anchor);
  const y = relation === 'above' ? span.y1 : span.y0 - propHeight(child.profile);
  return { ...member, at: [x, y, z], group_support: true };
};
export const relativePlacement = (
  anchor: InteriorPropSpec,
  child: InteriorPropSpec,
  item: Item,
  index: number,
  openings: readonly InteriorOpeningSpan[],
  owner: string,
  mirrored: boolean,
): InteriorPropSpec => {
  if (item.at === 'on_top') return child;
  if (item.at === 'along_wall') return { ...child, against: 'wall', facing_explicit: false };
  if (item.at === 'in_opening') return atOpening(child, openings[index], owner);
  const r = propCellRect(anchor);
  if (item.at === 'under' || item.at === 'above') return stacked(anchor, child, item.at, r, owner);
  const sides = item.at === 'beside' ? [1, 3] : [0, 2, 1, 3];
  const offset = sides[index % sides.length]!;
  const side =
    CLOCKWISE_FACING[
      (CLOCKWISE_FACING.indexOf(anchor.facing) + (mirrored ? 4 - offset : offset)) % 4
    ]!;
  const facing =
    item.facing === 'parallel' ? anchor.facing : item.facing === 'outward' ? side : OPPOSITE[side];
  const [w, d] = projectedSize(child, facing);
  const [x, z] = beside(r, w, d, side, Math.floor(index / sides.length));
  return { ...child, group_id: anchor.id, at: [x, child.at[1], z], facing, facing_explicit: true };
};
