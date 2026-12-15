import { streetSection } from '../roadSurface';
import { round2 } from '@ashfox/internal-contracts';
import type { Vec3 } from '../../../model/identity';
import type { SettlementTheme, WorldCompiledLane, WorldCompiledSettlement } from '../contract';
import { WORLD_TIME_STAGES } from '../../../../../../packages/library/sdk/spec/worldManifest';
import type { CorridorSite } from './lifeSites';
import { sampleBoulevardGradeY, worldPoint } from './boulevard/frame';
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

const laneSpeed = (profile: Vehicle, seq: number) =>
  round2(profile.speed + (seq % 3) * profile.increment);

const buildVehicleLoop = (
  profile: Vehicle,
  settlement: string,
  seq: number,
  points: readonly Vec3[],
  speedMps = laneSpeed(profile, seq),
): WorldVehicleLoop => {
  const { model, kind, colors } = profile;
  const color = Number.parseInt(colors[seq % colors.length]!.slice(1), 16);
  return {
    id: `vehicle_${settlement}_${seq}`,
    settlement,
    kind,
    model,
    color,
    speedMps,
    points,
    closed: false,
    stages: WORLD_TIME_STAGES,
  };
};

const vehicleAt = (fleet: readonly Vehicle[], seq: number) => {
  let index = seq % fleet.reduce((n, v) => n + v.share, 0);
  return fleet.find((v) => (index -= v.share) < 0)!;
};

const boulevardLoops = ({ section, theme, name }: CorridorSite): WorldVehicleLoop[] => {
  const fleet = theme.vehicles.filter((v) => v.lane === 'drive');
  if (!fleet.length || section.length < MIN_LANE_LEN_M) return [];
  return section.carriageways.flatMap((lane) => {
    const bars = new Set(
      section.crossings.map((c) => c.stopBars.find((b) => b.side === lane.side)!.station),
    );
    const stations = [...new Set([...section.gradeProfile.map((p) => p.station), ...bars])].sort(
      (a, b) => lane.direction * (a - b),
    );
    const points = stations.map((station): Vec3 => {
      const [x, z] = worldPoint(section, station, lane.centerOffset);
      return [x, sampleBoulevardGradeY(section.gradeProfile, station), z];
    });
    const holds = stations.flatMap((station, at) => (bars.has(station) ? [{ at, dwellS: 2 }] : []));
    const seq = lane.index + 1;
    const profile = vehicleAt(fleet, seq);
    const speedMps = laneSpeed(profile, seq);
    // Equal pace on one lane. Even a follower passing every hold during its
    // headway must have six horizontal metres of travel left before the leader.
    const gap = 6 * Math.hypot(1, theme.slope) + holds.reduce((d, h) => d + h.dwellS * speedMps, 0);
    const length = Math.max(1, Math.min(4, Math.floor(section.length / gap)));
    return Array.from({ length }, (_, i) => ({
      ...buildVehicleLoop(profile, name, seq + i * section.laneCount, points, speedMps),
      holds,
      phase: (i + seq / (section.laneCount + 1)) / length,
    }));
  });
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
      const vehicle = vehicleAt(fleet, out.length + 1);
      const offset = (strip.offset / section.width) * lane.width;
      const points = offsetLanePoints(lane.points, Math.abs(offset), offset < 0 ? -1 : 1);
      out.push(buildVehicleLoop(vehicle, settlement, out.length + 1, points));
      if (out.length === MAX_VEHICLES_PER_SETTLEMENT) return out;
    }
  }
  return out;
};

/** Compiles smoothly animated arterial lane vehicle loops for modern urban settlements. */
export const planVehicles = (
  s: WorldCompiledSettlement | CorridorSite,
): readonly WorldVehicleLoop[] => {
  if ('section' in s) return boulevardLoops(s);
  if (!s.theme?.vehicles.length || !s.village) return [];
  const arterial = driveLoops(s.theme, s.name, s.village.lanes, isArterialLane);
  return arterial.length
    ? arterial
    : driveLoops(s.theme, s.name, s.village.lanes, isSecondaryOrAlley);
};
