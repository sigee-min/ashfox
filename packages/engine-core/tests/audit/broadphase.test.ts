import assert from 'node:assert/strict';
import { performance } from 'node:perf_hooks';
import { compareText, ramp, round2 } from '@ashfox/internal-contracts';
import { analyzeAnatomy, pointInsideObb } from '../../src/audit/model/anatomy';
import {
  buildObbBroadPhase,
  forEachBoxCandidate,
  forEachCandidatePair,
  type ObbBroadPhase,
} from '../../src/audit/model/broadPhase';
import type { AuditSceneGeometry } from '../../src/audit/model/geometry';
import type { AuditObb } from '../../src/audit/model/geometry';
import { obbsTouchWithin } from '../../src/audit/model/shearedBox';
import {
  findBuriedCubes,
  findEnclosingOpaqueSolid,
  findFloatingComponents,
} from '../../src/audit/model/silhouette';
import type { Vec3 } from '../../src/model/identity';

interface ObbOpts {
  readonly angled?: boolean;
  readonly opaque?: boolean;
  readonly isPlane?: boolean;
  readonly parentId?: string | null;
}

const makeObb = (
  nodeId: string,
  cx: number,
  cy: number,
  cz: number,
  hx: number,
  hy: number,
  hz: number,
  opts: ObbOpts = {},
): AuditObb => {
  const angled = opts.angled ?? false;
  const ax: Vec3 = angled ? [Math.SQRT1_2, Math.SQRT1_2, 0] : [1, 0, 0];
  const ay: Vec3 = angled ? [-Math.SQRT1_2, Math.SQRT1_2, 0] : [0, 1, 0];
  const az: Vec3 = [0, 0, 1];
  const rx = Math.abs(ax[0]) * hx + Math.abs(ay[0]) * hy;
  const ry = Math.abs(ax[1]) * hx + Math.abs(ay[1]) * hy;
  const corners: Vec3[] = [];
  for (const sx of [-1, 1]) {
    for (const sy of [-1, 1]) {
      for (const sz of [-1, 1]) {
        corners.push([
          cx + sx * hx * ax[0] + sy * hy * ay[0],
          cy + sx * hx * ax[1] + sy * hy * ay[1],
          cz + sz * hz,
        ]);
      }
    }
  }
  return {
    nodeId,
    parentId: opts.parentId ?? null,
    center: [cx, cy, cz],
    half: [hx, hy, hz],
    ax,
    ay,
    az,
    corners,
    aabbMin: [cx - rx, cy - ry, cz - hz],
    aabbMax: [cx + rx, cy + ry, cz + hz],
    volume: hx * hy * hz * 8,
    angled,
    isPlane: opts.isPlane ?? false,
    solidPlane: false,
    opaque: opts.opaque ?? true,
  };
};

const makeScene = (
  obbs: readonly AuditObb[],
  boneParents?: ReadonlyMap<string, string | null>,
): AuditSceneGeometry => ({
  visibleNodeIds: new Set(obbs.map((o) => o.nodeId)),
  obbs,
  broadPhase: buildObbBroadPhase(obbs),
  enabledFaces: [],
  worldMin: [0, 0, 0],
  worldMax: [0, 0, 0],
  boneCount: boneParents ? boneParents.size : 0,
  maxBoneDepth: 1,
  hasOrphanEmptyBones: false,
  ...(boneParents ? { boneParents } : {}),
});

const refFloating = (obbs: readonly AuditObb[], margin: number): readonly string[] => {
  if (obbs.length <= 1) return [];
  const visited = new Uint8Array(obbs.length);
  const comps: number[][] = [];
  for (let i = 0; i < obbs.length; i += 1) {
    if (visited[i] !== 0) continue;
    const queue = [i];
    const comp: number[] = [];
    visited[i] = 1;
    while (queue.length > 0) {
      const cur = queue.pop()!;
      comp.push(cur);
      for (let j = 0; j < obbs.length; j += 1) {
        if (visited[j] === 0 && obbsTouchWithin(obbs[cur]!, obbs[j]!, margin)) {
          visited[j] = 1;
          queue.push(j);
        }
      }
    }
    comps.push(comp);
  }
  if (comps.length <= 1) return [];
  let mainIdx = 0;
  let maxVol = -1;
  for (let i = 0; i < comps.length; i += 1) {
    const vol = comps[i]!.reduce((s, idx) => s + obbs[idx]!.volume, 0);
    if (vol > maxVol) {
      maxVol = vol;
      mainIdx = i;
    }
  }
  const out: string[] = [];
  for (let i = 0; i < comps.length; i += 1) {
    if (i !== mainIdx) for (const idx of comps[i]!) out.push(obbs[idx]!.nodeId);
  }
  return out.sort(compareText);
};

const refCornerInside = (corner: Vec3, outer: AuditObb): boolean => {
  const dx = corner[0] - outer.center[0];
  const dy = corner[1] - outer.center[1];
  const dz = corner[2] - outer.center[2];
  return (
    Math.abs(dx * outer.ax[0] + dy * outer.ax[1] + dz * outer.ax[2]) <= outer.half[0] + 0.05 &&
    Math.abs(dx * outer.ay[0] + dy * outer.ay[1] + dz * outer.ay[2]) <= outer.half[1] + 0.05 &&
    Math.abs(dx * outer.az[0] + dy * outer.az[1] + dz * outer.az[2]) <= outer.half[2] + 0.05
  );
};

const refBuriedIn = (inner: AuditObb, outer: AuditObb): boolean => {
  if (outer.nodeId === inner.nodeId || !outer.opaque || outer.volume < inner.volume - 1e-4) {
    return false;
  }
  for (let k = 0; k < 3; k += 1) {
    if (
      inner.aabbMin[k]! < outer.aabbMin[k]! - 0.1 ||
      inner.aabbMax[k]! > outer.aabbMax[k]! + 0.1
    ) {
      return false;
    }
  }
  return inner.corners.every((c) => refCornerInside(c, outer));
};

const refEnclosing = (inner: AuditObb, obbs: readonly AuditObb[]): AuditObb | undefined => {
  let best: AuditObb | undefined;
  for (const outer of obbs) {
    if (!refBuriedIn(inner, outer)) continue;
    if (!best || outer.aabbMax[1] > best.aabbMax[1]) best = outer;
  }
  return best;
};

const refBuried = (obbs: readonly AuditObb[]): readonly string[] => {
  const out: string[] = [];
  for (const inner of obbs) {
    if (!inner.isPlane && refEnclosing(inner, obbs)) out.push(inner.nodeId);
  }
  return out.sort(compareText);
};

const refContainment = (small: AuditObb, large: AuditObb): number => {
  const steps = [-0.65, 0, 0.65] as const;
  let inside = 0;
  for (const sx of steps) {
    for (const sy of steps) {
      for (const sz of steps) {
        const px =
          small.center[0] +
          sx * small.half[0] * small.ax[0] +
          sy * small.half[1] * small.ay[0] +
          sz * small.half[2] * small.az[0];
        const py =
          small.center[1] +
          sx * small.half[0] * small.ax[1] +
          sy * small.half[1] * small.ay[1] +
          sz * small.half[2] * small.az[1];
        const pz =
          small.center[2] +
          sx * small.half[0] * small.ax[2] +
          sy * small.half[1] * small.ay[2] +
          sz * small.half[2] * small.az[2];
        if (pointInsideObb(px, py, pz, large)) inside += 1;
      }
    }
  }
  return inside / 27;
};

const refOverlapPair = (
  a: AuditObb,
  b: AuditObb,
  boneParents?: ReadonlyMap<string, string | null>,
): boolean => {
  for (let k = 0; k < 3; k += 1) {
    if (a.aabbMax[k]! < b.aabbMin[k]! - 0.02 || b.aabbMax[k]! < a.aabbMin[k]! - 0.02) {
      return false;
    }
  }
  const direct =
    boneParents !== undefined &&
    a.parentId !== null &&
    b.parentId !== null &&
    a.parentId !== b.parentId &&
    (boneParents.get(a.parentId) === b.parentId || boneParents.get(b.parentId) === a.parentId);
  const maxRatio = direct ? 0.72 : 0.25;
  const small = a.volume <= b.volume ? a : b;
  const large = a.volume <= b.volume ? b : a;
  return refContainment(small, large) > maxRatio;
};

const refFirstFixTarget = (a: AuditObb, b: AuditObb): string => {
  const small = a.volume <= b.volume ? a : b;
  const large = a.volume <= b.volume ? b : a;
  let bestShift = 0.05;
  let bestMag = Infinity;
  let bestAxis = 0;
  for (let axis = 0; axis < 3; axis += 1) {
    const pos = large.aabbMax[axis]! - small.aabbMin[axis]!;
    const neg = large.aabbMin[axis]! - small.aabbMax[axis]!;
    const shift = Math.abs(pos) <= Math.abs(neg) ? pos : neg;
    const mag = Math.abs(shift);
    if (mag < bestMag) {
      bestMag = mag;
      bestAxis = axis;
      bestShift = mag < 0.01 ? 0.05 : shift;
    }
  }
  const delta: [number, number, number] = [0, 0, 0];
  delta[bestAxis] = round2(bestShift);
  return `${small.nodeId}|${delta.join(',')}|${large.nodeId}`;
};

const refOverlap = (
  obbs: readonly AuditObb[],
  boneParents?: ReadonlyMap<string, string | null>,
): { readonly penalty: number; readonly firstSig?: string } => {
  const totalVol = obbs.reduce((s, o) => s + (o.isPlane ? 0 : o.volume), 0);
  const structural = obbs.filter(
    (o) => !(!o.isPlane && totalVol > 0 && o.volume < 0.0018 * totalVol),
  );
  const used = structural.length > 0 ? structural : obbs;
  const cubes = used.filter((o) => !o.isPlane && o.opaque);
  let severeCount = 0;
  let firstSig: string | undefined;
  for (let i = 0; i < cubes.length; i += 1) {
    for (let j = i + 1; j < cubes.length; j += 1) {
      if (!refOverlapPair(cubes[i]!, cubes[j]!, boneParents)) continue;
      severeCount += 1;
      firstSig ??= refFirstFixTarget(cubes[i]!, cubes[j]!);
    }
  }
  const penalty = Math.min(1, ramp(severeCount, 0, 2.5) * 0.65);
  return { penalty, ...(firstSig ? { firstSig } : {}) };
};

const fixSignature = (
  fix: ReturnType<typeof analyzeAnatomy>['overlapSuggestedFix'],
): string | undefined => {
  if (!fix || !fix.delta) return undefined;
  assert.match(fix.hint, /severe cube overlap/);
  const match = /with "([^"]+)"\.$/.exec(fix.hint);
  return `${fix.target}|${fix.delta.join(',')}|${match?.[1] ?? ''}`;
};

// 1. Explicit boundary cases: out-of-X-order first-fix, equal-height burial tie-break, margin
const boneParents = new Map<string, string | null>([
  ['root', null],
  ['child', 'root'],
]);
const boundaryObbs: AuditObb[] = [
  // Index 0 & 1 are at X = 50 (last in X-order, FIRST in original order -> must win firstFix!)
  makeObb('late_x_a', 50, 0, 0, 1.0, 1.0, 1.0),
  makeObb('late_x_b', 50.2, 0, 0, 1.0, 1.0, 1.0),
  // Index 2 & 3 are at X = 0 (first in X-order, later in original order)
  makeObb('early_x_a', 0, 0, 0, 1.0, 1.0, 1.0),
  makeObb('early_x_b', 0.2, 0, 0, 1.0, 1.0, 1.0),
  // Burial tie-break: two outer boxes with identical aabbMax[1] enclosing inner_buried
  makeObb('outer_first', 20, 0, 0, 2.0, 2.0, 2.0),
  makeObb('outer_second', 20, 0, 0, 2.5, 2.0, 2.5),
  makeObb('inner_buried', 20, 0, 0, 0.5, 0.5, 0.5),
  // Non-opaque outer must not bury
  makeObb('glass_outer', 30, 0, 0, 2.0, 2.0, 2.0, { opaque: false }),
  makeObb('inside_glass', 30, 0, 0, 0.5, 0.5, 0.5),
  // Plane inside opaque solid must not count as buried
  makeObb('plane_inside', 20, 0, 0, 0.4, 0.4, 0.05, { isPlane: true, opaque: false }),
  // Touching at exact 0.15 margin vs just outside 0.16
  makeObb('margin_base', 40, 0, 0, 1.0, 1.0, 1.0),
  makeObb('margin_in', 42.14, 0, 0, 1.0, 1.0, 1.0),
  makeObb('margin_out', 44.31, 0, 0, 1.0, 1.0, 1.0),
  // Direct parent-child socket (50% overlap allowed under 72% policy)
  makeObb('sock_parent', 60, 0, 0, 1.0, 1.0, 1.0, { parentId: 'root' }),
  makeObb('sock_child', 60.8, 0, 0, 0.8, 0.8, 0.8, { parentId: 'child' }),
];

const boundaryScene = makeScene(boundaryObbs, boneParents);
const boundaryAnatomy = analyzeAnatomy(boundaryScene);
const boundaryRefOverlap = refOverlap(boundaryObbs, boneParents);
assert.equal(boundaryAnatomy.overlapPenalty, boundaryRefOverlap.penalty);
assert.equal(fixSignature(boundaryAnatomy.overlapSuggestedFix), boundaryRefOverlap.firstSig);
assert.equal(boundaryAnatomy.overlapSuggestedFix?.target, 'late_x_a');
assert.deepEqual(
  findFloatingComponents(boundaryScene.broadPhase, 0.15),
  refFloating(boundaryObbs, 0.15),
);
assert.deepEqual(findBuriedCubes(boundaryScene.broadPhase), refBuried(boundaryObbs));
assert.equal(
  findEnclosingOpaqueSolid(boundaryObbs[6]!, boundaryScene.broadPhase)?.nodeId,
  'outer_first',
);

// 2. Deterministic pseudo-random fuzz parity across overlap, burial, and connectivity
let seed = 0x2468ace1;
const nextRand = (): number => {
  seed = (seed * 1664525 + 1013904223) >>> 0;
  return seed / 0xffffffff;
};

for (let trial = 0; trial < 30; trial += 1) {
  const obbs: AuditObb[] = [];
  for (let i = 0; i < 36; i += 1) {
    const axisShift = trial % 3;
    const spreadX = axisShift === 0 ? 24 : 6;
    const spreadY = axisShift === 1 ? 24 : 6;
    const spreadZ = axisShift === 2 ? 24 : 6;
    obbs.push(
      makeObb(
        `b_${i}`,
        (nextRand() - 0.5) * spreadX,
        (nextRand() - 0.5) * spreadY,
        (nextRand() - 0.5) * spreadZ,
        0.3 + nextRand() * 1.4,
        0.3 + nextRand() * 1.4,
        0.3 + nextRand() * 1.4,
        {
          angled: i % 5 === 0,
          opaque: i % 7 !== 0,
          isPlane: i % 11 === 0,
          parentId: i % 3 === 0 ? 'root' : i % 3 === 1 ? 'child' : null,
        },
      ),
    );
  }
  const scene = makeScene(obbs, boneParents);
  assert.deepEqual(findFloatingComponents(scene.broadPhase, 0.15), refFloating(obbs, 0.15));
  assert.deepEqual(findFloatingComponents(scene.broadPhase, 0.0), refFloating(obbs, 0.0));
  assert.deepEqual(findBuriedCubes(scene.broadPhase), refBuried(obbs));
  for (const inner of obbs) {
    assert.equal(
      findEnclosingOpaqueSolid(inner, scene.broadPhase)?.nodeId,
      refEnclosing(inner, obbs)?.nodeId,
    );
  }
  const anatomy = analyzeAnatomy(scene);
  const expected = refOverlap(obbs, boneParents);
  assert.equal(anatomy.overlapPenalty, expected.penalty);
  assert.equal(fixSignature(anatomy.overlapSuggestedFix), expected.firstSig);
}

const observeReads = <T extends object>(object: T, onRead: (key: string | symbol) => void): T =>
  new Proxy(object, {
    get(target, key) {
      onRead(key);
      return Reflect.get(target, key, target);
    },
  });

const checkLocalScans = (axis: 0 | 1 | 2, count: number, withOutlier: boolean): void => {
  const at = (id: string, offset: number, half: number): AuditObb => {
    const pos: [number, number, number] = [0, 0, 0];
    pos[axis] = offset;
    return makeObb(id, ...pos, half, half, half);
  };
  const separated = Array.from({ length: count }, (_, i) => at(`part_${i}`, i * 10, 1));
  separated.push(at('buried_local', 500, 0.4), at('overlap_local', 1000.3, 0.9));
  if (withOutlier) {
    // A distant outlier dominates center variance on an axis with a dense projected row.
    const pos: [number, number, number] = [0, 0, 0];
    pos[(axis + 1) % 3] = 100_000;
    separated.push(makeObb('outlier', ...pos, 1, 1, 1));
  }

  const index = buildObbBroadPhase(separated);
  let comparisons = 0;
  // Count indexed endpoint reads, including rejecting comparisons, not just accepted callbacks.
  const countComparison = (key: string | symbol): void => {
    if (typeof key === 'string' && /^\d+$/.test(key)) comparisons += 1;
  };
  const usedAxes = new Set<number>();
  const instrument = (projection: ObbBroadPhase['projections'][number]) => ({
    ...projection,
    order: observeReads(projection.order, () => usedAxes.add(projection.sweepAxis)),
    sortedMin: observeReads(projection.sortedMin, countComparison),
    maxByStart: observeReads(projection.maxByStart, countComparison),
    sortedEnds: observeReads(projection.sortedEnds, countComparison),
    prefixMax: observeReads(projection.prefixMax, countComparison),
  });
  const [x, y, z] = index.projections;
  const measured: ObbBroadPhase = {
    obbs: separated,
    projections: [instrument(x), instrument(y), instrument(z)],
  };
  for (const margin of [0.02, 0.1, 0.15]) {
    comparisons = 0;
    usedAxes.clear();
    let pairVisits = 0;
    forEachCandidatePair(measured, margin, () => (pairVisits += 1));
    // Include all three linear score passes and the local pair sweep.
    assert.ok(
      comparisons < 15 * separated.length,
      `axis ${axis}, count ${count}, margin ${margin}: pair sweep made ${comparisons} endpoint reads`,
    );
    assert.equal(pairVisits, 2);
    assert.deepEqual([...usedAxes], [axis]);
  }
  comparisons = 0;
  for (const [i, obb] of separated.entries()) {
    let boxVisits = 0;
    forEachBoxCandidate(measured, obb.aabbMin, obb.aabbMax, 0.1, () => (boxVisits += 1));
    assert.equal(boxVisits, [50, 100, count, count + 1].includes(i) ? 2 : 1);
  }
  // Six binary searches per query plus the actual local scan.
  assert.ok(
    comparisons <= separated.length * (6 * Math.ceil(Math.log2(separated.length + 1)) + 3),
    `axis ${axis}, count ${count}: box queries made ${comparisons} endpoint reads`,
  );
  // Instrument narrow-phase reads on OBB center/corners after index build
  let narrowReads = 0;
  const instrumented = separated.map((obb) =>
    observeReads(obb, (key) => {
      if (key === 'center' || key === 'corners') narrowReads += 1;
    }),
  );
  const instScene = { ...makeScene(instrumented), broadPhase: { ...index, obbs: instrumented } };
  narrowReads = 0;
  const instAnatomy = analyzeAnatomy(instScene);
  const instBuried = findBuriedCubes(instScene.broadPhase);
  const instFloating = findFloatingComponents(instScene.broadPhase, 0.15);
  assert.ok(instAnatomy.overlapPenalty > 0);
  assert.deepEqual(instBuried, ['buried_local']);
  assert.equal(instFloating.length, count + Number(withOutlier));
  assert.ok(
    narrowReads < 500,
    `axis ${axis}, count ${count}: expected local narrow-phase reads, got ${narrowReads}`,
  );
};

// 3. Pure-axis fixtures and mixed-axis/outlier scenes at increasing sizes.
for (const axis of [0, 1, 2] as const) {
  checkLocalScans(axis, 200, false);
  for (const count of [200, 400]) checkLocalScans(axis, count, true);
}

// 4. OBB connectivity sweep-and-prune parity, tie-breaking, fuzz, and 2,020-part scaling.
const testConnectivitySweepAndPrune = (): void => {
  const mkBox = (
    nodeId: string,
    cx: number,
    cy: number,
    cz: number,
    hx: number,
    hy: number,
    hz: number,
    angled = false,
  ): AuditObb => {
    const ax = angled ? ([Math.SQRT1_2, Math.SQRT1_2, 0] as const) : ([1, 0, 0] as const);
    const ay = angled ? ([-Math.SQRT1_2, Math.SQRT1_2, 0] as const) : ([0, 1, 0] as const);
    const rx = Math.abs(ax[0]) * hx + Math.abs(ay[0]) * hy;
    const ry = Math.abs(ax[1]) * hx + Math.abs(ay[1]) * hy;
    return {
      nodeId,
      parentId: null,
      center: [cx, cy, cz],
      half: [hx, hy, hz],
      ax,
      ay,
      az: [0, 0, 1],
      corners: [],
      aabbMin: [cx - rx, cy - ry, cz - hz],
      aabbMax: [cx + rx, cy + ry, cz + hz],
      volume: hx * hy * hz * 8,
      angled,
      isPlane: false,
      solidPlane: false,
      opaque: true,
    };
  };
  const refFloating = (obbs: readonly AuditObb[], margin = 0.15): readonly string[] => {
    if (obbs.length <= 1) return [];
    const visited = new Uint8Array(obbs.length);
    const components: number[][] = [];
    for (let i = 0; i < obbs.length; i += 1) {
      if (visited[i] !== 0) continue;
      const queue = [i];
      const comp: number[] = [];
      visited[i] = 1;
      while (queue.length > 0) {
        const cur = queue.pop()!;
        comp.push(cur);
        for (let next = 0; next < obbs.length; next += 1) {
          if (visited[next] === 0 && obbsTouchWithin(obbs[cur]!, obbs[next]!, margin)) {
            visited[next] = 1;
            queue.push(next);
          }
        }
      }
      components.push(comp);
    }
    if (components.length <= 1) return [];
    let mainIndex = 0;
    let maxVolume = -1;
    for (let i = 0; i < components.length; i += 1) {
      const vol = components[i]!.reduce((sum, idx) => sum + obbs[idx]!.volume, 0);
      if (vol > maxVolume) {
        maxVolume = vol;
        mainIndex = i;
      }
    }
    const floating: string[] = [];
    for (let i = 0; i < components.length; i += 1) {
      if (i !== mainIndex) for (const idx of components[i]!) floating.push(obbs[idx]!.nodeId);
    }
    return floating.sort(compareText);
  };
  const mixedScene: AuditObb[] = [
    mkBox('right_leaf', 9.0, 0, 0, 1, 1, 1),
    mkBox('left_anchor', 1.0, 0, 0, 1, 1, 1),
    mkBox('wide_bridge', 5.0, 0, 0, 5.0, 0.5, 0.5),
    mkBox('mid_detached_y', 5.0, 4.0, 0, 1, 1, 1),
    mkBox('angled_touch', 1.5, 1.5, 0, 1, 0.5, 0.5, true),
    mkBox('floater_b', 20.0, 0, 0, 1, 1, 1),
    mkBox('floater_a', 21.8, 0, 0, 1, 1, 1),
  ];
  const mixedIdx = buildObbBroadPhase(mixedScene);
  assert.deepEqual(findFloatingComponents(mixedIdx, 0.15), refFloating(mixedScene, 0.15));
  assert.deepEqual(findFloatingComponents(mixedIdx, 0.0), refFloating(mixedScene, 0.0));
  const tiedScene = [
    mkBox('comp_first', 0, 0, 0, 1, 1, 1),
    mkBox('comp_second', 10, 0, 0, 1, 1, 1),
  ];
  assert.deepEqual(
    findFloatingComponents(buildObbBroadPhase(tiedScene), 0.15),
    refFloating(tiedScene, 0.15),
  );

  let s = 0x13579bdf;
  const rand = (): number => {
    s = (s * 1664525 + 1013904223) >>> 0;
    return s / 0xffffffff;
  };
  for (let trial = 0; trial < 25; trial += 1) {
    const obbs: AuditObb[] = [];
    for (let i = 0; i < 40; i += 1) {
      obbs.push(
        mkBox(
          `n_${i}`,
          (rand() - 0.5) * 30,
          (rand() - 0.5) * 10,
          (rand() - 0.5) * 10,
          0.4 + rand() * 1.4,
          0.4 + rand() * 1.4,
          0.4 + rand() * 1.4,
          i % 4 === 0,
        ),
      );
    }
    assert.deepEqual(
      findFloatingComponents(buildObbBroadPhase(obbs), 0.15),
      refFloating(obbs, 0.15),
    );
  }
  const largeScene: AuditObb[] = [];
  for (let i = 1999; i >= 0; i -= 1)
    largeScene.push(mkBox(`main_${i}`, i * 1.8, (i % 5) * 0.1, 0, 1, 1, 1));
  for (let i = 0; i < 20; i += 1)
    largeScene.push(mkBox(`island_${i}`, 5000 + i * 5, 0, 0, 0.5, 0.5, 0.5));
  const t0 = performance.now();
  const largeFloating = findFloatingComponents(buildObbBroadPhase(largeScene), 0.15);
  const elapsedMs = performance.now() - t0;
  assert.equal(largeFloating.length, 20);
  assert.equal(largeFloating[0], 'island_0');
  assert.equal(largeFloating[19], 'island_9');
  assert.ok(elapsedMs < 2000, `Expected sweep-and-prune on 2020 OBBs < 2000ms, got ${elapsedMs}ms`);
};

testConnectivitySweepAndPrune();
console.log('Model audit broad-phase parity, OBB connectivity and O(local) scaling ok');
