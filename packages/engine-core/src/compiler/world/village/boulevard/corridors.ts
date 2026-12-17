import type { Vec3 } from '../../../../model/identity';
import type { CorridorSite } from '../lifeSites';
import { headingDeg } from '../lifeLoop';
import type { BoulevardSection, BoulevardSide } from './contract';
import { sampleBoulevardGradeY, worldPoint } from './frame';

interface Stop {
  readonly name: string;
  readonly station: number;
  readonly side: BoulevardSide;
  readonly activity: string;
  readonly facingDeg: number;
}

const project = (
  section: BoulevardSection,
  [x, z]: readonly [number, number],
  axis: readonly [number, number],
) => (x - section.from[0]) * axis[0] + (z - section.from[1]) * axis[1];

const stopsOf = ({ section, placements }: CorridorSite): Stop[] => {
  const stops: Stop[] = [];
  for (const slot of section.furnitureSlots) {
    if (slot.side === 'median' || (slot.kind !== 'bus_stop' && slot.kind !== 'subway_exit'))
      continue;
    const { station, side, kind: activity } = slot;
    const [x, , z] = slot.position;
    stops.push({
      name: slot.prop.name,
      station,
      side,
      activity,
      facingDeg: headingDeg(worldPoint(section, station, walkOffset(section, side)), [x, z]),
    });
  }
  for (const p of placements) {
    if (!p.doorThreshold) continue;
    const side = project(section, p.doorThreshold, section.right) < 0 ? 'left' : 'right';
    stops.push({
      name: p.alias,
      station: project(section, p.doorThreshold, section.axis),
      side,
      activity: 'podium',
      facingDeg: (p.facingDeg + 180) % 360,
    });
  }
  return stops;
};

const walkOffset = (section: BoulevardSection, side: BoulevardSide) => {
  const { walkBand } = section.sidewalks.find((s) => s.side === side)!;
  return (
    (project(section, walkBand[0]!, section.right) +
      project(section, walkBand[3]!, section.right)) /
    2
  );
};

const intermediate = (section: BoulevardSection, from: number, to: number) => {
  const inner = section.gradeProfile.filter(
    (p) => p.station > Math.min(from, to) && p.station < Math.max(from, to),
  );
  return from < to ? inner : inner.reverse();
};

const pathBetween = (section: BoulevardSection, a: Stop, b: Stop) => {
  const points: Vec3[] = [];
  const append = (station: number, offset: number, curb: number) => {
    const [x, z] = worldPoint(section, station, offset);
    points.push([x, sampleBoulevardGradeY(section.gradeProfile, station) + curb, z]);
  };
  const walk = (side: BoulevardSide, from: number, to: number) => {
    const offset = walkOffset(section, side);
    const curb = section.sidewalks.find((s) => s.side === side)!.curbHeightM;
    append(from, offset, curb);
    for (const p of intermediate(section, from, to)) append(p.station, offset, curb);
    if (from !== to) append(to, offset, curb);
  };
  if (a.side === b.side) walk(a.side, a.station, b.station);
  else {
    const mid = (a.station + b.station) / 2;
    const { station } = section.crossings.reduce((best, c) =>
      Math.abs(c.station - mid) < Math.abs(best.station - mid) ? c : best,
    );
    walk(a.side, a.station, station);
    for (const side of [a.side, b.side]) {
      const sidewalk = section.sidewalks.find((s) => s.side === side)!;
      append(station, (side === 'left' ? -1 : 1) * sidewalk.curbOffset, 0);
    }
    walk(b.side, station, b.station);
  }
  return points;
};

const pause = ({ activity, facingDeg }: Stop, at: number) => ({
  activity,
  facingDeg,
  at,
  dwellS: 5,
});

/** One traveller per 20 m of walk band. Only a zebra can connect opposite sidewalks. */
export const corridorTrips = (site: CorridorSite, budget: number) => {
  const { section } = site;
  const stops = stopsOf(site);
  const podiums = stops.filter((s) => s.activity === 'podium');
  const transit = stops.filter((s) => s.activity !== 'podium');
  const origins = podiums.length ? podiums : transit;
  const pairs = origins.flatMap((a) => {
    const reachable = stops.filter(
      (b) =>
        b !== a && (a.side === b.side ? a.station !== b.station : section.crossings.length > 0),
    );
    const targets = reachable.filter((b) => b.activity !== 'podium');
    return (targets.length ? targets : reachable).map((b) => ({ a, b }));
  });
  if (!pairs.length) return [];
  const length = Math.min(budget, Math.floor((section.length * section.sidewalks.length) / 20));
  return Array.from({ length }, (_, i) => {
    const { a, b } = pairs[Math.floor((i * pairs.length) / length)]!;
    const leg = pathBetween(section, a, b);
    const points = [...leg, ...leg.slice(0, -1).reverse()];
    return { home: a.name, loop: { points, stops: [pause(a, 0), pause(b, leg.length - 1)] } };
  });
};
