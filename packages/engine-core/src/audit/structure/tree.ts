import {
  brickField,
  cellIndices,
  readCell,
  writeCell,
  type BrickField,
} from '../../compiler/structure/bricks';

import {
  DEFAULT_AUDIT_THRESHOLD,
  auditSubmetric,
  clamp01,
  gradeForAudit,
  rankTopAuditDeductions,
  round2,
} from '@ashfox/internal-contracts';
import { deepFreeze } from '../../immutable';
import type {
  StructureAuditDeduction,
  StructureAuditGate,
  StructureAuditPillar,
  StructureAuditReport,
  StructureBakedMesh,
  StructureGrid,
} from '../../compiler/structure/contract';
import { failedGateDeductions } from '../contract';
import { computeMeshAndSemanticRatios } from './craftScore';

/**
 * `tree`-tagged structure audit profile evaluated strictly against compiled `grid.voxels`:
 * enforces grounded roots, bark trunk mass, a canopy (or valid all-deadwood snag), registered
 * species states, 26-connected root-to-crown topology, and voxel taper/branching/silhouette craft.
 */

const MIN_CONNECTED_RATIO = 0.95;
const NEIGHBORS_26: readonly (readonly [number, number, number])[] = [-1, 0, 1]
  .flatMap((dx) => [-1, 0, 1].flatMap((dy) => [-1, 0, 1].map((dz) => [dx, dy, dz] as const)))
  .filter(([dx, dy, dz]) => dx !== 0 || dy !== 0 || dz !== 0);

type StateClass = 'bark' | 'leaf' | 'extra' | 'invalid';

interface TreeGeometryReport {
  readonly trunkTapered: boolean;
  readonly partCount: number;
  readonly barkCount: number;
  readonly leafCount: number;
  readonly groundedBark: number;
  readonly connectedRatio: number;
  readonly heightM: number;
  readonly deadwoodOnly: boolean;
  readonly invalidStates: readonly string[];
  readonly speciesStates: number;
  readonly taperRatio: number;
  readonly branchOrderScore: number;
  readonly crownAttachRatio: number;
  readonly silhouetteScore: number;
}

const classifyState = ({ descriptor: d }: StructureGrid['states'][number]): StateClass => {
  if (d.bark) return 'bark';
  if (d.foliage) return 'leaf';
  return d.clinging ? 'extra' : 'invalid';
};

const groundRow = (grid: StructureGrid): number => -(grid.originY ?? 0);

const countComponent = (
  grid: StructureGrid,
  start: number,
  seen: BrickField,
  queue: number[],
): number => {
  const [w, h, d] = grid.size;
  queue.length = 0;
  writeCell(seen, start, 1);
  queue.push(start);
  for (let head = 0; head < queue.length; head += 1) {
    const i = queue[head]!;
    const [x, y, z] = [i % w, Math.floor(i / (w * d)), Math.floor(i / w) % d];
    for (const [dx, dy, dz] of NEIGHBORS_26) {
      const [nx, ny, nz] = [x + dx, y + dy, z + dz];
      if (nx < 0 || nx >= w || ny < 0 || ny >= h || nz < 0 || nz >= d) continue;
      const j = (ny * d + nz) * w + nx;
      if (readCell(seen, j) || readCell(grid.voxels, j) <= 0) continue;
      writeCell(seen, j, 1);
      queue.push(j);
    }
  }
  return queue.length;
};

const collectGroundedConnectivity = (
  grid: StructureGrid,
  classes: readonly StateClass[],
): { readonly connectedTotal: number; readonly connectedLeaves: number } => {
  const [w, , d] = grid.size;
  const seen = brickField(grid.size);
  const queue: number[] = [];
  const base = groundRow(grid) * w * d;
  let connectedTotal = 0;
  let connectedLeaves = 0;
  for (let i = base; i < base + w * d; i += 1) {
    if (readCell(seen, i) || classes[readCell(grid.voxels, i)] !== 'bark') continue;
    const size = countComponent(grid, i, seen, queue);
    connectedTotal += size;
    for (let k = 0; k < size; k += 1) {
      if (classes[readCell(grid.voxels, queue[k]!)] === 'leaf') connectedLeaves += 1;
    }
  }
  return { connectedTotal, connectedLeaves };
};

const countBarkNeighbors26 = (
  grid: StructureGrid,
  classes: readonly StateClass[],
  x: number,
  y: number,
  z: number,
): number => {
  const [w, h, d] = grid.size;
  let count = 0;
  for (const [dx, dy, dz] of NEIGHBORS_26) {
    const [nx, ny, nz] = [x + dx, y + dy, z + dz];
    if (nx < 0 || nx >= w || ny < 0 || ny >= h || nz < 0 || nz >= d) continue;
    if (classes[readCell(grid.voxels, (ny * d + nz) * w + nx)] === 'bark') count += 1;
  }
  return count;
};

const computeBarkBaseCenter = (
  grid: StructureGrid,
  classes: readonly StateClass[],
  gRow: number,
): { readonly ax: number; readonly az: number; readonly trunkBaseCount: number } => {
  const [w, h, d] = grid.size;
  if (gRow < 0 || gRow >= h) return { ax: w * 0.5 - 0.5, az: d * 0.5 - 0.5, trunkBaseCount: 0 };
  let sumX = 0;
  let sumZ = 0;
  let trunkBaseCount = 0;
  for (let z = 0; z < d; z += 1) {
    for (let x = 0; x < w; x += 1) {
      if (classes[readCell(grid.voxels, (gRow * d + z) * w + x)] !== 'bark') continue;
      sumX += x;
      sumZ += z;
      trunkBaseCount += 1;
    }
  }
  return trunkBaseCount > 0
    ? { ax: sumX / trunkBaseCount, az: sumZ / trunkBaseCount, trunkBaseCount }
    : { ax: w * 0.5 - 0.5, az: d * 0.5 - 0.5, trunkBaseCount: 0 };
};

interface BarkScanStats {
  minLX: number;
  maxLX: number;
  minLZ: number;
  maxLZ: number;
  maxBarkR: number;
  lowerCount: number;
  upperCount: number;
  tips: number;
  hasLateral: boolean;
  hasUpperBark: boolean;
  readonly layerWidth: Map<number, number>;
}

const recordBarkVoxel = (
  grid: StructureGrid,
  classes: readonly StateClass[],
  stats: BarkScanStats,
  x: number,
  y: number,
  z: number,
  ax: number,
  az: number,
  gRow: number,
  midY: number,
): void => {
  const r = Math.hypot(x - ax, z - az);
  if (r > stats.maxBarkR) stats.maxBarkR = r;
  if (y >= gRow && y <= gRow + 1) stats.lowerCount += 1;
  if (y >= midY) {
    stats.upperCount += 1;
    stats.hasUpperBark = true;
  }
  if (r >= 1.5 && y >= gRow + 2) stats.hasLateral = true;
  stats.layerWidth.set(y, (stats.layerWidth.get(y) ?? 0) + 1);
  if (y > gRow + 1 && countBarkNeighbors26(grid, classes, x, y, z) <= 2) stats.tips += 1;
};

const computeVoxelBarkMetrics = (
  grid: StructureGrid,
  classes: readonly StateClass[],
  gRow: number,
  topRow: number,
): {
  readonly trunkTapered: boolean;
  readonly taperRatio: number;
  readonly branchOrderScore: number;
  readonly crownSpreadM: number;
  readonly baseWidthM: number;
} => {
  const [w, , d] = grid.size;
  const { ax, az, trunkBaseCount } = computeBarkBaseCenter(grid, classes, gRow);
  const midY = gRow + Math.floor(Math.max(1, topRow - gRow + 1) * 0.5);
  const stats: BarkScanStats = {
    minLX: Infinity,
    maxLX: -Infinity,
    minLZ: Infinity,
    maxLZ: -Infinity,
    maxBarkR: 0,
    lowerCount: 0,
    upperCount: 0,
    tips: 0,
    hasLateral: false,
    hasUpperBark: false,
    layerWidth: new Map<number, number>(),
  };
  for (const i of cellIndices(grid.voxels, 1)) {
    const v = readCell(grid.voxels, i);
    if (v <= 0) continue;
    const [x, y, z] = [i % w, Math.floor(i / (w * d)), Math.floor(i / w) % d];
    if (y > gRow) {
      stats.minLX = Math.min(stats.minLX, x);
      stats.maxLX = Math.max(stats.maxLX, x);
      stats.minLZ = Math.min(stats.minLZ, z);
      stats.maxLZ = Math.max(stats.maxLZ, z);
    }
    if (classes[v] === 'bark') recordBarkVoxel(grid, classes, stats, x, y, z, ax, az, gRow, midY);
  }
  const baseCount = Math.max(1, stats.layerWidth.get(gRow) ?? trunkBaseCount);
  const crownSpreadM = Number.isFinite(stats.minLX)
    ? Math.max(stats.maxLX - stats.minLX + 1, stats.maxLZ - stats.minLZ + 1)
    : 0;
  const baseWidthM = Math.sqrt(Math.max(1, baseCount));
  const barkTopRow = Math.max(gRow, ...stats.layerWidth.keys());
  const topWidth = stats.layerWidth.get(barkTopRow) ?? baseCount;
  const lowerAvg = stats.lowerCount / 2;
  const trunkTapered =
    topWidth < baseCount ||
    (stats.hasUpperBark && (stats.upperCount > 0 || stats.tips > 0)) ||
    lowerAvg >= 1;
  const taperScore =
    topWidth < baseCount
      ? 1
      : stats.maxBarkR >= 1.5 && stats.tips >= 2
        ? 0.9
        : lowerAvg > topWidth
          ? 0.85
          : 0.5;
  const branchOrderScore =
    (trunkBaseCount > 0 ? 0.35 : 0) + (stats.hasLateral ? 0.35 : 0) + (stats.tips >= 2 ? 0.3 : 0);
  return {
    trunkTapered,
    taperRatio: clamp01(taperScore),
    branchOrderScore: clamp01(branchOrderScore),
    crownSpreadM,
    baseWidthM,
  };
};

const inspectTree = (grid: StructureGrid): TreeGeometryReport => {
  const [w, , d] = grid.size;
  const gRow = groundRow(grid);
  const classes = grid.states.map((s, i) => (i === 0 ? 'extra' : classifyState(s)));
  let [voxelCount, voxelBark, voxelLeaves, voxelGroundBark, voxelTop] = [0, 0, 0, 0, -1];
  const seenIdx = new Set<number>();
  for (const i of cellIndices(grid.voxels, 1)) {
    const v = readCell(grid.voxels, i);
    if (v <= 0) continue;
    voxelCount += 1;
    seenIdx.add(v);
    const y = Math.floor(i / (w * d));
    if (y > voxelTop) voxelTop = y;
    const cls = classes[v];
    if (cls === 'bark') {
      voxelBark += 1;
      if (y === gRow) voxelGroundBark += 1;
    } else if (cls === 'leaf') {
      voxelLeaves += 1;
    }
  }
  const usedNames = new Set<string>();
  const usedStateObjs: StructureGrid['states'][number][] = [];
  for (const v of seenIdx) {
    const s = grid.states[v]!;
    usedNames.add(s.block);
    usedStateObjs.push(s);
  }
  const barkStates = usedStateObjs.filter((s) => classifyState(s) === 'bark');
  const deadwoodOnly = barkStates.length > 0 && barkStates.every((s) => s.descriptor.deadwood);
  const invalidStates = usedStateObjs
    .filter((s) => classifyState(s) === 'invalid')
    .map((s) => s.block);
  const { connectedTotal, connectedLeaves } =
    voxelGroundBark > 0
      ? collectGroundedConnectivity(grid, classes)
      : { connectedTotal: 0, connectedLeaves: 0 };
  const barkMetrics = computeVoxelBarkMetrics(grid, classes, gRow, voxelTop);
  const crownAttachRatio =
    voxelLeaves > 0
      ? clamp01(connectedLeaves / voxelLeaves)
      : deadwoodOnly && voxelBark >= 3
        ? barkMetrics.branchOrderScore
        : 0;
  const spreadRatio = barkMetrics.crownSpreadM / Math.max(0.75, barkMetrics.baseWidthM);
  const silhouetteScore = clamp01(
    0.45 + 0.35 * clamp01(spreadRatio / 3.5) + 0.2 * barkMetrics.branchOrderScore,
  );
  return {
    trunkTapered: barkMetrics.trunkTapered,
    partCount: voxelCount,
    barkCount: voxelBark,
    leafCount: voxelLeaves,
    groundedBark: voxelGroundBark,
    connectedRatio: voxelCount > 0 ? connectedTotal / voxelCount : 0,
    heightM: Math.max(0, voxelTop - gRow + 1),
    deadwoodOnly,
    invalidStates,
    speciesStates: usedNames.size,
    taperRatio: barkMetrics.taperRatio,
    branchOrderScore: barkMetrics.branchOrderScore,
    crownAttachRatio,
    silhouetteScore,
  };
};

const gate = (
  id: string,
  passed: boolean,
  message: string,
  targets: readonly string[],
  fix: string,
): StructureAuditGate => ({ id, passed, message, targets, fix });

const buildTreeGates = (
  grid: StructureGrid,
  r: TreeGeometryReport,
): readonly StructureAuditGate[] => [
  gate(
    'visible_geometry',
    r.partCount > 0,
    `Tree has ${r.partCount} voxel block(s).`,
    [],
    'Author trunk, branch, and canopy voxel elements.',
  ),
  gate(
    'tree_grounded',
    (grid.originY ?? 0) <= 0 && r.groundedBark > 0,
    `${r.groundedBark} bark block(s) contact the ground plane (authored y = 0).`,
    r.groundedBark > 0 ? [] : ['y=0'],
    'Carry the trunk and root flares through authored y = 0 (use origin_y for buried roots).',
  ),
  gate(
    'tree_trunk_mass',
    r.barkCount > 0,
    `Tree carries ${r.barkCount} species bark block(s).`,
    [],
    'Build the trunk with a species bark log.',
  ),
  gate(
    'tree_canopy',
    r.leafCount > 0 || r.deadwoodOnly,
    `Tree carries ${r.leafCount} crown foliage block(s).`,
    [],
    'Add attached canopy lobes of species leaves (only all-deadwood snags may be leafless).',
  ),
  gate(
    'tree_species_states',
    r.invalidStates.length === 0,
    r.invalidStates.length === 0
      ? 'Every state is a registered species bark or leaf block.'
      : `Non-tree states: ${r.invalidStates.join(', ')}.`,
    r.invalidStates,
    'Use only species bark logs, species leaves, or vines in a tree.',
  ),
  gate(
    'tree_connected',
    r.connectedRatio >= MIN_CONNECTED_RATIO,
    `${Math.round(r.connectedRatio * 100)}% of voxels connect to grounded bark.`,
    [],
    'Attach every branch to a grounded parent limb and support every canopy lobe with a branch.',
  ),
  gate(
    'tree_taper',
    r.trunkTapered && r.taperRatio >= 0.5,
    r.trunkTapered
      ? `${Math.round(r.taperRatio * 100)}% voxel taper ratio measured across trunk and limbs.`
      : 'Primary trunk does not taper or branch along its voxel volume.',
    [],
    'Author the trunk and branches with tapered limb ops (positive radius > end_radius).',
  ),
];

const buildTreePillars = (r: TreeGeometryReport): readonly StructureAuditPillar[] => {
  const anatomy = [
    auditSubmetric(
      'taper_continuity',
      'Positive taper',
      r.taperRatio / 0.85,
      20,
      r.taperRatio,
      0.85,
      'ratio',
    ),
    auditSubmetric(
      'branch_hierarchy',
      'Branch & twig orders',
      r.branchOrderScore / 0.9,
      15,
      r.branchOrderScore,
      0.9,
      'orders',
    ),
    auditSubmetric(
      'stature',
      'Stature',
      r.heightM / 5.5,
      15,
      Math.round(r.heightM * 10) / 10,
      5.5,
      'm tall',
    ),
  ];
  const craft = [
    auditSubmetric(
      'crown_attachment',
      'Crown & twig attachment',
      r.crownAttachRatio,
      25,
      r.crownAttachRatio,
      1,
      'attached',
    ),
    auditSubmetric(
      'silhouette_taper',
      'Tapered silhouette',
      r.silhouetteScore / 0.85,
      25,
      r.silhouetteScore,
      0.85,
      'score',
    ),
  ];
  const pillar = (
    id: StructureAuditPillar['id'],
    label: string,
    metrics: StructureAuditPillar['metrics'],
  ): StructureAuditPillar => ({
    id,
    label,
    score: metrics.reduce((sum, m) => sum + m.score, 0),
    maxScore: metrics.reduce((sum, m) => sum + m.maxScore, 0),
    metrics,
  });
  return [pillar('architecture', 'Tree anatomy', anatomy), pillar('craft', 'Organic craft', craft)];
};

const pillarDeductions = (
  pillars: readonly StructureAuditPillar[],
): readonly StructureAuditDeduction[] =>
  pillars.flatMap((p) =>
    p.metrics
      .filter((m) => m.score < m.maxScore)
      .map((m) => ({
        metricId: `${p.id}.${m.id}`,
        pillar: p.id,
        lostPoints: round2(m.maxScore - m.score),
        summary: `${m.label} ${m.value} below target ${m.target}.`,
        targets: [],
        fix: 'Use tapered connected limbs, sub-metre twigs, and branch-supported crown lobes.',
      })),
  );

/** Evaluates the `tree` structure profile strictly over compiled `grid.voxels`. */
export const evaluateTreeStructureQuality = (
  grid: StructureGrid,
  prefabUses: number,
  mesh?: StructureBakedMesh,
): StructureAuditReport => {
  const report = inspectTree(grid);
  const gates = buildTreeGates(grid, report);
  const pillars = buildTreePillars(report);
  const raw = Math.round(pillars.reduce((sum, p) => sum + p.score, 0));
  const allGatesPass = gates.every((g) => g.passed);
  const score = Math.max(0, Math.min(allGatesPass ? 100 : 45, raw));
  const passed = allGatesPass && score >= DEFAULT_AUDIT_THRESHOLD;
  const ratios = computeMeshAndSemanticRatios(grid, mesh);
  return deepFreeze({
    schemaVersion: 1 as const,
    profile: 'tree' as const,
    threshold: DEFAULT_AUDIT_THRESHOLD,
    passed,
    score,
    grade: gradeForAudit(allGatesPass, score, passed, DEFAULT_AUDIT_THRESHOLD),
    hardGates: gates,
    pillars,
    topDeductions: rankTopAuditDeductions(failedGateDeductions(gates), pillarDeductions(pillars)),
    metrics: {
      blockCount: report.partCount,
      interiorCells: 0,
      walkableCells: 0,
      walkableReachRatio: 0,
      avgInteriorHeadroom: 0,
      skyLeakRate: 0,
      facadeReliefRatio: 0,
      openingRatio: 0,
      accessibleDoorways: 0,
      lightSources: 0,
      furnitureCount: 0,
      distinctMaterials: report.speciesStates,
      shapeKinds: 1,
      prefabUses,
      customAssetCount: 0,
      ...ratios,
    },
  });
};
