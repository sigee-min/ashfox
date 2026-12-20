import { classifyGradeSupport } from './civilGrade';
import { isPointInPlacement, placementWorldPoint, type PlacementBox } from './footprint';
import type { WorldFoundationRule } from '../../project/world/contract';

type EntryLinkKind = 'level' | 'ramp' | 'stair';

interface EntryAnchorInput {
  readonly box: PlacementBox;
  readonly entryAnchor?: readonly [number, number, number];
  readonly foundationRule?: WorldFoundationRule;
  readonly clearance?: number;
}

interface CorridorStation {
  readonly x: number;
  readonly y: number;
  readonly z: number;
}

interface EntrySnapResult {
  readonly connected: boolean;
  readonly reason?: 'disconnected' | 'blocked' | 'steep' | 'headroom' | 'unsupported';
  readonly entryWorld: readonly [number, number, number];
  readonly station?: CorridorStation;
  readonly kind?: EntryLinkKind;
  readonly horizontalDist?: number;
  readonly verticalDelta?: number;
  readonly stepCount?: number;
  readonly headroomClear: boolean;
  readonly retainingRequired: boolean;
}

interface EntrySnapOptions {
  readonly maxReachM?: number;
  readonly maxSlope?: number;
  readonly minHeadroomM?: number;
  readonly retainingThreshold?: number;
  readonly isBlocked?: (x: number, z: number) => boolean;
  readonly headroomAt?: (x: number, y: number, z: number) => number;
  readonly supportAt?: (x: number, z: number) => number;
}

const DEFAULT_MAX_REACH_M = 16;
const DEFAULT_MAX_SLOPE = 1.0;
const DEFAULT_MIN_HEADROOM_M = 2.0;
const DEFAULT_RETAINING_THRESHOLD_M = 2.0;

const findNearestStation = (
  box: PlacementBox,
  entryWorld: readonly [number, number, number],
  stations: readonly CorridorStation[],
  maxReach: number,
  isBlocked?: (x: number, z: number) => boolean,
): { readonly best?: CorridorStation; readonly bestDist: number; readonly sawBlocked: boolean } => {
  const [ex, , ez] = entryWorld;
  let best: CorridorStation | undefined;
  let bestDist = Infinity;
  let sawBlocked = false;
  for (const st of stations) {
    const d = Math.hypot(st.x - ex, st.z - ez);
    if (d > maxReach || d >= bestDist) continue;
    if (isPointInPlacement(box, st.x, st.z, -1e-4) || isBlocked?.(st.x, st.z)) {
      sawBlocked = true;
      continue;
    }
    best = st;
    bestDist = d;
  }
  return { ...(best ? { best } : {}), bestDist, sawBlocked };
};

const classifyEntryLink = (
  entryWorld: readonly [number, number, number],
  station: CorridorStation,
  bestDist: number,
  maxSlope: number,
  minHeadroom: number,
  threshold: number,
  headroomAt?: (x: number, y: number, z: number) => number,
): EntrySnapResult => {
  const dy = entryWorld[1] - station.y;
  const absDy = Math.abs(dy);
  const retainingRequired = classifyGradeSupport(absDy, threshold) === 'retaining';
  const headroom = headroomAt ? headroomAt(station.x, station.y, station.z) : Infinity;
  if (headroom < minHeadroom) {
    return {
      connected: false,
      reason: 'headroom',
      entryWorld,
      station,
      horizontalDist: bestDist,
      verticalDelta: dy,
      headroomClear: false,
      retainingRequired,
    };
  }
  const slope = bestDist > 1e-4 ? absDy / bestDist : absDy > 0 ? Infinity : 0;
  if (absDy > 0 && slope > maxSlope && !retainingRequired) {
    return {
      connected: false,
      reason: 'steep',
      entryWorld,
      station,
      horizontalDist: bestDist,
      verticalDelta: dy,
      headroomClear: true,
      retainingRequired,
    };
  }
  const kind: EntryLinkKind =
    absDy < 1e-4 ? 'level' : absDy >= 1 && slope > 0.35 ? 'stair' : 'ramp';
  const stepCount = kind === 'stair' ? Math.max(1, Math.ceil(absDy * 2)) : 0;
  return {
    connected: true,
    entryWorld,
    station,
    kind,
    horizontalDist: bestDist,
    verticalDelta: dy,
    stepCount,
    headroomClear: true,
    retainingRequired,
  };
};

/**
 * Resolves a placement's rotated world-space entry anchor (defaulting to its local front edge),
 * snaps it to the nearest reachable corridor station after grade quantization, and classifies
 * the walkable link (level, ramp, or stair) with headroom, support, and retaining checks.
 */
export const snapEntryAnchor = (
  input: EntryAnchorInput,
  stations: readonly CorridorStation[],
  options: EntrySnapOptions = {},
): EntrySnapResult => {
  const localAnchor: readonly [number, number, number] = input.entryAnchor ?? [
    0,
    0,
    input.box.footprint[1] * 0.5,
  ];
  const entryWorld = placementWorldPoint(input.box, localAnchor);
  if (options.supportAt && !Number.isFinite(options.supportAt(entryWorld[0], entryWorld[2]))) {
    return {
      connected: false,
      reason: 'unsupported',
      entryWorld,
      headroomClear: false,
      retainingRequired: false,
    };
  }
  const { best, bestDist, sawBlocked } = findNearestStation(
    input.box,
    entryWorld,
    stations,
    options.maxReachM ?? DEFAULT_MAX_REACH_M,
    options.isBlocked,
  );
  if (!best) {
    return {
      connected: false,
      reason: sawBlocked ? 'blocked' : 'disconnected',
      entryWorld,
      headroomClear: false,
      retainingRequired: false,
    };
  }
  return classifyEntryLink(
    entryWorld,
    best,
    bestDist,
    options.maxSlope ?? DEFAULT_MAX_SLOPE,
    options.minHeadroomM ?? DEFAULT_MIN_HEADROOM_M,
    options.retainingThreshold ?? DEFAULT_RETAINING_THRESHOLD_M,
    options.headroomAt,
  );
};

interface FoundationContactIssue {
  readonly id: string;
  readonly kind: 'unsupported' | 'buried';
  readonly delta: number;
}

/**
 * Verifies required placements against terrain columns using each placement's `foundation_rule`:
 * `slope` probes ground without requiring a flat pad; `plinth`/`terrace` reject buried or floating bases.
 */
export const verifyFoundationContacts = (
  items: readonly {
    readonly id: string;
    readonly box: PlacementBox;
    readonly foundationRule?: WorldFoundationRule;
    readonly maxEmbedM?: number;
  }[],
  levelAt: (x: number, z: number) => number,
): readonly FoundationContactIssue[] => {
  const issues: FoundationContactIssue[] = [];
  for (const item of items) {
    const rule = item.foundationRule ?? 'plinth';
    const [x, y, z] = item.box.position;
    const groundY = levelAt(x, z);
    if (!Number.isFinite(groundY)) {
      issues.push({ id: item.id, kind: 'unsupported', delta: Infinity });
      continue;
    }
    const delta = y - groundY;
    if (rule === 'slope') continue;
    const maxEmbed = item.maxEmbedM ?? 0.5;
    if (delta < -maxEmbed) {
      issues.push({ id: item.id, kind: 'buried', delta });
    }
  }
  return issues;
};
