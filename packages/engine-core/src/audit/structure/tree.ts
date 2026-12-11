import {
  DEFAULT_AUDIT_THRESHOLD,
  auditSubmetric,
  gradeForAudit,
  rankTopAuditDeductions,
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
import {
  isTreeBarkBlockName,
  isTreeLeafBlockName,
} from '../../compiler/structure/tiles/treeBlocks';
import { minecraftStateError, parseBlockState } from '../../project/structure/state';
import { computeMeshAndSemanticRatios } from './craftScore';

/**
 * `role = tree` audit profile: building-only checks (blank walls/gables, enclosure, interior,
 * watertightness, facade) never run. Hard gates enforce grounded roots, trunk mass, a canopy
 * (or an all-deadwood snag), the closed species bark/leaf catalog and one connected organism.
 */

const DEADWOOD = 'minecraft:deadwood_log';
const ALLOWED_EXTRAS: ReadonlySet<string> = new Set(['minecraft:vine']);
const MIN_CONNECTED_RATIO = 0.95;
const NEIGHBORS_26: readonly (readonly [number, number, number])[] = [-1, 0, 1]
  .flatMap((dx) => [-1, 0, 1].flatMap((dy) => [-1, 0, 1].map((dz) => [dx, dy, dz] as const)))
  .filter(([dx, dy, dz]) => dx !== 0 || dy !== 0 || dz !== 0);

type StateClass = 'bark' | 'leaf' | 'extra' | 'invalid';

interface TreeCensus {
  readonly blockCount: number;
  readonly bark: number;
  readonly leaves: number;
  readonly groundBark: number;
  readonly exposedLeaves: number;
  readonly largestGroundedComponent: number;
  readonly height: number;
  readonly deadwoodOnly: boolean;
  readonly invalidStates: readonly string[];
  readonly speciesStates: number;
}

const classifyState = (state: string): StateClass => {
  if (minecraftStateError(state) !== null) return 'invalid';
  const { name } = parseBlockState(state);
  if (isTreeBarkBlockName(name)) return 'bark';
  if (isTreeLeafBlockName(name)) return 'leaf';
  return ALLOWED_EXTRAS.has(name) ? 'extra' : 'invalid';
};

const isSolid = (grid: StructureGrid, x: number, y: number, z: number): boolean => {
  const [w, h, d] = grid.size;
  if (x < 0 || x >= w || y < 0 || y >= h || z < 0 || z >= d) return false;
  return grid.voxels[(y * d + z) * w + x]! > 0;
};

/** Grid row of the authored ground plane (authored `y = 0`); `origin_y` buries rows below it. */
const groundRow = (grid: StructureGrid): number => -(grid.originY ?? 0);

/** Flood one 26-connected component, marking every member across subsequent searches. */
const countComponent = (
  grid: StructureGrid,
  start: number,
  seen: Uint8Array,
  queue: number[],
): number => {
  const [w, , d] = grid.size;
  queue.length = 0;
  seen[start] = 1;
  queue.push(start);
  for (let head = 0; head < queue.length; head += 1) {
    const i = queue[head]!;
    const [x, y, z] = [i % w, Math.floor(i / (w * d)), Math.floor(i / w) % d];
    for (const [dx, dy, dz] of NEIGHBORS_26) {
      if (!isSolid(grid, x + dx, y + dy, z + dz)) continue;
      const j = ((y + dy) * d + (z + dz)) * w + (x + dx);
      if (seen[j]) continue;
      seen[j] = 1;
      queue.push(j);
    }
  }
  return queue.length;
};

/** Largest 26-connected component with bark on the authored ground plane (`y = 0`). */
const countLargestGroundedComponent = (
  grid: StructureGrid,
  classes: readonly StateClass[],
): number => {
  const [w, , d] = grid.size;
  const seen = new Uint8Array(grid.voxels.length);
  const queue: number[] = [];
  const base = groundRow(grid) * w * d;
  let largest = 0;
  for (let i = base; i < base + w * d; i += 1) {
    if (seen[i] || classes[grid.voxels[i]!] !== 'bark') continue;
    largest = Math.max(largest, countComponent(grid, i, seen, queue));
  }
  return largest;
};

const isExposed = (grid: StructureGrid, x: number, y: number, z: number): boolean =>
  !isSolid(grid, x + 1, y, z) ||
  !isSolid(grid, x - 1, y, z) ||
  !isSolid(grid, x, y + 1, z) ||
  !isSolid(grid, x, y - 1, z) ||
  !isSolid(grid, x, y, z + 1) ||
  !isSolid(grid, x, y, z - 1);

interface VoxelCounts {
  blockCount: number;
  bark: number;
  leaves: number;
  groundBark: number;
  exposedLeaves: number;
  top: number;
}

const tallyVoxel = (
  grid: StructureGrid,
  counts: VoxelCounts,
  cls: StateClass,
  [x, y, z]: readonly [number, number, number],
): void => {
  counts.blockCount += 1;
  counts.top = Math.max(counts.top, y);
  if (cls === 'bark') {
    counts.bark += 1;
    if (y === groundRow(grid)) counts.groundBark += 1;
  } else if (cls === 'leaf') {
    counts.leaves += 1;
    if (isExposed(grid, x, y, z)) counts.exposedLeaves += 1;
  }
};

const censusTree = (grid: StructureGrid): TreeCensus => {
  const classes = grid.states.map((s, i) => (i === 0 ? 'extra' : classifyState(s)));
  const [w, , d] = grid.size;
  const counts = { blockCount: 0, bark: 0, leaves: 0, groundBark: 0, exposedLeaves: 0, top: -1 };
  const used = new Set<number>();
  for (let i = 0; i < grid.voxels.length; i += 1) {
    const v = grid.voxels[i]!;
    if (v <= 0) continue;
    used.add(v);
    tallyVoxel(grid, counts, classes[v]!, [i % w, Math.floor(i / (w * d)), Math.floor(i / w) % d]);
  }
  const usedStates = [...used].map((v) => grid.states[v]!);
  const barkNames = usedStates.filter((s) => classifyState(s) === 'bark');
  return {
    ...counts,
    largestGroundedComponent:
      counts.groundBark > 0 ? countLargestGroundedComponent(grid, classes) : 0,
    height: Math.max(0, counts.top - groundRow(grid) + 1),
    deadwoodOnly:
      barkNames.length > 0 && barkNames.every((s) => parseBlockState(s).name === DEADWOOD),
    invalidStates: usedStates.filter((s) => classifyState(s) === 'invalid'),
    speciesStates: new Set(usedStates.map((s) => parseBlockState(s).name)).size,
  };
};

const gate = (
  id: string,
  passed: boolean,
  message: string,
  targets: readonly string[],
  fix: string,
): StructureAuditGate => ({ id, passed, message, targets, fix });

const buildTreeGates = (grid: StructureGrid, c: TreeCensus): readonly StructureAuditGate[] => {
  const connectedRatio = c.blockCount > 0 ? c.largestGroundedComponent / c.blockCount : 0;
  return [
    gate(
      'visible_geometry',
      c.blockCount > 0,
      `Tree has ${c.blockCount} voxel(s).`,
      [],
      'Author trunk and canopy voxels.',
    ),
    gate(
      'tree_grounded',
      (grid.originY ?? 0) <= 0 && c.groundBark > 0,
      `${c.groundBark} bark voxel(s) touch the ground plane (authored y = 0).`,
      c.groundBark > 0 ? [] : ['y=0'],
      'Carry the trunk through authored y = 0 (use origin_y for buried roots below it).',
    ),
    gate(
      'tree_trunk_mass',
      c.bark > 0,
      `Tree carries ${c.bark} species bark voxel(s).`,
      [],
      'Build the trunk with a species bark log via limb or box.',
    ),
    gate(
      'tree_canopy',
      c.leaves > 0 || c.deadwoodOnly,
      `Tree carries ${c.leaves} cutout leaf voxel(s).`,
      [],
      'Add a canopy of species leaves (only all-deadwood snags may be leafless).',
    ),
    gate(
      'tree_species_states',
      c.invalidStates.length === 0,
      c.invalidStates.length === 0
        ? 'Every state is a registered species bark or leaf block.'
        : `Non-tree states: ${c.invalidStates.join(', ')}.`,
      c.invalidStates,
      'Use only species bark logs, species leaves, or vines in a tree.',
    ),
    gate(
      'tree_connected',
      connectedRatio >= MIN_CONNECTED_RATIO,
      `${Math.round(connectedRatio * 100)}% of voxels belong to the largest grounded component.`,
      [],
      'Connect separate trunks and floating canopy clusters into one grounded tree.',
    ),
  ];
};

const buildTreePillars = (c: TreeCensus): readonly StructureAuditPillar[] => {
  const living = c.bark + c.leaves;
  const crownRatio = c.deadwoodOnly ? 1 : living > 0 ? c.leaves / living : 0;
  const porosity = c.leaves > 0 ? c.exposedLeaves / c.leaves : c.deadwoodOnly ? 1 : 0;
  const anatomy = [
    auditSubmetric('crown_mass', 'Crown mass', crownRatio / 0.5, 20, crownRatio, 0.5, 'leaf share'),
    auditSubmetric('root_flare', 'Root flare', c.groundBark / 4, 15, c.groundBark, 4, 'y=0 bark'),
    auditSubmetric('stature', 'Stature', c.height / 6, 15, c.height, 6, 'blocks tall'),
  ];
  const craft = [
    auditSubmetric('silhouette', 'Canopy silhouette', porosity / 0.3, 25, porosity, 0.3, 'exposed'),
    auditSubmetric('materials', 'Species states', c.speciesStates / 2, 25, c.speciesStates, 2, ''),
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
        lostPoints: Math.round((m.maxScore - m.score) * 100) / 100,
        summary: `${m.label} ${m.value} below target ${m.target}.`,
        targets: [],
        fix: 'Grow the tree toward the species anatomy targets.',
      })),
  );

const gateDeductions = (gates: readonly StructureAuditGate[]): readonly StructureAuditDeduction[] =>
  gates
    .filter((g) => !g.passed)
    .map((g) => ({
      metricId: `gate.${g.id}`,
      pillar: 'gate' as const,
      lostPoints: 100,
      summary: g.message,
      targets: g.targets,
      fix: g.fix,
    }));

/** Evaluates the `tree` structure profile (6 tree hard gates, anatomy + organic craft pillars). */
export const evaluateTreeStructureQuality = (
  grid: StructureGrid,
  prefabUses: number,
  mesh?: StructureBakedMesh,
): StructureAuditReport => {
  const census = censusTree(grid);
  const gates = buildTreeGates(grid, census);
  const pillars = buildTreePillars(census);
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
    topDeductions: rankTopAuditDeductions(gateDeductions(gates), pillarDeductions(pillars)),
    metrics: {
      blockCount: census.blockCount,
      interiorCells: 0,
      walkableCells: 0,
      walkableReachRatio: 0,
      avgInteriorHeadroom: 0,
      skyLeakRate: 0,
      litInteriorRatio: 0,
      facadeReliefRatio: 0,
      openingRatio: 0,
      accessibleDoorways: 0,
      lightSources: 0,
      furnitureCount: 0,
      distinctMaterials: census.speciesStates,
      shapeKinds: 1,
      prefabUses,
      customAssetCount: 0,
      ...ratios,
    },
  });
};
