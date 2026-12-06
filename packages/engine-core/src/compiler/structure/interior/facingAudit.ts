import type { CardinalFacing } from '../../../project/structure/contract';
import type { InteriorPropSpec, InteriorRoomInput, InteriorSubVoxelIR } from './contract';
import {
  FACING_DIR,
  FOCAL_PROP_KINDS,
  FRONT_ACCESS_KINDS,
  SEAT_PROP_KINDS,
  STATION_ACCESS_KINDS,
  WALL_BACKED_KINDS,
  backCellsOfRect,
  buildInteriorEnv,
  effectivePropFacing,
  findFocalAlongRay,
  findPropAtCell,
  frontCellsOfRect,
  isWallOrPartitionCell,
  propCellRect,
  sideCellsOfRect,
  type CellRect,
  type InteriorEnv,
} from './facingEnv';
import { packCellKey } from '../tiles/voxelKey';
import { DIRS_4, diningChairPoses, openingInwardCell } from './zoneRect';

interface SemanticAuditGateResult {
  readonly id: string;
  readonly passed: boolean;
  readonly message: string;
  readonly fix: string;
  readonly targets: readonly string[];
}

export const SEMANTIC_INTERIOR_GATE_IDS = [
  'chair_facing_wall',
  'backwards_wall_furniture',
  'blocked_seat_entry',
  'blocked_station_access',
  'unpaired_seat_misaligned',
] as const;

interface AuditCtx {
  readonly env: InteriorEnv;
  readonly props: readonly InteriorPropSpec[];
  readonly clearSet: ReadonlySet<number>;
}

const buildAuditCtx = (room: InteriorRoomInput, ir: InteriorSubVoxelIR): AuditCtx => {
  const nonPropBoxes = ir.boxes.filter((b) => {
    const tag = b.semantic_tag ?? '';
    return !tag.startsWith('prop:') && !tag.startsWith('story:') && !tag.startsWith('clutter:');
  });
  return {
    env: buildInteriorEnv(room, nonPropBoxes),
    props: room.props ?? [],
    clearSet: new Set(ir.clear_path_cells.map(([x, , z]) => packCellKey(x, z))),
  };
};

const isWalkableForAudit = (
  ctx: AuditCtx,
  x: number,
  z: number,
  y: number,
  selfId: string,
  zoneId?: string,
): boolean => {
  if (isWallOrPartitionCell(ctx.env, x, z, y, zoneId)) return false;
  if (y <= ctx.env.floorY + 0.8) return ctx.clearSet.has(packCellKey(x, z));
  return !findPropAtCell(x, z, y, selfId, ctx.props);
};

const checkChairFacingWall = (ctx: AuditCtx): SemanticAuditGateResult => {
  const targets: string[] = [];
  const details: string[] = [];
  for (const p of ctx.props) {
    if (p.kind === 'dining_set') {
      diningChairPoses(p).forEach((pose, idx) => {
        const [cx, cz] = [Math.floor(pose.cx), Math.floor(pose.cz)];
        const [dx, dz] = FACING_DIR[pose.facing];
        if (isWallOrPartitionCell(ctx.env, cx + dx, cz + dz, p.at[1], p.zone_id)) {
          const cid = `${p.id}:chair_${idx}`;
          targets.push(cid);
          details.push(`${cid} (facing ${pose.facing})`);
        }
      });
      continue;
    }
    if (!SEAT_PROP_KINDS.has(p.kind)) continue;
    const f = effectivePropFacing(p);
    const front = frontCellsOfRect(propCellRect(p), f);
    if (front.some(([x, z]) => isWallOrPartitionCell(ctx.env, x, z, p.at[1], p.zone_id))) {
      targets.push(p.id);
      details.push(`${p.id} (facing ${f} at ${p.at.join(',')})`);
    }
  }
  return {
    id: 'chair_facing_wall',
    passed: targets.length === 0,
    targets,
    message:
      targets.length === 0
        ? 'All seats orient away from adjacent solid walls with knee/entry clearance.'
        : `Seat(s) facing directly into wall: ${details.join('; ')}.`,
    fix:
      targets.length === 0
        ? 'Keep seats oriented away from walls toward focal props or open interior space.'
        : `Rotate seat(s) [${targets.join(', ')}] away from the adjacent wall or move 1+ blocks inward.`,
  };
};

const checkBackwardsWallFurniture = (ctx: AuditCtx): SemanticAuditGateResult => {
  const targets: string[] = [];
  const details: string[] = [];
  for (const p of ctx.props) {
    if (!WALL_BACKED_KINDS.has(p.kind)) continue;
    const f = effectivePropFacing(p);
    const rect = propCellRect(p);
    const front = frontCellsOfRect(rect, f);
    const back = backCellsOfRect(rect, f);
    const frontHitsWall = front.some(([x, z]) =>
      isWallOrPartitionCell(ctx.env, x, z, p.at[1], p.zone_id),
    );
    const frontBlockedWithOpenBack =
      p.mount_on !== 'wall' &&
      front.every(([x, z]) => !isWalkableForAudit(ctx, x, z, p.at[1], p.id, p.zone_id)) &&
      back.some(([x, z]) => isWalkableForAudit(ctx, x, z, p.at[1], p.id, p.zone_id));
    if (frontHitsWall || frontBlockedWithOpenBack) {
      targets.push(p.id);
      details.push(`${p.id} (facing ${f} at ${p.at.join(',')})`);
    }
  }
  return {
    id: 'backwards_wall_furniture',
    passed: targets.length === 0,
    targets,
    message:
      targets.length === 0
        ? 'All wall-backed furniture faces open interior space.'
        : `Backwards wall furniture detected: ${details.join('; ')}.`,
    fix:
      targets.length === 0
        ? 'Keep wall-backed shelving, cabinets, display cases, and fireplaces facing the room.'
        : `Flip facing on [${targets.join(', ')}] so back hugs the wall and front faces open space.`,
  };
};

const hasDiningChairAccess = (
  ctx: AuditCtx,
  cx: number,
  cz: number,
  facing: CardinalFacing,
  y: number,
  propId: string,
  zoneId?: string,
): boolean => {
  const [fdx, fdz] = FACING_DIR[facing];
  return DIRS_4.some(
    ([dx, dz]) =>
      !(dx === fdx && dz === fdz) && isWalkableForAudit(ctx, cx + dx, cz + dz, y, propId, zoneId),
  );
};

const checkSeatEntry = (ctx: AuditCtx): SemanticAuditGateResult => {
  const targets: string[] = [];
  for (const p of ctx.props) {
    if (p.kind === 'dining_set') {
      diningChairPoses(p).forEach((pose, idx) => {
        const [cx, cz] = [Math.floor(pose.cx), Math.floor(pose.cz)];
        if (!hasDiningChairAccess(ctx, cx, cz, pose.facing, p.at[1], p.id, p.zone_id)) {
          targets.push(`${p.id}:chair_${idx}`);
        }
      });
      continue;
    }
    if (!SEAT_PROP_KINDS.has(p.kind)) continue;
    const f = effectivePropFacing(p);
    const rect = propCellRect(p);
    const front = frontCellsOfRect(rect, f);
    const focal = findFocalAlongRay(rect, f, p.at[1], p.id, ctx.env, ctx.props, 1);
    const checkCells =
      focal !== null ? [...backCellsOfRect(rect, f), ...sideCellsOfRect(rect, f)] : front;
    if (!checkCells.some(([x, z]) => isWalkableForAudit(ctx, x, z, p.at[1], p.id, p.zone_id))) {
      targets.push(p.id);
    }
  }
  return {
    id: 'blocked_seat_entry',
    passed: targets.length === 0,
    targets,
    message:
      targets.length === 0
        ? 'All seats have >= 1 reachable walkable entry cell.'
        : `Seat(s) with blocked entry access: ${targets.join(', ')}.`,
    fix:
      targets.length === 0
        ? 'Keep at least one walkable access cell adjacent to or in front of each seat.'
        : `Clear >= 1 walkable access cell for seat(s) [${targets.join(', ')}].`,
  };
};

const stationHasAccess = (ctx: AuditCtx, p: InteriorPropSpec): boolean => {
  const f = effectivePropFacing(p);
  const rect = propCellRect(p);
  const front = frontCellsOfRect(rect, f);
  if (FRONT_ACCESS_KINDS.has(p.kind)) {
    if (front.some(([x, z]) => isWalkableForAudit(ctx, x, z, p.at[1], p.id, p.zone_id))) {
      return true;
    }
    const isDeskOrCounter =
      p.kind === 'counter' ||
      p.kind === 'l_counter' ||
      p.kind === 'terminal' ||
      p.kind === 'terminals' ||
      p.kind === 'console_terminal';
    if (!isDeskOrCounter) return false;
    const hasPairedSeat = front.some(([x, z]) => {
      const hit = findPropAtCell(x, z, p.at[1], p.id, ctx.props);
      return hit !== undefined && SEAT_PROP_KINDS.has(hit.kind);
    });
    return (
      hasPairedSeat &&
      sideCellsOfRect(rect, f).some(([x, z]) =>
        isWalkableForAudit(ctx, x, z, p.at[1], p.id, p.zone_id),
      )
    );
  }
  const perimeter = [...front, ...backCellsOfRect(rect, f), ...sideCellsOfRect(rect, f)];
  return perimeter.some(([x, z]) => isWalkableForAudit(ctx, x, z, p.at[1], p.id, p.zone_id));
};

const collectBlockedDoors = (ctx: AuditCtx): readonly string[] =>
  ctx.env.room.openings
    .filter((op) => (op.kind === 'door' || op.kind === 'arch') && op.from[1] <= ctx.env.floorY + 1)
    .filter((op) => {
      const [ix, , iz] = openingInwardCell(op);
      return !ctx.clearSet.has(packCellKey(ix, iz));
    })
    .map((op) => op.id);

const checkStationAccess = (ctx: AuditCtx): SemanticAuditGateResult => {
  const propTargets = ctx.props
    .filter(
      (p) =>
        STATION_ACCESS_KINDS.has(p.kind) && p.kind !== 'wall_shelf' && !stationHasAccess(ctx, p),
    )
    .map((p) => p.id);
  const targets = [...propTargets, ...collectBlockedDoors(ctx)];
  return {
    id: 'blocked_station_access',
    passed: targets.length === 0,
    targets,
    message:
      targets.length === 0
        ? 'All stations, counters, terminals, and doorways have walkable front access.'
        : `Blocked station or doorway access: ${targets.join(', ')}.`,
    fix:
      targets.length === 0
        ? 'Keep >= 1 open walkable cell in front of stations and doorways.'
        : `Clear >= 1 walkable access cell in front of [${targets.join(', ')}].`,
  };
};

const findAdjacentFocal = (
  rect: CellRect,
  y: number,
  selfId: string,
  props: readonly InteriorPropSpec[],
): InteriorPropSpec | undefined => {
  for (const side of ['north', 'south', 'east', 'west'] as const) {
    for (const [x, z] of frontCellsOfRect(rect, side)) {
      const hit = findPropAtCell(x, z, y, selfId, props);
      if (hit && FOCAL_PROP_KINDS.has(hit.kind)) return hit;
    }
  }
  return undefined;
};

const directionTowardTarget = (from: CellRect, to: CellRect): CardinalFacing => {
  const dx = (to.x0 + to.x1) * 0.5 - (from.x0 + from.x1) * 0.5;
  const dz = (to.z0 + to.z1) * 0.5 - (from.z0 + from.z1) * 0.5;
  if (Math.abs(dx) >= Math.abs(dz)) return dx >= 0 ? 'east' : 'west';
  return dz >= 0 ? 'south' : 'north';
};

const checkSeatAlignment = (ctx: AuditCtx): SemanticAuditGateResult => {
  const targets: string[] = [];
  const hints: string[] = [];
  for (const p of ctx.props) {
    if (!SEAT_PROP_KINDS.has(p.kind)) continue;
    const f = effectivePropFacing(p);
    const rect = propCellRect(p);
    if (findFocalAlongRay(rect, f, p.at[1], p.id, ctx.env, ctx.props, 2)) continue;
    const adj = findAdjacentFocal(rect, p.at[1], p.id, ctx.props);
    const groupFocal = p.group_id
      ? ctx.props.find(
          (o) => o.id !== p.id && o.group_id === p.group_id && FOCAL_PROP_KINDS.has(o.kind),
        )
      : undefined;
    const expectedTarget = adj ?? groupFocal;
    if (!expectedTarget) continue;
    const wantFacing = directionTowardTarget(rect, propCellRect(expectedTarget));
    targets.push(p.id);
    hints.push(`set ${p.id} facing=${wantFacing} toward ${expectedTarget.id}`);
  }
  return {
    id: 'unpaired_seat_misaligned',
    passed: targets.length === 0,
    targets,
    message:
      targets.length === 0
        ? 'All paired/adjacent seats are aligned toward their focal table, terminal, or hearth.'
        : `Misaligned seat(s): ${hints.join('; ')}.`,
    fix:
      targets.length === 0
        ? 'Keep seats oriented toward adjacent tables, counters, terminals, and fireplaces.'
        : `Reorient misaligned seat(s): ${hints.join('; ')}.`,
  };
};

/** Evaluates semantic facing, wall-backing, entry/station clearance, and seat alignment hard gates. */
export const evaluateInteriorSemanticGates = (
  room: InteriorRoomInput,
  ir: InteriorSubVoxelIR,
): readonly SemanticAuditGateResult[] => {
  const ctx = buildAuditCtx(room, ir);
  return [
    checkChairFacingWall(ctx),
    checkBackwardsWallFurniture(ctx),
    checkSeatEntry(ctx),
    checkStationAccess(ctx),
    checkSeatAlignment(ctx),
  ];
};
