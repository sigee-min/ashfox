import { streetSection } from '../roadSurface';
import { round2 } from '@ashfox/internal-contracts';
import type { Vec3 } from '../../../model/identity';
import type { SettlementTheme, WorldCompiledLane, WorldCompiledSettlement } from '../contract';
import { WORLD_TIME_STAGES } from '../../../../../../packages/library/sdk/spec/worldManifest';
import { laneLength } from './laneLength';
import { isArterialLane, isSecondaryOrAlley } from './modernLane';
import type { WorldVehicleLoop } from './lifeTypes';

type Vehicle = SettlementTheme['vehicles'][number];
const MIN_LANE_LEN_M = 12;
const MAX_VEHICLES_PER_SETTLEMENT = 14;

/** Offsets a lane polyline laterally to the right-hand driving side of the carriageway. */
const offsetLanePoints = (
  points: readonly Vec3[],
  lateralM: number,
  direction: 1 | -1,
): readonly Vec3[] =>
  Array.from({ length: points.length }, (_, index) => {
    const i = direction === 1 ? index : points.length - 1 - index;
    const pt = points[i]!;
    const prev = points[i - direction] ?? pt;
    const next = points[i + direction] ?? pt;
    const dx = next[0] - prev[0];
    const dz = next[2] - prev[2];
    const len = Math.hypot(dx, dz) || 1;
    const [rx, rz] = [-dz / len, dx / len];
    return [round2(pt[0] + rx * lateralM), round2(pt[1]), round2(pt[2] + rz * lateralM)] as const;
  });

const buildVehicleLoop = (
  profile: Vehicle,
  settlement: string,
  seq: number,
  points: readonly Vec3[],
): WorldVehicleLoop => {
  const { model, kind, colors, speed, increment } = profile;
  const color = Number.parseInt(colors[seq % colors.length]!.slice(1), 16);
  const speedMps = speed + (seq % 3) * increment;
  return {
    id: `vehicle_${settlement}_${seq}`,
    settlement,
    kind,
    model,
    color,
    speedMps: round2(speedMps),
    points,
    closed: false,
    stages: WORLD_TIME_STAGES,
  };
};

const driveLoops = (
  theme: SettlementTheme,
  settlement: string,
  lanes: readonly WorldCompiledLane[],
  matches: (lane: WorldCompiledLane) => boolean,
): WorldVehicleLoop[] => {
  const out: WorldVehicleLoop[] = [];
  for (const lane of lanes) {
    if (!matches(lane) || laneLength(lane.points, MIN_LANE_LEN_M) < MIN_LANE_LEN_M) continue;
    const section = streetSection(theme, lane);
    for (let i = section.lanes.length - 1; i >= 0; i--) {
      const strip = section.lanes[i]!;
      const fleet = theme.vehicles.filter((v) => v.lane === strip.use);
      if (!fleet.length) continue;
      let index = (out.length + 1) % fleet.reduce((n, v) => n + v.share, 0);
      const vehicle = fleet.find((v) => (index -= v.share) < 0)!;
      const offset = (strip.offset / section.width) * lane.width;
      const points = offsetLanePoints(lane.points, Math.abs(offset), offset < 0 ? -1 : 1);
      out.push(buildVehicleLoop(vehicle, settlement, out.length + 1, points));
      if (out.length === MAX_VEHICLES_PER_SETTLEMENT) return out;
    }
  }
  return out;
};

/** Compiles smoothly animated arterial lane vehicle loops for modern urban settlements. */
export const planVehicles = (s: WorldCompiledSettlement): readonly WorldVehicleLoop[] => {
  if (!s.theme?.vehicles.length || !s.village) return [];
  const arterial = driveLoops(s.theme, s.name, s.village.lanes, isArterialLane);
  return arterial.length
    ? arterial
    : driveLoops(s.theme, s.name, s.village.lanes, isSecondaryOrAlley);
};
