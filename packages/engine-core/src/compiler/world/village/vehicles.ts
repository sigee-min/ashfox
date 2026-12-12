import { round2 } from '@ashfox/internal-contracts';
import type { Vec3 } from '../../../model/identity';
import type { WorldCompiledLane, WorldCompiledSettlement } from '../contract';
import { WORLD_TIME_STAGES } from '../../../../../../packages/library/sdk/spec/worldManifest';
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

const laneLength = (points: readonly Vec3[]): number => {
  let len = 0;
  for (let i = 1; i < points.length; i += 1) {
    const [a, b] = [points[i - 1]!, points[i]!];
    len += Math.hypot(b[0] - a[0], b[2] - a[2]);
  }
  return len;
};

/** Offsets a lane polyline laterally to the right-hand driving side of the carriageway. */
const offsetLanePoints = (points: readonly Vec3[], lateralM: number): readonly Vec3[] =>
  points.map((pt, i) => {
    const prev = points[Math.max(0, i - 1)]!;
    const next = points[Math.min(points.length - 1, i + 1)]!;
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

const selectDriveLanes = (lanes: readonly WorldCompiledLane[]): readonly WorldCompiledLane[] => {
  const eligible = lanes.filter(
    (l) =>
      l.targetAlias === undefined && l.points.length >= 2 && laneLength(l.points) >= MIN_LANE_LEN_M,
  );
  const arterial = eligible.filter((l) => l.rank === 'avenue' || l.rank === 'ring');
  return arterial.length > 0 ? arterial : eligible;
};

/** Compiles smoothly animated arterial lane vehicle loops for `modern_urban` settlements. */
export const planVehicles = (s: WorldCompiledSettlement): readonly WorldVehicleLoop[] => {
  if (s.regime !== 'modern_urban' || !s.village) return [];
  const driveLanes = selectDriveLanes(s.village.lanes);
  if (driveLanes.length === 0) return [];
  const out: WorldVehicleLoop[] = [];
  let seq = 0;
  for (const lane of driveLanes) {
    if (out.length >= MAX_VEHICLES_PER_SETTLEMENT) break;
    const offset = Math.min(lane.width * 0.24, 1.45);
    const forward = offsetLanePoints(lane.points, offset);
    out.push(buildVehicleLoop(s.name, (seq += 1), forward));
    if (lane.width >= 5.2 && out.length < MAX_VEHICLES_PER_SETTLEMENT) {
      const reversed = offsetLanePoints([...lane.points].reverse(), offset);
      out.push(buildVehicleLoop(s.name, (seq += 1), reversed));
    }
  }
  return out;
};
