/**
 * Portable executable PCG coverage/residency trajectories and deterministic
 * trace encoder shared by Three.js and native Bevy conformance tests.
 */

import {
  buildPcgPerspectiveFrustum,
  parsePcgTileKey,
  pcgWorldToCellLocal,
  shiftPcgAnchorOrigin,
  type PcgAnchor,
  type PcgCoveragePolicy,
} from './pcgCoverage.ts';
import type { PcgPlacement } from './pcgPlacement.ts';
import {
  PCG_SCHEMA_VERSION,
  encodePcgCanonicalJson,
  pcgCellBounds,
  pcgCellKey,
  pcgSha256Hex,
  type PcgCoord2,
  type PcgTileAddress,
} from './pcgTile.ts';
import {
  auditPcgResidency,
  createPcgResidencyState,
  stepPcgResidency,
  type PcgArrivalOutcome,
  type PcgCellPlacementData,
  type PcgRequestCommand,
  type PcgResidencyArrival,
  type PcgResidencyBudgets,
  type PcgResidencyPeaks,
  type PcgResidencySource,
  type PcgTransitionEvent,
} from './pcgResidency.ts';

export type PcgDeliveryMode = 'normal' | 'delayed_shuffled' | 'fail_once' | 'cancel_stale';

export interface PcgTrajectoryStep {
  readonly anchors: readonly PcgAnchor[];
  readonly delivery?: PcgDeliveryMode;
}

export interface PcgTrajectoryScenario {
  readonly id: string;
  readonly budgets: PcgResidencyBudgets;
  readonly policy: PcgCoveragePolicy;
  readonly source: PcgResidencySource;
  readonly steps: readonly PcgTrajectoryStep[];
}

export interface PcgTraceTick {
  readonly tick: number;
  readonly coverVersion: number;
  readonly activeTileIds: readonly string[];
  readonly tierByTile: Readonly<Record<string, number>>;
  readonly stitchDigest: string;
  readonly transitions: readonly PcgTransitionEvent[];
  readonly residentBytes: number;
  readonly retainedHandles: number;
  readonly activeCollisionIds: readonly string[];
  readonly activeInteriorKeys: readonly string[];
  readonly nodesVisited: number;
  readonly auditOk: boolean;
}

export interface PcgTrajectoryTrace {
  readonly schemaVersion: typeof PCG_SCHEMA_VERSION;
  readonly scenarioId: string;
  readonly ticks: readonly PcgTraceTick[];
  readonly peaks: PcgResidencyPeaks;
  readonly finalRetainedHandles: number;
  readonly staleIgnored: number;
  readonly totalCancelled: number;
  readonly totalEvicted: number;
  readonly traceDigest: string;
}

const ARCH_HASH = 'a'.repeat(64);
const PROP_HASH = 'b'.repeat(64);

const makeAnchor = (
  id: string,
  x: number,
  z: number,
  originCell: PcgCoord2 = [0, 0],
  withFrustum = false,
): PcgAnchor => {
  const base: PcgAnchor = {
    id,
    position: pcgWorldToCellLocal([x, 12, z]),
    originCell,
    forward: [0, 0, 1],
    ...(withFrustum
      ? { frustum: buildPcgPerspectiveFrustum([0, 0, 1], 60, 16 / 9, 0.5, 9000) }
      : {}),
  };
  return shiftPcgAnchorOrigin(base, originCell);
};

const makeSharedPlacement = (
  id: string,
  cx: number,
  cz: number,
  localX: number,
  localZ: number,
  interiorMaxDistM = 96,
): PcgPlacement => {
  const b = pcgCellBounds(cx, cz, 64);
  return {
    id,
    ownerCell: [cx, cz],
    archetypeHash: ARCH_HASH,
    localTransform: { position: [localX, 8, localZ], scale: [1, 1, 1] },
    rotation: [0, 0, 0, 1],
    seed: 11,
    variantId: 1,
    footprint: {
      minX: b.minX + localX - 4,
      minZ: b.minZ + localZ - 4,
      maxX: b.minX + localX + 8,
      maxZ: b.minZ + localZ + 8,
    },
    skirt: 0.5,
    collision: { mode: 'aabb', boundsMin: [-4, 0, -4], boundsMax: [4, 8, 4] },
    interiorPropsRefs: [
      {
        id: 'hearth',
        archetypeHash: PROP_HASH,
        path: 'archetypes/hearth.glb',
        maxDistanceM: interiorMaxDistM,
      },
    ],
  };
};

const TILE_BYTES_BY_LEVEL: readonly number[] = [16_384, 12_288, 8_192, 24_576, 32_768, 49_152];
const EMPTY_CELL: PcgCellPlacementData = { placements: [], placementRefs: [] };

const createSharedSource = (): PcgResidencySource => {
  const seamHall = makeSharedPlacement('seam_hall', -1, 0, 62, 10, 96);
  const cells = new Map<string, PcgCellPlacementData>([
    [
      pcgCellKey(-1, 0),
      {
        placements: [
          { placement: seamHall, byteLength: 4_096, interiorByteLengths: { hearth: 2_048 } },
        ],
        placementRefs: [],
      },
    ],
    [
      pcgCellKey(0, 0),
      {
        placements: [],
        placementRefs: [{ id: 'seam_hall', ownerCell: [-1, 0] }],
      },
    ],
  ]);
  return {
    tileByteLength: (addr: PcgTileAddress) => TILE_BYTES_BY_LEVEL[addr.level] ?? 8_192,
    placementsForCell: (cell: PcgCoord2) => cells.get(pcgCellKey(cell[0], cell[1])) ?? EMPTY_CELL,
    placementMaxDistanceM: 320,
  };
};

const BASE_BUDGETS: PcgResidencyBudgets = {
  maxRequestsPerTick: 24,
  maxUploadsPerTick: 24,
  maxSpawnsPerTick: 12,
  maxEvictionsPerTick: 24,
  maxResidentBytes: 8_388_608,
  baseRetryBackoffTicks: 1,
  maxRetryBackoffTicks: 4,
  evictAfterIdleTicks: 1,
  interiorUnloadScale: 1.25,
};

const COMPACT_RINGS = [
  { level: 0, loadRadiusM: 48, unloadRadiusM: 80 },
  { level: 1, loadRadiusM: 96, unloadRadiusM: 144 },
  { level: 2, loadRadiusM: 160, unloadRadiusM: 224 },
  { level: 3, loadRadiusM: 384, unloadRadiusM: 512 },
  { level: 4, loadRadiusM: 1024, unloadRadiusM: 1280 },
  { level: 5, loadRadiusM: 2048, unloadRadiusM: 2560 },
] as const;

const repeatSteps = (count: number, step: PcgTrajectoryStep): PcgTrajectoryStep[] =>
  Array.from({ length: count }, () => step);

/** Canonical cross-engine trajectory vectors covering all PCG G streaming invariants. */
export const createPcgTrajectoryScenarios = (): readonly PcgTrajectoryScenario[] => {
  const source = createSharedSource();
  const basePolicy: PcgCoveragePolicy = {
    quality: 'balanced',
    hysteresis: 0.15,
    rings: COMPACT_RINGS,
    worldBounds: { min: [-131_072, -64, -131_072], max: [131_072, 256, 131_072] },
  };
  return [
    {
      id: 'delayed_shuffled',
      budgets: BASE_BUDGETS,
      policy: basePolicy,
      source,
      steps: repeatSteps(14, {
        anchors: [makeAnchor('cam', -4, 12)],
        delivery: 'delayed_shuffled',
      }),
    },
    {
      id: 'failed_cancelled',
      budgets: BASE_BUDGETS,
      policy: basePolicy,
      source,
      steps: [
        ...repeatSteps(4, { anchors: [makeAnchor('cam', -4, 12)], delivery: 'fail_once' }),
        ...repeatSteps(4, { anchors: [makeAnchor('cam', 8192, 8192)], delivery: 'cancel_stale' }),
        ...repeatSteps(8, { anchors: [makeAnchor('cam', 8192, 8192)], delivery: 'normal' }),
      ],
    },
    {
      id: 'teleport_100km',
      budgets: BASE_BUDGETS,
      policy: basePolicy,
      source,
      steps: [
        ...repeatSteps(8, { anchors: [makeAnchor('cam', 16, 16, [0, 0])] }),
        ...repeatSteps(10, { anchors: [makeAnchor('cam', 100_000, -100_000, [1562, -1563])] }),
        ...repeatSteps(10, { anchors: [makeAnchor('cam', 100_000, -100_000, [0, 0])] }),
      ],
    },
    {
      id: 'reverse_crossings',
      budgets: BASE_BUDGETS,
      policy: basePolicy,
      source,
      steps: [
        ...repeatSteps(4, { anchors: [makeAnchor('cam', -68, 12)] }),
        ...repeatSteps(4, { anchors: [makeAnchor('cam', 68, 12)] }),
        ...repeatSteps(4, { anchors: [makeAnchor('cam', -68, 12)] }),
        ...repeatSteps(4, { anchors: [makeAnchor('cam', 68, 12)] }),
        ...repeatSteps(6, { anchors: [makeAnchor('cam', 4096, 4096)] }),
      ],
    },
    {
      id: 'multi_anchor',
      budgets: BASE_BUDGETS,
      policy: basePolicy,
      source,
      steps: [
        ...repeatSteps(14, {
          anchors: [makeAnchor('a', -4, 12, [0, 0]), makeAnchor('b', 16, 12, [0, 0])],
        }),
        ...repeatSteps(6, {
          anchors: [makeAnchor('a', -4, 12, [0, 0]), makeAnchor('b', 2048, -2048, [32, -32])],
        }),
        ...repeatSteps(8, {
          anchors: [makeAnchor('a', -240, 12, [-4, 0]), makeAnchor('b', 2048, -2048, [32, -32])],
        }),
      ],
    },
    {
      id: 'steady_rest',
      budgets: BASE_BUDGETS,
      policy: basePolicy,
      source,
      steps: repeatSteps(18, { anchors: [makeAnchor('cam', -4, 12, [0, 0], true)] }),
    },
  ];
};

const sizeForRequest = (source: PcgResidencySource, req: PcgRequestCommand): number => {
  if (req.kind === 'tile') return source.tileByteLength(parsePcgTileKey(req.key));
  return req.kind === 'interior' ? 2_048 : 4_096;
};

interface QueuedArrival {
  deliverTick: number;
  arrival: PcgResidencyArrival;
}

const enqueueArrivals = (
  issued: readonly PcgRequestCommand[],
  delivery: PcgDeliveryMode,
  tick: number,
  source: PcgResidencySource,
  failedOnce: Set<string>,
  queue: QueuedArrival[],
  lateStale: QueuedArrival[],
): void => {
  for (let i = 0; i < issued.length; i += 1) {
    const req = issued[i]!;
    const bytes = sizeForRequest(source, req);
    const fkey = `${req.kind}:${req.key}`;
    let outcome: PcgArrivalOutcome = { status: 'ok', byteLength: bytes };
    let delay = 1;
    if (delivery === 'delayed_shuffled') {
      delay = 1 + ((i * 7 + tick) % 3);
    } else if (delivery === 'fail_once' && !failedOnce.has(fkey)) {
      failedOnce.add(fkey);
      outcome = { status: 'error', reason: 'transient_io' };
    } else if (delivery === 'cancel_stale') {
      outcome = { status: 'cancelled' };
      lateStale.push({
        deliverTick: tick + 2,
        arrival: {
          kind: req.kind,
          key: req.key,
          generation: req.generation,
          outcome: { status: 'ok', byteLength: bytes },
        },
      });
    }
    queue.push({
      deliverTick: tick + delay,
      arrival: { kind: req.kind, key: req.key, generation: req.generation, outcome },
    });
  }
};

const sortTransitions = (items: readonly PcgTransitionEvent[]): PcgTransitionEvent[] =>
  [...items].sort(
    (a, b) =>
      (a.event < b.event ? -1 : a.event > b.event ? 1 : 0) ||
      (a.kind < b.kind ? -1 : a.kind > b.kind ? 1 : 0) ||
      (a.key < b.key ? -1 : a.key > b.key ? 1 : 0) ||
      a.generation - b.generation,
  );

/** Replays a trajectory deterministically and returns a canonical SHA-256-sealed trace. */
export function runPcgTrajectory(
  scenario: PcgTrajectoryScenario,
  shuffleSeed = 0,
): PcgTrajectoryTrace {
  const state = createPcgResidencyState(scenario.budgets, scenario.policy, scenario.source);
  const queue: QueuedArrival[] = [];
  const lateStale: QueuedArrival[] = [];
  const failedOnce = new Set<string>();
  const ticks: PcgTraceTick[] = [];

  for (let s = 0; s < scenario.steps.length; s += 1) {
    const step = scenario.steps[s]!;
    const curTick = s + 1;
    const due: PcgResidencyArrival[] = [];
    for (let i = queue.length - 1; i >= 0; i -= 1) {
      if (queue[i]!.deliverTick <= curTick) {
        due.push(queue.splice(i, 1)[0]!.arrival);
      }
    }
    for (let i = lateStale.length - 1; i >= 0; i -= 1) {
      if (lateStale[i]!.deliverTick <= curTick) {
        due.push(lateStale.splice(i, 1)[0]!.arrival);
      }
    }
    if (shuffleSeed !== 0 && due.length > 1) {
      due.reverse();
    }
    const res = stepPcgResidency(state, step.anchors, due);
    const audit = auditPcgResidency(state);
    enqueueArrivals(
      res.issuedRequests,
      step.delivery ?? 'normal',
      curTick,
      scenario.source,
      failedOnce,
      queue,
      lateStale,
    );
    const tierByTile: Record<string, number> = {};
    const stitches: Record<string, unknown> = {};
    for (const t of res.commit.tiles) {
      tierByTile[t.key] = t.addr.level;
      stitches[t.key] = t.stitch;
    }
    ticks.push({
      tick: res.tick,
      coverVersion: res.commit.version,
      activeTileIds: res.commit.tiles.map((t) => t.key),
      tierByTile,
      stitchDigest: pcgSha256Hex(encodePcgCanonicalJson(stitches)),
      transitions: sortTransitions(res.transitions),
      residentBytes: res.residentBytes,
      retainedHandles: res.retainedHandles,
      activeCollisionIds: res.activeCollisionIds,
      activeInteriorKeys: res.activeInteriorKeys,
      nodesVisited: res.commit.nodesVisited,
      auditOk: audit.ok,
    });
  }

  const body: Omit<PcgTrajectoryTrace, 'traceDigest'> = {
    schemaVersion: PCG_SCHEMA_VERSION,
    scenarioId: scenario.id,
    ticks,
    peaks: { ...state.peaks },
    finalRetainedHandles: ticks[ticks.length - 1]?.retainedHandles ?? 0,
    staleIgnored: state.staleIgnored,
    totalCancelled: state.totalCancelled,
    totalEvicted: state.totalEvicted,
  };
  return { ...body, traceDigest: pcgSha256Hex(encodePcgCanonicalJson(body)) };
}
