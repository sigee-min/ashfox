import { type StructureCatalog } from '../structure/tiles/catalog';
import {
  evaluateExprVec2,
  evaluateExprVec3,
  evaluateScalarInt,
} from '../../project/structure/expr';
import type { CardinalFacing, StructureSourceUnit } from '../../project/structure/contract';
import type { EvaluatedStructureResult, StructureGrid } from '../structure/contract';
import { describeBlockState } from '../structure/tiles/blocks';
import {
  type WorldStructureDoorThreshold,
  type WorldStructureInteriorProp,
  type WorldStructureRef,
} from '../world';
import { type StructureDependencies } from './worldDependencies';
const FACING_DIR: Readonly<Record<CardinalFacing, readonly [number, number, number]>> = {
  north: [0, 0, -1],
  south: [0, 0, 1],
  east: [1, 0, 0],
  west: [-1, 0, 0],
};
const appendFloorVolumes = (
  op: Extract<StructureSourceUnit['ops'][number], { op: 'floor' }>,
  params: StructureSourceUnit['params'],
  path: string,
  hw: number,
  hd: number,
  vols: {
    readonly id: string;
    readonly min: readonly [number, number, number];
    readonly max: readonly [number, number, number];
  }[],
): void => {
  const fy = evaluateScalarInt(op.y, params, path);
  const fh = evaluateScalarInt(op.height, params, path);
  if (fy >= 0) return;
  const rooms = op.ops.filter((c): c is Extract<typeof c, { op: 'room' }> => c.op === 'room');
  if (rooms.length === 0) {
    vols.push({
      id: op.name,
      min: [-hw, fy, -hd],
      max: [hw, Math.min(0, fy + fh), hd],
    });
    return;
  }
  for (const child of rooms) {
    const [rx, rz] = evaluateExprVec2(child.from, params, path);
    const [rw, rd] = evaluateExprVec2(child.size, params, path);
    vols.push({
      id: child.name,
      min: [rx - hw, fy, rz - hd],
      max: [rx + rw - hw, Math.min(0, fy + fh), rz + rd - hd],
    });
  }
};

const extractStructureSubterraneanMeta = (structure: StructureSourceUnit, path: string) => {
  const [w, _h, d] = structure.size!;
  const [hw, hd] = [w / 2, d / 2];
  const vols: {
    readonly id: string;
    readonly min: readonly [number, number, number];
    readonly max: readonly [number, number, number];
  }[] = [];
  const sockets: {
    readonly id: string;
    readonly position: readonly [number, number, number];
    readonly normal: readonly [number, number, number];
  }[] = [];
  for (const op of structure.ops) {
    if (op.op === 'floor') {
      appendFloorVolumes(op, structure.params, path, hw, hd, vols);
      continue;
    }
    if (op.op !== 'anchor' || op.schema !== 'std.entry' || !op.at) continue;
    const [ax, ay, az] = evaluateExprVec3(op.at, structure.params, path);
    if (ay < 0) {
      sockets.push({
        id: op.name,
        position: [ax - hw + 0.5, ay, az - hd + 0.5],
        normal: FACING_DIR[op.facing ?? op.wall ?? 'south'],
      });
    }
  }
  return {
    ...(vols.length > 0 ? { subterraneanVolumes: vols } : {}),
    ...(sockets.length > 0 ? { subterraneanSockets: sockets } : {}),
  };
};

const extractDoorThresholds = (grid: StructureGrid): readonly WorldStructureDoorThreshold[] => {
  const out: WorldStructureDoorThreshold[] = [];
  const baseY = grid.originY && grid.originY < 0 ? -grid.originY : 0;
  for (const op of grid.openings) {
    if (op.kind !== 'door' || op.from[1] > baseY + 2) continue;
    const midX = Math.floor((op.from[0] + op.to[0]) * 0.5);
    const midZ = Math.floor((op.from[2] + op.to[2]) * 0.5);
    const [ox, , oz] = FACING_DIR[op.wall];
    out.push({
      localBlock: [midX + ox, op.from[1] - 1, midZ + oz],
      wall: op.wall,
    });
  }
  return out;
};

const extractInteriorProps = (grid: StructureGrid): readonly WorldStructureInteriorProp[] => {
  const out: WorldStructureInteriorProp[] = [];
  for (const room of grid.interiors ?? []) {
    for (const m of room.custom_mounts) {
      out.push({
        roomId: room.room_id,
        propId: m.id,
        assetAlias: m.asset_alias,
        at16: m.at_16,
        facing: m.facing,
      });
    }
  }
  return out;
};

export const worldStructureRef = (
  catalog: StructureCatalog,
  path: string,
  { unit, grid }: EvaluatedStructureResult,
  emissiveAliases: StructureDependencies['emissiveAliases'],
  design?: string,
): WorldStructureRef => {
  const doorThresholds = extractDoorThresholds(grid);
  return {
    id: design === undefined ? unit.id : `${unit.id}.${design}`,
    size: unit.size!,
    building: {
      ...catalog.building(unit.traits.tags),
      activities: [
        ...unit.traits.activities,
        ...(grid.interiors ?? []).flatMap((room) =>
          room.playable_meta.hooks.flatMap((hook) =>
            'station_kind' in hook ? [hook.station_kind] : [],
          ),
        ),
      ],
    },
    ...extractStructureSubterraneanMeta(unit, path),
    grid,
    emissiveAliases,
    blockDescriptors: grid.states.map(describeBlockState),
    ...(doorThresholds.length > 0 ? { doorThresholds } : {}),
    customPlacements: grid.customPlacements,
    interiorProps: extractInteriorProps(grid),
  };
};
