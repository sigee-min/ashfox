import { type InteriorDraperyAst } from '../../../project/structure/interiorDef';
import {
  type InteriorDraperySpec,
  type InteriorDraperyTarget,
  type InteriorOpeningSpan,
  SUBVOXEL_UNITS_PER_BLOCK,
} from './contract';
import { OPPOSITE, OUTWARD } from '../spatial';
import { PLEATED_DRAPERY_KINDS } from '../../../project/structure/interiorItems';
import { type StructureRoomMeta } from '../contract';
export const optFields = <T extends object>(entries: readonly [string, unknown][]): Partial<T> => {
  const out: Record<string, unknown> = {};
  for (const [k, v] of entries) {
    if (v !== undefined) out[k] = v;
  }
  return out as Partial<T>;
};

const expandOpeningDrapery = (
  d: InteriorDraperyAst,
  openings: readonly InteriorOpeningSpan[],
): readonly InteriorDraperySpec[] => {
  const u = SUBVOXEL_UNITS_PER_BLOCK;
  const wantWindow = d.on_target === 'windows';
  const matches = openings.filter((o) =>
    wantWindow
      ? o.kind === 'window' || o.kind === 'bay_window'
      : o.kind === 'door' || o.kind === 'arch',
  );
  return matches.map((op, i) => {
    const [dx, dz] = OUTWARD[OPPOSITE[op.wall]];
    const [offX, offZ] = [dx * 9.5, dz * 9.5];
    return {
      id: `${d.id}_${i}`,
      kind: d.kind,
      on_target: d.on_target as InteriorDraperyTarget,
      from_16: [op.from[0] * u + offX, (op.to[1] + 1) * u, op.from[2] * u + offZ],
      to_16: [(op.to[0] + 1) * u + offX, op.from[1] * u, (op.to[2] + 1) * u + offZ],
      facing: op.wall,
      sag_16: d.sag_16 ?? 4,
      ...(PLEATED_DRAPERY_KINDS.has(d.kind) && d.pleats !== undefined ? { pleats: d.pleats } : {}),
      tieback: d.tieback ?? d.kind === 'curtains',
      ...(d.split_panels !== undefined ? { split_panels: d.split_panels } : {}),
      ...(d.color ? { color: d.color } : {}),
      ...(d.tile_id ? { tile_id: d.tile_id } : {}),
    };
  });
};

const buildDraperyOpt = (d: InteriorDraperyAst): Partial<InteriorDraperySpec> =>
  optFields<InteriorDraperySpec>([
    ['facing', d.facing],
    ['pleats', PLEATED_DRAPERY_KINDS.has(d.kind) ? d.pleats : undefined],
    ['tieback', d.tieback],
    ['split_panels', d.split_panels],
    ['color', d.color],
    ['tile_id', d.tile_id],
  ]);

export const resolveImplicitCeilingSpan = (
  room: Pick<StructureRoomMeta, 'from' | 'to'>,
): {
  readonly from_16: readonly [number, number, number];
  readonly to_16: readonly [number, number, number];
  readonly sag_16: number;
} => {
  const u = SUBVOXEL_UNITS_PER_BLOCK;
  const cy16 = room.to[1] * u - 4;
  const midZ16 = ((room.from[2] + room.to[2] + 1) * u) / 2;
  return {
    from_16: [(room.from[0] + 1) * u + 8, cy16, midZ16],
    to_16: [room.to[0] * u - 8, cy16, midZ16],
    sag_16: 6,
  };
};

export const expandDraperyForRoom = (
  d: InteriorDraperyAst,
  room: StructureRoomMeta,
  openings: readonly InteriorOpeningSpan[],
): readonly InteriorDraperySpec[] => {
  const opt = buildDraperyOpt(d);
  if (d.from_16 && d.to_16) {
    return [
      {
        id: d.id,
        kind: d.kind,
        on_target: d.on_target as InteriorDraperyTarget,
        from_16: d.from_16,
        to_16: d.to_16,
        sag_16: d.sag_16 ?? 4,
        ...opt,
      },
    ];
  }
  if (d.on_target === 'windows' || d.on_target === 'doors')
    return expandOpeningDrapery(d, openings);
  const span = resolveImplicitCeilingSpan(room);
  return [
    {
      id: d.id,
      kind: d.kind,
      on_target: d.on_target as InteriorDraperyTarget,
      from_16: span.from_16,
      to_16: span.to_16,
      sag_16: d.sag_16 ?? span.sag_16,
      ...opt,
    },
  ];
};
