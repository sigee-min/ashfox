import { compareText } from '@ashfox/internal-contracts';
import type { SourceSpan } from '../../project/source/contract';
import { WorldReachTieredBins } from './spatialBins';
import type { Xz } from './village/contract';
import { fixtureSpecOf, type FixtureCatalog } from './village/propCatalog';

export type PoleClass = NonNullable<FixtureCatalog[string]['pole']>;
export type PoleOrigin = 'explicit' | 'generated';
export type PoleZoneKind = 'explicit' | 'junction' | 'landing' | 'route';
type PoleRejectionReason = 'spacing' | 'zone_occupied' | 'slot_taken' | 'blocked';

export interface PoleSourceLocation {
  readonly file: string;
  readonly label: string;
  readonly span?: SourceSpan;
}

/** Named metric policy for street-pole spacing, zone arbitration, and nominal cadence. */
const STREET_POLE_POLICY = {
  minAuthoredSeparationM: 7,
  minGeneratedSeparationM: 10,
  minSignalEmitterSeparationM: 3,
  minSignalSignalSeparationM: 2,
  routePitchM: {
    boulevard: 18,
    arterial: 16,
    ring: 16,
    avenue: 16,
    lane: 14,
    alley: 18,
    path: 18,
  },
} as const;

const BASE_BIN_SPAN_M = 16;

const ZONE_RANK: Readonly<Record<PoleZoneKind, number>> = {
  explicit: 0,
  junction: 1,
  landing: 1,
  route: 2,
};

export interface PoleOccupant {
  readonly id: string;
  readonly asset: string;
  readonly poleClass: PoleClass;
  readonly origin: PoleOrigin;
  readonly zoneKind: PoleZoneKind;
  readonly x: number;
  readonly z: number;
  readonly routeDistanceM: number;
  readonly minSpacingM?: number;
  readonly zoneId?: string;
  readonly zoneCenter?: Xz;
  readonly zoneRadiusM?: number;
  readonly source?: PoleSourceLocation;
}

export interface PoleCandidate extends PoleOccupant {
  /** Shared key for fallback poses of one logical placement slot; at most one wins. */
  readonly slotId?: string;
}

interface PoleRejection {
  readonly id: string;
  readonly reason: PoleRejectionReason;
  readonly conflictWith?: string;
  readonly distanceM?: number;
  readonly requiredM?: number;
  readonly sourceA?: PoleSourceLocation;
  readonly sourceB?: PoleSourceLocation;
}

interface StreetOccupancyStats {
  readonly count: number;
  readonly comparisons: number;
  readonly rejections: Readonly<Record<PoleRejectionReason, number>>;
}

interface PoleArbitrationResult<T extends PoleCandidate> {
  readonly accepted: readonly T[];
  readonly rejected: readonly PoleRejection[];
  readonly stats: StreetOccupancyStats;
}

const validatePolicy = (): void => {
  const { minAuthoredSeparationM, minGeneratedSeparationM, routePitchM } = STREET_POLE_POLICY;
  if (minAuthoredSeparationM <= 0 || minGeneratedSeparationM < minAuthoredSeparationM) {
    throw new Error('Invalid STREET_POLE_POLICY separation thresholds');
  }
  for (const [rank, pitch] of Object.entries(routePitchM)) {
    if (!(pitch >= 14 && pitch <= 18)) {
      throw new Error(`Invalid STREET_POLE_POLICY routePitchM.${rank}=${pitch}`);
    }
  }
};
validatePolicy();

/** Nominal route-class lamp pitch (m) in [14, 18]. */
export const nominalRoutePitchM = (rank: string): number => {
  const pitches: Readonly<Record<string, number>> = STREET_POLE_POLICY.routePitchM;
  return Object.hasOwn(pitches, rank) ? pitches[rank]! : STREET_POLE_POLICY.routePitchM.avenue;
};

/** Resolves a fixture's pole role; multi-lens fixtures count once per placement. */
export const poleClassOf = (fixtures: FixtureCatalog, asset: string): PoleClass | undefined => {
  const spec = fixtureSpecOf(fixtures, asset);
  if (!spec || spec.hangs) return undefined;
  if (spec.pole) return spec.pole;
  return spec.light?.fixture === 'street_lamp' ? 'emitter' : undefined;
};

export const isEmitterPole = (fixtures: FixtureCatalog, asset: string): boolean =>
  poleClassOf(fixtures, asset) === 'emitter';

/** Symmetric minimum XZ centre-to-centre separation (m) for two pole occupants. */
const requiredPoleSeparationM = (
  a: Pick<PoleOccupant, 'poleClass' | 'origin' | 'minSpacingM'>,
  b: Pick<PoleOccupant, 'poleClass' | 'origin' | 'minSpacingM'>,
): number => {
  let base: number;
  if (a.poleClass === 'signal' && b.poleClass === 'signal') {
    base = STREET_POLE_POLICY.minSignalSignalSeparationM;
  } else if (a.poleClass === 'signal' || b.poleClass === 'signal') {
    base = STREET_POLE_POLICY.minSignalEmitterSeparationM;
  } else if (a.origin === 'explicit' && b.origin === 'explicit') {
    base = STREET_POLE_POLICY.minAuthoredSeparationM;
  } else {
    base = STREET_POLE_POLICY.minGeneratedSeparationM;
  }
  return Math.max(base, a.minSpacingM ?? 0, b.minSpacingM ?? 0);
};

/** Deterministic arbitration order independent of producer or worker ordering. */
const comparePoleCandidates = (a: PoleOccupant, b: PoleOccupant): number =>
  ZONE_RANK[a.zoneKind] - ZONE_RANK[b.zoneKind] ||
  a.routeDistanceM - b.routeDistanceM ||
  compareText(a.id, b.id) ||
  a.x - b.x ||
  a.z - b.z ||
  compareText(a.asset, b.asset);

const formatPoleSource = (loc?: PoleSourceLocation): string => {
  if (!loc) return 'generated';
  const pos = loc.span ? `:${loc.span.start.line}:${loc.span.start.column}` : '';
  return `${loc.label} (${loc.file}${pos})`;
};

export const formatPoleConflict = (rej: PoleRejection): string => {
  const a = formatPoleSource(rej.sourceA);
  const b = formatPoleSource(rej.sourceB);
  const dist =
    rej.distanceM !== undefined && rej.requiredM !== undefined
      ? ` ${rej.distanceM.toFixed(3)}m < ${rej.requiredM.toFixed(3)}m`
      : '';
  return `${rej.reason}:${dist} ${a} vs ${b}`;
};

const emptyRejections = (): Record<PoleRejectionReason, number> => ({
  spacing: 0,
  zone_occupied: 0,
  slot_taken: 0,
  blocked: 0,
});

const distSq = (ax: number, az: number, bx: number, bz: number): number => {
  const dx = ax - bx;
  const dz = az - bz;
  return dx * dx + dz * dz;
};

interface OccupiedZone {
  readonly center: Xz;
  readonly radiusM: number;
  readonly radiusSq: number;
  readonly owner: PoleOccupant;
}

/**
 * World-owned spatial index and deterministic arbitrator for street-pole occupancy.
 * Never holds global mutable state: create one instance per compile or validation pass.
 */
export class StreetOccupancy {
  private readonly bins = new WorldReachTieredBins<PoleOccupant>(BASE_BIN_SPAN_M);
  private readonly zones = new WorldReachTieredBins<OccupiedZone>(BASE_BIN_SPAN_M);
  private readonly items: PoleOccupant[] = [];
  private readonly occupiedZones = new Set<string>();
  private readonly rejectionCounts = emptyRejections();
  private maxSpacingM: number = STREET_POLE_POLICY.minGeneratedSeparationM;
  private comparisonCount = 0;

  private recordRejection(reason: PoleRejectionReason): void {
    this.rejectionCounts[reason] += 1;
  }

  private queryReach(occ: Pick<PoleOccupant, 'minSpacingM'>): number {
    return Math.max(this.maxSpacingM, occ.minSpacingM ?? 0);
  }

  private insert(occ: PoleOccupant): void {
    const reach = Math.max(STREET_POLE_POLICY.minGeneratedSeparationM, occ.minSpacingM ?? 0);
    if (reach > this.maxSpacingM) this.maxSpacingM = reach;
    this.bins.add(occ.x, occ.z, reach, occ);
    this.items.push(occ);
    if (occ.poleClass !== 'emitter') return;
    if (occ.zoneId) this.occupiedZones.add(occ.zoneId);
    if (occ.zoneCenter && occ.zoneRadiusM && occ.zoneRadiusM > 0) {
      const radiusM = occ.zoneRadiusM;
      this.zones.add(occ.zoneCenter[0], occ.zoneCenter[1], radiusM, {
        center: occ.zoneCenter,
        radiusM,
        radiusSq: radiusM * radiusM,
        owner: occ,
      });
    }
  }

  private zoneRejection(
    cand: PoleOccupant,
    blocker: PoleOccupant,
    center: Xz,
    point: Xz,
    radiusM: number,
  ): PoleRejection {
    return {
      id: cand.id,
      reason: 'zone_occupied',
      conflictWith: blocker.id,
      distanceM: Math.hypot(center[0] - point[0], center[1] - point[1]),
      requiredM: radiusM,
      sourceA: cand.source,
      sourceB: blocker.source,
    };
  }

  private zoneConflict(cand: PoleOccupant): PoleRejection | null {
    if (cand.poleClass !== 'emitter') return null;
    if (cand.zoneId && this.occupiedZones.has(cand.zoneId)) {
      return {
        id: cand.id,
        reason: 'zone_occupied',
        conflictWith: cand.zoneId,
        sourceA: cand.source,
      };
    }
    let hit: PoleRejection | null = null;
    this.zones.someNear(cand.x, cand.z, 0, (zone) => {
      this.comparisonCount += 1;
      if (distSq(zone.center[0], zone.center[1], cand.x, cand.z) <= zone.radiusSq) {
        hit = this.zoneRejection(cand, zone.owner, zone.center, [cand.x, cand.z], zone.radiusM);
        return true;
      }
      return false;
    });
    if (hit || !cand.zoneCenter || !(cand.zoneRadiusM && cand.zoneRadiusM > 0)) return hit;
    const center = cand.zoneCenter;
    const radiusM = cand.zoneRadiusM;
    const radiusSq = radiusM * radiusM;
    this.bins.someNear(center[0], center[1], radiusM, (other) => {
      if (other.poleClass !== 'emitter') return false;
      this.comparisonCount += 1;
      if (distSq(center[0], center[1], other.x, other.z) <= radiusSq) {
        hit = this.zoneRejection(cand, other, center, [other.x, other.z], radiusM);
        return true;
      }
      return false;
    });
    return hit;
  }

  private spacingConflict(cand: PoleOccupant): PoleRejection | null {
    let hit: PoleRejection | null = null;
    const pad = this.queryReach(cand);
    this.bins.someNear(cand.x, cand.z, pad, (other) => {
      this.comparisonCount += 1;
      const req = requiredPoleSeparationM(cand, other);
      const d2 = distSq(cand.x, cand.z, other.x, other.z);
      if (d2 < req * req) {
        hit = {
          id: cand.id,
          reason: 'spacing',
          conflictWith: other.id,
          distanceM: Math.sqrt(d2),
          requiredM: req,
          sourceA: cand.source,
          sourceB: other.source,
        };
        return true;
      }
      return false;
    });
    return hit;
  }

  /** Read-only check of zone and spacing rules against already-committed occupants. */
  check(cand: PoleOccupant): PoleRejection | null {
    return this.zoneConflict(cand) ?? this.spacingConflict(cand);
  }

  /** Reserves a single occupant immediately; returns a rejection without mutating on conflict. */
  reserve(occ: PoleOccupant): PoleRejection | null {
    const conflict = this.check(occ);
    if (conflict) {
      this.recordRejection(conflict.reason);
      return conflict;
    }
    this.insert(occ);
    return null;
  }

  /**
   * Reserves all authored explicit poles in deterministic order and collects every conflict with
   * both source locations. Valid poles are committed before generated passes begin.
   */
  reserveExplicitBatch(poles: readonly PoleOccupant[]): readonly PoleRejection[] {
    const ordered = [...poles].sort(comparePoleCandidates);
    const rejections: PoleRejection[] = [];
    for (const pole of ordered) {
      const conflict = this.reserve(pole);
      if (conflict) rejections.push(conflict);
    }
    return rejections;
  }

  /**
   * Arbitrates submitted candidates in canonical priority order. Losing candidates never invoke
   * `commit` and never enter the spatial index or occupied zones.
   */
  arbitrate<T extends PoleCandidate>(
    candidates: readonly T[],
    commit?: (cand: T) => boolean,
  ): PoleArbitrationResult<T> {
    const ordered = [...candidates].sort(comparePoleCandidates);
    const takenSlots = new Set<string>();
    const accepted: T[] = [];
    const rejected: PoleRejection[] = [];
    for (const cand of ordered) {
      if (cand.slotId && takenSlots.has(cand.slotId)) {
        this.recordRejection('slot_taken');
        rejected.push({
          id: cand.id,
          reason: 'slot_taken',
          conflictWith: cand.slotId,
          sourceA: cand.source,
        });
        continue;
      }
      const conflict = this.check(cand);
      if (conflict) {
        this.recordRejection(conflict.reason);
        rejected.push(conflict);
        continue;
      }
      if (commit && !commit(cand)) {
        this.recordRejection('blocked');
        rejected.push({ id: cand.id, reason: 'blocked', sourceA: cand.source });
        continue;
      }
      if (cand.slotId) takenSlots.add(cand.slotId);
      this.insert(cand);
      accepted.push(cand);
    }
    return { accepted, rejected, stats: this.stats() };
  }

  occupants(): readonly PoleOccupant[] {
    return this.items;
  }

  stats(): StreetOccupancyStats {
    return {
      count: this.items.length,
      comparisons: this.comparisonCount,
      rejections: { ...this.rejectionCounts },
    };
  }
}
