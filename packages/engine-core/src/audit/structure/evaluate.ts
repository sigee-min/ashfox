import { brickField, cellIndices, readCell } from '../../compiler/structure/bricks';

import {
  DEFAULT_AUDIT_THRESHOLD,
  gradeForAudit,
  rankTopAuditDeductions,
  round2,
  type AuditSuggestedFix,
} from '@ashfox/internal-contracts';
import { deepFreeze } from '../../immutable';

import type {
  StructureAuditEvaluator,
  StructureAuditPillar,
  StructureBakedMesh,
} from '../../compiler/structure/contract';
import { failedGateDeductions, scoreStructureSpecs } from '../contract';
import type {
  StructureAuditGate,
  StructureAuditMetrics,
  StructureGrid,
} from '../../compiler/structure/contract';
import { isEnclosedRoom } from '../../compiler/structure/spatial';
import { analyzeCirculation, type CirculationResult } from './circulation';
import { computeMeshAndSemanticRatios, evaluateCraftPillar } from './craftScore';
import {
  analyzeConnectivity,
  analyzeEnclosure,
  type ConnectivityResult,
  type EnclosureResult,
} from './enclosure';
import { analyzeFacade, evaluateArchitecture, evaluateFacade } from './facadeScore';
import { buildInteriorSemanticGates, evaluateInteriorPillar } from './interiorScore';
import { buildPaletteMeta, type PaletteStateMeta } from './paletteMeta';
import { evaluateTreeStructureQuality } from './tree';
import { analyzeRoofWatertightness, type WatertightResult } from './watertight';

interface MaterialCounts {
  readonly furnitureCount: number;
  readonly distinctMaterials: number;
  readonly shapeKinds: number;
  readonly customAssetCount: number;
}

const countInteriorFurniture = (grid: StructureGrid): number =>
  (grid.interiors ?? []).reduce((sum, i) => sum + (i.input.props?.length ?? 0), 0);

const collectMaterialCounts = (
  grid: StructureGrid,
  paletteMeta: readonly PaletteStateMeta[],
): MaterialCounts => {
  let furnitureCount = 0;
  const materials = new Set<string>();
  const shapes = new Set<string>();
  const customAliases = new Set<string>();

  for (const i of cellIndices(grid.voxels, 1)) {
    const v = readCell(grid.voxels, i);
    if (v <= 0) continue;
    const meta = paletteMeta[v]!;
    materials.add(meta.baseId);
    shapes.add(meta.descriptor.shape);
    if (meta.descriptor.furniture) furnitureCount += 1;
    const tag = grid.customTags.get(i) ?? null;
    if (tag) {
      customAliases.add(tag);
      furnitureCount += 1;
    }
  }
  return {
    furnitureCount: furnitureCount + countInteriorFurniture(grid),
    distinctMaterials: materials.size,
    shapeKinds: shapes.size,
    customAssetCount: customAliases.size,
  };
};

const circulationMessage = (circ: CirculationResult, open: boolean): string => {
  if (circ.walkableCells < 6)
    return `Only ${circ.walkableCells} walkable ${open ? '' : 'interior '}cells (min 6).`;
  if (circ.unreachableRooms.length > 0)
    return `Unreachable rooms: ${circ.unreachableRooms.join(', ')}.`;
  if (circ.unreachableFloors.length > 0)
    return `Unreachable floors: ${circ.unreachableFloors.join(', ')}.`;
  return `Capsule reach: ${Math.round(circ.walkableReachRatio * 100)}% (${circ.reachableCells}/${circ.walkableCells}).`;
};

const makeGate = (
  id: string,
  passed: boolean,
  message: string,
  targets: readonly string[],
  fix: string,
  suggestedFix?: AuditSuggestedFix,
): StructureAuditGate => ({
  id,
  passed,
  message,
  targets,
  fix,
  ...(suggestedFix ? { suggestedFix } : {}),
});

const enclosureGateMessage = (enc: EnclosureResult): string => {
  if (enc.roofedInteriorChecked && enc.skyLeakCells === 0) {
    return 'Enclosed rooms are weatherproof with 0 vertical sky leaks.';
  }
  return enc.roofedInteriorChecked
    ? `Detected ${enc.skyLeakCells} sky-exposed interior column(s).`
    : 'No enclosed weatherproof interior room detected.';
};

const watertightGate = (water: WatertightResult): StructureAuditGate =>
  makeGate(
    'roof_watertight',
    water.leakCount === 0,
    water.leakCount === 0
      ? 'Roof valleys and gable miters are watertight with 0 open diagonal gaps.'
      : `Detected ${water.leakCount} open diagonal valley gap(s) at roof stair intersections.`,
    water.leakTargets,
    'Miter orthogonal roof stair valleys (inner_left/inner_right) with solid rafter backing.',
    water.leakCount > 0 ? water.suggestedFix : undefined,
  );

const buildStairGates = (circ: CirculationResult): readonly StructureAuditGate[] => [
  makeGate(
    'stair_entry_blocked',
    circ.stairEntryBlocked.length === 0,
    circ.stairEntryBlocked.length === 0
      ? 'All staircase bottom entries are clear and inside open walkable room bounds.'
      : `Blocked staircase entry: ${circ.stairEntryBlocked.join(', ')}.`,
    circ.stairEntryBlocked,
    'Keep >= 2 walkable blocks clear in front of every staircase bottom entry.',
  ),
  makeGate(
    'stair_exit_blocked',
    circ.stairExitBlocked.length === 0,
    circ.stairExitBlocked.length === 0
      ? 'All staircase top exits are clear and inside open walkable upper room bounds.'
      : `Blocked staircase exit: ${circ.stairExitBlocked.join(', ')}.`,
    circ.stairExitBlocked,
    'Keep >= 2 walkable blocks clear past every staircase top landing.',
  ),
  makeGate(
    'door_to_stair_disconnected',
    circ.doorToStairDisconnected.length === 0,
    circ.doorToStairDisconnected.length === 0
      ? 'All entry doors connect cleanly to staircase landings.'
      : `Disconnected door-to-stair path: ${circ.doorToStairDisconnected.join(', ')}.`,
    circ.doorToStairDisconnected,
    'Maintain a continuous 1x2x1 walkable corridor connecting doorways to staircases.',
  ),
];

const blankWallGate = (facade: ReturnType<typeof analyzeFacade>): StructureAuditGate => {
  const bw = facade.blankWall;
  const failMsg = bw.isBlankGable
    ? `Blank unarticulated ${bw.material} gable triangle (${bw.rectW}x${bw.rectH}, ${bw.area} blocks) on ${bw.direction} elevation.`
    : `Large blank ${bw.material} exterior wall expanse (${bw.rectW}x${bw.rectH} rect, ${bw.area} blocks) on ${bw.direction} elevation.`;
  return makeGate(
    'max_blank_exterior_wall',
    !bw.exceeded,
    bw.exceeded
      ? failMsg
      : `All exterior wall and gable elevations are broken up (max blank ${bw.rectW}x${bw.rectH}).`,
    bw.exceeded ? [bw.direction] : [],
    'Articulate large blank sidewalls and gables with windows, recessed timber framing, pilasters, or corner quoins.',
  );
};

const envelopeGate = (enc: EnclosureResult): StructureAuditGate =>
  makeGate(
    'exterior_envelope_integrity',
    enc.envelopeBreachCells === 0,
    enc.envelopeBreachCells === 0
      ? 'Enclosed room exterior envelopes have 0 unintended air breaches.'
      : `Detected ${enc.envelopeBreachCells} unintended exterior-envelope air breach(es) on enclosed rooms.`,
    enc.envelopeBreachTargets,
    'Preserve solid exterior wall backing behind interior alcoves and volumes.',
  );

const validPaletteGate = (grid: StructureGrid): StructureAuditGate => {
  const validIds = grid.states.every((s, i) => (i === 0 ? s.block === 'air' : s.block !== 'air'));
  const idMsg = validIds
    ? 'All palette states match canonical Minecraft IDs.'
    : 'Invalid Minecraft block state detected.';
  return makeGate(
    'valid_minecraft_ids',
    validIds,
    idMsg,
    [],
    'Use valid namespace:block_id states.',
  );
};

const buildConnectivityGates = (conn: ConnectivityResult): readonly StructureAuditGate[] => {
  const groundMsg = conn.grounded ? 'Foundation touches Y = 0.' : 'No blocks at Y = 0.';
  const contMsg = conn.singleComponent
    ? 'All blocks connect continuously to the foundation.'
    : 'Floating disconnected blocks detected.';
  return [
    makeGate(
      'visible_geometry',
      conn.blockCount > 0,
      `Placed ${conn.blockCount} blocks.`,
      [],
      'Add structure geometry.',
    ),
    makeGate('ground_contact', conn.grounded, groundMsg, [], 'Place foundation on y = 0.'),
    makeGate(
      'structural_continuity',
      conn.singleComponent,
      contMsg,
      conn.floatingTargets,
      'Connect all floating blocks to the grounded structure.',
    ),
  ];
};

const buildGates = (
  grid: StructureGrid,
  conn: ConnectivityResult,
  enc: EnclosureResult,
  circ: CirculationResult,
  water: () => WatertightResult,
  facade: ReturnType<typeof analyzeFacade>,
): readonly StructureAuditGate[] => {
  const open = grid.enclosure === 'open';
  const rooms = !open || grid.rooms.some(isEnclosedRoom);
  const entries = circ.unreachableEntries;
  const reachable =
    circ.walkableCells >= 6 &&
    (open ? circ.reachableCells === circ.walkableCells : circ.walkableReachRatio >= 0.8) &&
    circ.unreachableRooms.length === 0 &&
    circ.unreachableFloors.length === 0;
  const checks: readonly [boolean, () => readonly StructureAuditGate[]][] = [
    [true, () => buildConnectivityGates(conn)],
    [
      true,
      () => [
        makeGate(
          'playable_circulation',
          reachable,
          circulationMessage(circ, open),
          [...circ.unreachableRooms, ...circ.unreachableFloors],
          open
            ? 'Connect at least six supported cells and all walking levels with two blocks of clearance and steps no higher than half a block.'
            : 'Ensure >= 80% walkable cells and every room/floor are reachable by a 1x2x1 player capsule.',
        ),
      ],
    ],
    [
      open,
      () => [
        makeGate(
          'open_access',
          entries.length === 0 && circ.reachableCells > 0,
          entries.length
            ? 'Unreachable entrances: ' + entries.join(', ') + '.'
            : 'Open structure has ' + circ.reachableCells + ' cells reachable from grade.',
          entries,
          'Clear a supported route from grade to every entry and opening.',
        ),
      ],
    ],
    [
      rooms,
      () => [
        makeGate(
          'weatherproof_enclosure',
          enc.roofedInteriorChecked && enc.skyLeakCells === 0,
          enclosureGateMessage(enc),
          enc.leakTargets,
          'Cover every enclosed interior room completely with roof blocks.',
        ),
        envelopeGate(enc),
        watertightGate(water()),
      ],
    ],
    [!open, () => [blankWallGate(facade)]],
    [
      true,
      () => [validPaletteGate(grid), ...buildStairGates(circ), ...buildInteriorSemanticGates(grid)],
    ],
  ];
  return checks.flatMap(([applies, check]) => (applies ? check() : []));
};

const buildMetrics = (
  conn: ConnectivityResult,
  enc: EnclosureResult,
  circ: CirculationResult,
  facade: ReturnType<typeof analyzeFacade>,
  counts: MaterialCounts,
  lightSources: number,
  prefabUses: number,
  ratios: {
    readonly greedyCompressionRatio: number;
    readonly semanticRatio: number;
  },
): StructureAuditMetrics => ({
  blockCount: conn.blockCount,
  interiorCells: enc.interiorCells,
  walkableCells: circ.walkableCells,
  walkableReachRatio: circ.walkableReachRatio,
  avgInteriorHeadroom: circ.avgInteriorHeadroom,
  skyLeakRate: enc.skyLeakRate,
  facadeReliefRatio: facade.facadeReliefRatio,
  openingRatio: facade.openingRatio,
  accessibleDoorways: circ.accessibleDoorways,
  lightSources,
  furnitureCount: counts.furnitureCount,
  distinctMaterials: counts.distinctMaterials,
  shapeKinds: counts.shapeKinds,
  prefabUses,
  customAssetCount: counts.customAssetCount,
  greedyCompressionRatio: ratios.greedyCompressionRatio,
  semanticRatio: ratios.semanticRatio,
});

const toPillar = (
  id: StructureAuditPillar['id'],
  label: string,
  maxScore: number,
  res: {
    readonly score: number;
    readonly metrics: StructureAuditPillar['metrics'];
  },
): StructureAuditPillar => ({
  id,
  label,
  score: round2(res.score),
  maxScore,
  metrics: res.metrics,
});

const evaluatePillars = (
  grid: StructureGrid,
  conn: ConnectivityResult,
  enc: EnclosureResult,
  circ: CirculationResult,
  facade: ReturnType<typeof analyzeFacade>,
  metrics: StructureAuditMetrics,
  mesh: StructureBakedMesh,
) => {
  const craft = evaluateCraftPillar(grid, metrics, mesh);
  if (grid.enclosure === 'open') {
    const surfaces = scoreStructureSpecs('architecture', [
      [
        'open.surface',
        'Supported walking area',
        Math.min(1, circ.reachableCells / 6),
        40,
        circ.reachableCells,
        6,
        circ.reachableCells + ' reachable cells with two blocks of clearance',
        'Provide a supported walking surface with clear headroom.',
      ],
    ]);
    const access = scoreStructureSpecs('interior', [
      [
        'open.routes',
        'Connected routes',
        circ.unreachableEntries.length ? 0 : circ.walkableReachRatio,
        40,
        circ.walkableReachRatio,
        1,
        circulationMessage(circ, true),
        'Connect walking surfaces and entrances with passable steps.',
      ],
    ]);
    return {
      pillars: [
        toPillar('architecture', 'Open surfaces', 40, surfaces),
        toPillar('interior', 'Access', 40, access),
        toPillar('craft', 'Modularity & Craft', 20, craft),
      ],
      raw: Math.round(surfaces.score + access.score + craft.score),
      deductions: [...surfaces.deductions, ...access.deductions, ...craft.deductions],
    };
  }
  const arch = evaluateArchitecture(
    grid,
    conn.blockCount,
    metrics.shapeKinds,
    enc.interiorCells,
    circ.accessibleDoorways,
    facade,
  );
  const fac = evaluateFacade(grid, circ.accessibleDoorways, facade, mesh.trimCount ?? 0);
  const intr = evaluateInteriorPillar(grid, circ);
  const pillars: readonly StructureAuditPillar[] = [
    toPillar('architecture', 'Architecture & Silhouette', 30, arch),
    toPillar('facade', 'Facade Relief & Rhythm', 25, fac),
    toPillar('interior', 'Interior Circulation & Support', 25, intr),
    toPillar('craft', 'Modularity & Craft', 20, craft),
  ];
  const raw = Math.round(arch.score + fac.score + intr.score + craft.score);
  const deductions = [
    ...arch.deductions,
    ...fac.deductions,
    ...intr.deductions,
    ...craft.deductions,
  ];
  return { pillars, raw, deductions };
};

const buildAuditReport = (
  gates: readonly StructureAuditGate[],
  pillarRes: ReturnType<typeof evaluatePillars>,
  metrics: StructureAuditMetrics,
): ReturnType<StructureAuditEvaluator> => {
  const allGatesPass = gates.every((g) => g.passed);
  const score = Math.max(0, Math.min(allGatesPass ? 100 : 45, pillarRes.raw));
  const passed = allGatesPass && score >= DEFAULT_AUDIT_THRESHOLD;
  return deepFreeze({
    schemaVersion: 1 as const,
    profile: 'structure' as const,
    threshold: DEFAULT_AUDIT_THRESHOLD,
    passed,
    score,
    grade: gradeForAudit(allGatesPass, score, passed, DEFAULT_AUDIT_THRESHOLD),
    hardGates: gates,
    pillars: pillarRes.pillars,
    topDeductions: rankTopAuditDeductions(failedGateDeductions(gates), pillarRes.deductions),
    metrics,
  });
};

export const evaluateStructureQuality: StructureAuditEvaluator = (
  grid,
  prefabUses,
  mesh,
  lights,
  walkable,
) => {
  if (grid.auditProfile === 'tree') return evaluateTreeStructureQuality(grid, prefabUses, mesh);
  const paletteMeta = buildPaletteMeta(grid.states);
  const conn = analyzeConnectivity(grid);
  const enc = analyzeEnclosure(grid, paletteMeta);
  const navigation = grid.enclosure === 'open' ? (walkable ?? brickField(grid.size)) : undefined;
  const circ = analyzeCirculation(grid, paletteMeta, enc.interiorMask, navigation);
  const water = () => analyzeRoofWatertightness(grid, paletteMeta, enc.interiorMask, enc.topCoverY);
  const facade = analyzeFacade(grid, paletteMeta, enc, mesh.trimCount ?? 0, mesh.articulatedGables);
  const counts = collectMaterialCounts(grid, paletteMeta);
  const metrics = buildMetrics(
    conn,
    enc,
    circ,
    facade,
    counts,
    lights.length,
    prefabUses,
    computeMeshAndSemanticRatios(grid, mesh),
  );
  const gates = buildGates(grid, conn, enc, circ, water, facade);
  const pillarRes = evaluatePillars(grid, conn, enc, circ, facade, metrics, mesh);
  return buildAuditReport(gates, pillarRes, metrics);
};
