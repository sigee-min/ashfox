import {
  DEFAULT_AUDIT_THRESHOLD,
  auditSubmetric,
  clamp01,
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
import type { TreeHierarchy, TreeLimb } from '../../compiler/structure/tree/limbSample';
import { computeMeshAndSemanticRatios } from './craftScore';

/**
 * `tree`-tagged structure audit profile: enforces grounded roots, bark trunk mass, a canopy
 * (or valid all-deadwood snag), registered species states, connected branch-to-root topology,
 * positive continuous limb taper, sub-metre twig hierarchy, and crown-to-branch attachment.
 */

const MIN_CONNECTED_RATIO = 0.95;
const SUBMETRE_TWIG_LIMIT_M = 0.115;
const NEIGHBORS_26: readonly (readonly [number, number, number])[] = [-1, 0, 1]
  .flatMap((dx) => [-1, 0, 1].flatMap((dy) => [-1, 0, 1].map((dz) => [dx, dy, dz] as const)))
  .filter(([dx, dy, dz]) => dx !== 0 || dy !== 0 || dz !== 0);

type StateClass = 'bark' | 'leaf' | 'extra' | 'invalid';

interface TreeGeometryReport {
  readonly hasHierarchy: boolean;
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
  readonly detachedLobes: number;
  readonly detachedLimbs: number;
}

const classifyState = ({ descriptor: d }: StructureGrid['states'][number]): StateClass => {
  if (d.bark) return 'bark';
  if (d.foliage) return 'leaf';
  return d.clinging ? 'extra' : 'invalid';
};

const isSolid = (grid: StructureGrid, x: number, y: number, z: number): boolean => {
  const [w, h, d] = grid.size;
  if (x < 0 || x >= w || y < 0 || y >= h || z < 0 || z >= d) return false;
  return grid.voxels[(y * d + z) * w + x]! > 0;
};

const groundRow = (grid: StructureGrid): number => -(grid.originY ?? 0);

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

const isLimbGroundedAtGrade = (limb: TreeLimb): boolean => {
  let minY = Infinity;
  let maxY = -Infinity;
  for (const s of limb.samples) {
    minY = Math.min(minY, s.pos[1]);
    maxY = Math.max(maxY, s.pos[1]);
  }
  return minY <= 0.35 && maxY >= -0.1;
};

const computeConnectedLimbIds = (hierarchy: TreeHierarchy): ReadonlySet<number> => {
  const grounded = new Set<number>();
  for (const limb of hierarchy.limbs) {
    if (isLimbGroundedAtGrade(limb)) grounded.add(limb.id);
  }
  const connected = new Set<number>(grounded);
  let changed = true;
  while (changed) {
    changed = false;
    for (const limb of hierarchy.limbs) {
      if (connected.has(limb.id)) continue;
      if (limb.parentId !== null && connected.has(limb.parentId)) {
        connected.add(limb.id);
        changed = true;
      }
    }
  }
  return connected;
};

const limbParentRadiusAt = (parent: TreeLimb, t: number): number => {
  const idx = Math.min(parent.samples.length - 1, Math.round(t * (parent.samples.length - 1)));
  return parent.samples[idx]!.radius;
};

const scoreSingleLimbTaper = (
  hierarchy: TreeHierarchy,
  limb: TreeLimb,
): { readonly score: number; readonly positive: boolean } => {
  const r0 = limb.samples[0]!.radius;
  const midIdx =
    limb.kind === 'trunk' && limb.samples.length >= 4 ? Math.floor(limb.samples.length * 0.45) : 0;
  const rRef = limb.samples[midIdx]!.radius;
  const r1 = limb.samples[limb.samples.length - 1]!.radius;
  const positive = r1 < r0 * 0.985 && r1 < rRef * 0.985;
  const parent = limb.parentId !== null ? hierarchy.limbs[limb.parentId] : undefined;
  const junctionOk = !parent || r0 <= limbParentRadiusAt(parent, limb.parentT) * 1.02;
  if (positive && junctionOk) return { score: 1, positive };
  const nonGrowing = r1 <= r0 + 1e-4 && r1 <= rRef + 1e-4;
  return { score: nonGrowing && junctionOk ? 0.25 : 0, positive };
};

const evaluateHierarchyTaper = (
  hierarchy: TreeHierarchy,
): { readonly ratio: number; readonly trunkTapered: boolean } => {
  if (hierarchy.limbs.length === 0) return { ratio: 0, trunkTapered: false };
  let scoreSum = 0;
  let hasTrunk = false;
  let trunkTapered = false;
  for (const limb of hierarchy.limbs) {
    const res = scoreSingleLimbTaper(hierarchy, limb);
    scoreSum += res.score;
    if (limb.kind === 'trunk') {
      hasTrunk = true;
      trunkTapered ||= res.positive;
    }
  }
  return { ratio: scoreSum / hierarchy.limbs.length, trunkTapered: hasTrunk && trunkTapered };
};

const evaluateBranchOrders = (hierarchy: TreeHierarchy): number => {
  let hasTrunk = false;
  let hasSecondary = false;
  let hasSubMetreTwig = false;
  for (const limb of hierarchy.limbs) {
    if (limb.kind === 'trunk') hasTrunk = true;
    if (limb.kind === 'bough' || limb.kind === 'branch') hasSecondary = true;
    const endR = limb.samples[limb.samples.length - 1]!.radius;
    if (limb.kind === 'twig' || endR <= SUBMETRE_TWIG_LIMIT_M) hasSubMetreTwig = true;
  }
  const orders = (hasTrunk ? 0.3 : 0) + (hasSecondary ? 0.35 : 0) + (hasSubMetreTwig ? 0.35 : 0);
  return orders;
};

const collectHierarchyStates = (
  hierarchy: TreeHierarchy | undefined,
  stateByBlock: ReadonlyMap<string, StructureGrid['states'][number]>,
  usedNames: Set<string>,
  usedStateObjs: StructureGrid['states'][number][],
): void => {
  if (!hierarchy) return;
  const addBlock = (name: string): void => {
    if (usedNames.has(name)) return;
    usedNames.add(name);
    const s = stateByBlock.get(name);
    if (s) usedStateObjs.push(s);
  };
  for (const limb of hierarchy.limbs) addBlock(limb.block);
  for (const lobe of hierarchy.lobes) addBlock(lobe.species);
};

const scanGridVoxelUsage = (
  grid: StructureGrid,
  classes: readonly StateClass[],
): {
  readonly voxelCount: number;
  readonly voxelBark: number;
  readonly voxelLeaves: number;
  readonly voxelGroundBark: number;
  readonly voxelTop: number;
  readonly seenIdx: ReadonlySet<number>;
} => {
  const [w, , d] = grid.size;
  const gRow = groundRow(grid);
  let [voxelCount, voxelBark, voxelLeaves, voxelGroundBark, voxelTop] = [0, 0, 0, 0, -1];
  const seenIdx = new Set<number>();
  for (let i = 0; i < grid.voxels.length; i += 1) {
    const v = grid.voxels[i]!;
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
  return { voxelCount, voxelBark, voxelLeaves, voxelGroundBark, voxelTop, seenIdx };
};

const collectUsedStates = (
  grid: StructureGrid,
  hierarchy: TreeHierarchy | undefined,
): {
  readonly voxelCount: number;
  readonly voxelBark: number;
  readonly voxelLeaves: number;
  readonly voxelGroundBark: number;
  readonly voxelTop: number;
  readonly deadwoodOnly: boolean;
  readonly invalidStates: readonly string[];
  readonly speciesStates: number;
} => {
  const classes = grid.states.map((s, i) => (i === 0 ? 'extra' : classifyState(s)));
  const scanned = scanGridVoxelUsage(grid, classes);
  const usedNames = new Set<string>();
  const usedStateObjs: StructureGrid['states'][number][] = [];
  const stateByBlock = new Map<string, StructureGrid['states'][number]>();
  for (const s of grid.states) if (!stateByBlock.has(s.block)) stateByBlock.set(s.block, s);
  for (const v of scanned.seenIdx) {
    const s = grid.states[v]!;
    usedNames.add(s.block);
    usedStateObjs.push(s);
  }
  collectHierarchyStates(hierarchy, stateByBlock, usedNames, usedStateObjs);
  const barkStates = usedStateObjs.filter((s) => classifyState(s) === 'bark');
  return {
    voxelCount: scanned.voxelCount,
    voxelBark: scanned.voxelBark,
    voxelLeaves: scanned.voxelLeaves,
    voxelGroundBark: scanned.voxelGroundBark,
    voxelTop: scanned.voxelTop,
    deadwoodOnly: barkStates.length > 0 && barkStates.every((s) => s.descriptor.deadwood),
    invalidStates: usedStateObjs.filter((s) => classifyState(s) === 'invalid').map((s) => s.block),
    speciesStates: usedNames.size,
  };
};

const inspectHierarchyTree = (
  grid: StructureGrid,
  hierarchy: TreeHierarchy,
  base: ReturnType<typeof collectUsedStates>,
): TreeGeometryReport => {
  const connectedIds = computeConnectedLimbIds(hierarchy);
  const groundedBark = hierarchy.limbs.filter(isLimbGroundedAtGrade).length + base.voxelGroundBark;
  const totalLimbs = hierarchy.limbs.length;
  const detachedLimbs = totalLimbs - connectedIds.size;
  const totalLobes = hierarchy.lobes.length;
  const attachedLobes = hierarchy.lobes.filter(
    (l) => l.parentLimbId !== undefined && connectedIds.has(l.parentLimbId),
  ).length;
  const detachedLobes = totalLobes - attachedLobes;
  const totalElements = totalLimbs + totalLobes;
  const connectedRatio =
    totalElements > 0 ? (connectedIds.size + attachedLobes) / totalElements : 0;
  const taper = evaluateHierarchyTaper(hierarchy);
  const taperRatio = taper.ratio;
  const branchOrderScore = evaluateBranchOrders(hierarchy);
  const crownAttachRatio =
    totalLobes > 0
      ? attachedLobes / totalLobes
      : base.deadwoodOnly && totalLimbs >= 3
        ? clamp01(branchOrderScore)
        : 0;
  const spreadRatio = hierarchy.crownSpreadM / Math.max(0.35, hierarchy.breastRadiusM * 2 || 0.5);
  const silhouetteScore =
    taperRatio >= 0.5
      ? clamp01(0.45 + 0.35 * clamp01(spreadRatio / 3.5) + 0.2 * branchOrderScore)
      : 0.2 * taperRatio;
  return {
    hasHierarchy: true,
    trunkTapered: taper.trunkTapered,
    partCount: totalElements + base.voxelCount,
    barkCount: totalLimbs + base.voxelBark,
    leafCount: totalLobes + base.voxelLeaves,
    groundedBark,
    connectedRatio,
    heightM: Math.max(hierarchy.heightM, Math.max(0, base.voxelTop - groundRow(grid) + 1)),
    deadwoodOnly: base.deadwoodOnly,
    invalidStates: base.invalidStates,
    speciesStates: base.speciesStates,
    taperRatio,
    branchOrderScore,
    crownAttachRatio,
    silhouetteScore,
    detachedLobes,
    detachedLimbs,
  };
};

const inspectTree = (grid: StructureGrid): TreeGeometryReport => {
  const base = collectUsedStates(grid, grid.treeHierarchy);
  if (grid.treeHierarchy) return inspectHierarchyTree(grid, grid.treeHierarchy, base);
  const classes = grid.states.map((s, i) => (i === 0 ? 'extra' : classifyState(s)));
  const largest = base.voxelGroundBark > 0 ? countLargestGroundedComponent(grid, classes) : 0;
  return {
    hasHierarchy: false,
    trunkTapered: false,
    partCount: base.voxelCount,
    barkCount: base.voxelBark,
    leafCount: base.voxelLeaves,
    groundedBark: base.voxelGroundBark,
    connectedRatio: base.voxelCount > 0 ? largest / base.voxelCount : 0,
    heightM: Math.max(0, base.voxelTop - groundRow(grid) + 1),
    deadwoodOnly: base.deadwoodOnly,
    invalidStates: base.invalidStates,
    speciesStates: base.speciesStates,
    // Box-only voxel trees lack tapered subvoxel limbs and never earn blind craft credit.
    taperRatio: 0,
    branchOrderScore: 0,
    crownAttachRatio: 0,
    silhouetteScore: 0,
    detachedLobes: 0,
    detachedLimbs: 0,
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
    `Tree has ${r.partCount} structural element(s).`,
    [],
    'Author tapered trunk, branch, and canopy elements.',
  ),
  gate(
    'tree_grounded',
    (grid.originY ?? 0) <= 0 && r.groundedBark > 0,
    `${r.groundedBark} bark element(s) contact the ground plane (authored y = 0).`,
    r.groundedBark > 0 ? [] : ['y=0'],
    'Carry the trunk and root flares through authored y = 0 (use origin_y for buried roots).',
  ),
  gate(
    'tree_trunk_mass',
    r.barkCount > 0,
    `Tree carries ${r.barkCount} species bark element(s).`,
    [],
    'Build the trunk with a species bark log via limb.',
  ),
  gate(
    'tree_canopy',
    r.leafCount > 0 || r.deadwoodOnly,
    `Tree carries ${r.leafCount} crown foliage element(s).`,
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
    r.connectedRatio >= MIN_CONNECTED_RATIO && r.detachedLobes === 0,
    r.hasHierarchy
      ? `${Math.round(r.connectedRatio * 100)}% of tree limbs/lobes connect to ground (${r.detachedLimbs} detached limb(s), ${r.detachedLobes} unattached lobe(s)).`
      : `${Math.round(r.connectedRatio * 100)}% of voxels belong to the largest grounded component.`,
    [],
    'Attach every branch to a grounded parent limb and support every canopy lobe with a branch.',
  ),
  gate(
    'tree_taper',
    r.hasHierarchy && r.trunkTapered && r.taperRatio >= 0.5,
    r.hasHierarchy
      ? r.trunkTapered
        ? `${Math.round(r.taperRatio * 100)}% of limbs taper continuously along their centerline.`
        : 'Primary trunk does not taper along its centerline (constant-radius pole rejected).'
      : 'Tree lacks a continuous tapered limb hierarchy (box/voxel-only stem rejected).',
    [],
    'Author the trunk and branches with continuous tapered limb ops (positive radius > end_radius).',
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
        lostPoints: Math.round((m.maxScore - m.score) * 100) / 100,
        summary: `${m.label} ${m.value} below target ${m.target}.`,
        targets: [],
        fix: 'Use smoothly tapered connected limbs, sub-metre twigs, and branch-supported crown lobes.',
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

/** Evaluates the `tree` structure profile (6 tree hard gates + tapered geometry anatomy/craft pillars). */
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
    topDeductions: rankTopAuditDeductions(gateDeductions(gates), pillarDeductions(pillars)),
    metrics: {
      blockCount: report.partCount,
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
      distinctMaterials: report.speciesStates,
      shapeKinds: report.hasHierarchy ? 2 : 1,
      prefabUses,
      customAssetCount: 0,
      ...ratios,
    },
  });
};
