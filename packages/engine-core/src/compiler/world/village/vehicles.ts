import { round2 } from '@ashfox/internal-contracts';
import type { Vec3 } from '../../../model/identity';
import type { WorldCompiledLane, WorldCompiledSettlement } from '../contract';
import { WORLD_TIME_STAGES } from '../../../../../../packages/library/sdk/spec/worldManifest';
import { laneLength } from './laneLength';
import { isArterialLane, isSecondaryOrAlley } from './modernLane';
import type { WorldVehicleKind, WorldVehicleLoop } from './lifeTypes';

const TAXI_YELLOW_COLOR = 0xe6b422;

const URBAN_VEHICLE_COLORS: readonly number[] = [
  0xc4cad2, // silver
  0x2c4260, // navy
  0xe4e6e8, // white
  0x383e46, // charcoal
  TAXI_YELLOW_COLOR, // taxi yellow
  0x8f2d2c, // crimson
];

const VEHICLE_KINDS: readonly WorldVehicleKind[] = ['sedan', 'sedan', 'taxi', 'van', 'sedan'];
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
  settlement: string,
  seq: number,
  points: readonly Vec3[],
): WorldVehicleLoop => {
  const kind = VEHICLE_KINDS[seq % VEHICLE_KINDS.length]!;
  const color =
    kind === 'taxi' ? TAXI_YELLOW_COLOR : URBAN_VEHICLE_COLORS[seq % URBAN_VEHICLE_COLORS.length]!;
  const speedMps = kind === 'van' ? 5.2 : 6.4 + (seq % 3) * 0.55;
  return {
    id: `vehicle_${settlement}_${seq}`,
    settlement,
    kind,
    color,
    speedMps: round2(speedMps),
    points,
    closed: false,
    stages: WORLD_TIME_STAGES,
  };
};

const driveLoops = (
  settlement: string,
  lanes: readonly WorldCompiledLane[],
  matches: (lane: WorldCompiledLane) => boolean,
): WorldVehicleLoop[] => {
  const out: WorldVehicleLoop[] = [];
  for (const lane of lanes) {
    if (!matches(lane) || laneLength(lane.points, MIN_LANE_LEN_M) < MIN_LANE_LEN_M) continue;
    const offset = Math.min(lane.width * 0.24, 1.45);
    const forward = offsetLanePoints(lane.points, offset, 1);
    out.push(buildVehicleLoop(settlement, out.length + 1, forward));
    if (lane.width >= 5.2 && out.length < MAX_VEHICLES_PER_SETTLEMENT) {
      const reversed = offsetLanePoints(lane.points, offset, -1);
      out.push(buildVehicleLoop(settlement, out.length + 1, reversed));
    }
    if (out.length === MAX_VEHICLES_PER_SETTLEMENT) break;
  }
  return out;
};

/** Compiles smoothly animated arterial lane vehicle loops for modern urban settlements. */
export const planVehicles = (s: WorldCompiledSettlement): readonly WorldVehicleLoop[] => {
  if (s.regime !== 'modern_urban' || !s.village) return [];
  const arterial = driveLoops(s.name, s.village.lanes, isArterialLane);
  return arterial.length ? arterial : driveLoops(s.name, s.village.lanes, isSecondaryOrAlley);
};
