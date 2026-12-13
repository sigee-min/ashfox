import type { CivilRegime } from '../contract';
import { isPointInPlacement } from '../footprint';
import {
  hash2d,
  type GateAnchor,
  type PlannedPlacementEntry,
  type StreetEdge,
  type StreetNode,
  type VillageTerrainEnv,
  type Xz,
} from './contract';
import { CIVIL_REGIME_PROFILES, surfaceIndexOf } from './regime';
import { streetLevels } from './plazaGrade';
import { makeNode, makeStreetEdge, type ExplicitBuildingDisc } from './streetContext';
import { findGateDetourElbow } from './streetDetour';
import { isSegmentDry, traceStreet, type StreetBasis } from './streetTrace';

export interface StreetPlanCtx {
  readonly env: VillageTerrainEnv;
  readonly center: Xz;
  readonly plazaRadius: number;
  readonly baseElev: number;
  readonly regime: CivilRegime;
  readonly gradeAt: (at: Xz) => number;
  /** Reach of the built streets: the authored radius less a verge. */
  readonly reach: number;
  readonly basis: StreetBasis;
  readonly blockers: readonly ExplicitBuildingDisc[];
  /** Buildings already standing; side streets laid later bend around them. */
  readonly entries: readonly PlannedPlacementEntry[];
  readonly nodes: StreetNode[];
  readonly edges: StreetEdge[];
}

const AVENUE_W = 4.5;
/** Widest a medieval main street runs between its houses, whatever road it carries on from. */
const MAX_MAIN_STREET_W = 5;
const LANE_W = 3;
/** Two facing rows of houses with yards fit between streets this far apart. */
const STREET_SPACING_M = 24;

/** Lane half width plus a doorstep, so a lane can slip between two lots. */
const STREET_CLEAR_M = 2.8;

const isGroundTaken =
  (ctx: StreetPlanCtx, blockers: readonly ExplicitBuildingDisc[] = ctx.blockers) =>
  ([x, z]: Xz): boolean =>
    blockers.some((b) => Math.hypot(x - b.x, z - b.z) < b.r + 2) ||
    ctx.entries.some((e) => isPointInPlacement(e.placement, x, z, STREET_CLEAR_M));

const sameDir = (a: Xz, b: Xz): boolean => a[0] === b[0] && a[1] === b[1];
const flip = (d: Xz): Xz => [-d[0], -d[1]];

export const avenueSurface = (ctx: StreetPlanCtx): number =>
  surfaceIndexOf(CIVIL_REGIME_PROFILES[ctx.regime].avenueSurface);
export const laneSurface = (ctx: StreetPlanCtx): number =>
  surfaceIndexOf(CIVIL_REGIME_PROFILES[ctx.regime].streetSurface);

/** Seeded bow of a street leaving `at` toward `dir`: which way it bends and how far. */
const bowOf = (ctx: StreetPlanCtx, at: Xz, dir: Xz, length: number): number => {
  if (ctx.regime === 'modern_urban') return 0;
  const h = hash2d(at[0] + dir[0] * 7, at[1] + dir[1] * 7, 811);
  const size = Math.min(6, length * (0.08 + h * 0.08));
  return hash2d(at[0] - dir[1] * 5, at[1] + dir[0] * 5, 977) < 0.5 ? -size : size;
};

const JOIN_M = 2.5;

/** Level a new street meets at `at`: the street it branches from, else the settlement's grade. */
const junctionLevel = (ctx: StreetPlanCtx, at: Xz): number => {
  const nodes = new Map(ctx.nodes.map((n) => [n.id, n]));
  let [best, level] = [JOIN_M, ctx.gradeAt(at)];
  for (const s of ctx.edges.flatMap((e) => streetLevels(e, nodes))) {
    const d = Math.hypot(s.at[0] - at[0], s.at[1] - at[1]);
    if (d < best) [best, level] = [d, s.y];
  }
  return level;
};

export const addJunction = (ctx: StreetPlanCtx, id: string, pos: Xz): StreetNode => {
  const node = makeNode(id, pos, junctionLevel(ctx, pos), 'junction');
  ctx.nodes.push(node);
  return node;
};

const pushStreet = (
  ctx: StreetPlanCtx,
  id: string,
  path: readonly Xz[],
  rank: StreetEdge['rank'],
  width: number,
  surface: number,
  start: StreetNode,
): void => {
  const end = addJunction(ctx, `${id}_end`, path[path.length - 1]!);
  ctx.edges.push(
    makeStreetEdge(ctx.env, id, start.id, end.id, rank, width, path, surface, {
      startElev: start.elevation,
      endElev: end.elevation,
      allowStepped: CIVIL_REGIME_PROFILES[ctx.regime].allowStaircasesOnMainStreets,
    }),
  );
};

const gatePath = (ctx: StreetPlanCtx, gate: GateAnchor, bend: boolean): readonly Xz[] | null => {
  const length = Math.hypot(gate.pos[0] - ctx.center[0], gate.pos[1] - ctx.center[1]);
  const onAxis = gate.pos[0] === ctx.center[0] || gate.pos[1] === ctx.center[1];
  const blockers = ctx.blockers.filter(
    (b) =>
      Math.hypot(ctx.center[0] - b.x, ctx.center[1] - b.z) > b.r + 2 &&
      Math.hypot(gate.pos[0] - b.x, gate.pos[1] - b.z) > b.r + 2,
  );
  const traced = onAxis
    ? traceStreet({
        env: ctx.env,
        gradeAt: ctx.gradeAt,
        from: ctx.center,
        dir: gate.dir,
        length,
        bow: bend ? bowOf(ctx, ctx.center, gate.dir, length) : 0,
        isTaken: isGroundTaken(ctx, blockers),
        fixedEnd: true,
      })
    : null;
  if (traced) return traced;
  const elbow = findGateDetourElbow(ctx.blockers, ctx.center, gate.pos);
  const path = elbow ? [ctx.center, elbow, gate.pos] : [ctx.center, gate.pos];
  const dry = path.every((p, i) => i === 0 || isSegmentDry(ctx.env, path[i - 1]!, p));
  return dry || !gate.roadName.startsWith('main_') ? path : null;
};

const mainStreetWidth = (ctx: StreetPlanCtx, gate: GateAnchor): number => {
  const width = Math.max(AVENUE_W, gate.roadWidth);
  return ctx.regime === 'modern_urban' ? width : Math.min(MAX_MAIN_STREET_W, width);
};

/** Connects the plaza to each gate along an avenue that bends with the ground. */
export const addGateAvenues = (
  ctx: StreetPlanCtx,
  gates: readonly GateAnchor[],
  bend: boolean,
): void => {
  for (const gate of gates) {
    const path = gatePath(ctx, gate, bend);
    if (!path) continue;
    ctx.edges.push(
      makeStreetEdge(
        ctx.env,
        `gate_ave_${gate.id}`,
        'plaza',
        gate.id,
        'avenue',
        mainStreetWidth(ctx, gate),
        path,
        avenueSurface(ctx),
        {
          allowStepped: CIVIL_REGIME_PROFILES[ctx.regime].allowStaircasesOnMainStreets,
          startElev: ctx.baseElev,
          endElev: gate.y,
        },
      ),
    );
  }
};

/** Runs a main street out of the plaza unless a gate avenue already leaves that way. */
const addPlazaArm = (ctx: StreetPlanCtx, gates: readonly GateAnchor[], dir: Xz): void => {
  const gate = gates.find((g) => sameDir(g.dir, dir));
  if (gate && ctx.edges.some((e) => e.toId === gate.id)) return;
  const length = ctx.reach;
  const path = traceStreet({
    env: ctx.env,
    gradeAt: ctx.gradeAt,
    from: ctx.center,
    dir,
    length,
    bow: bowOf(ctx, ctx.center, dir, length),
    isTaken: isGroundTaken(ctx),
    fixedEnd: false,
  });
  if (!path) return;
  const id = `arm_${dir[0]}_${dir[1]}`;
  pushStreet(ctx, id, path, 'avenue', AVENUE_W, avenueSurface(ctx), ctx.nodes[0]!);
};

const chordLength = (ctx: StreetPlanCtx, from: Xz, dir: Xz): number => {
  let len = 0;
  while (
    Math.hypot(
      from[0] + dir[0] * (len + 1) - ctx.center[0],
      from[1] + dir[1] * (len + 1) - ctx.center[1],
    ) <= ctx.reach
  ) {
    len += 1;
  }
  return len;
};

// A sample belongs to one trunk. Reuse the node when the other side opens too.
const branchOrigin = (
  ctx: StreetPlanCtx,
  trunk: StreetEdge,
  sample: number,
  origins: Map<string, StreetNode>,
): StreetNode => {
  if (sample === 0 || sample === trunk.points.length - 1) {
    const id = sample === 0 ? trunk.fromId : trunk.toId;
    return origins.get(id)!;
  }
  const pos = trunk.points[sample]!;
  const id = `join_${trunk.id}_${sample}`;
  const existing = origins.get(id);
  if (existing) return existing;
  const node: StreetNode = {
    ...makeNode(id, pos, junctionLevel(ctx, pos), 'junction'),
    kind: 'attachment',
    trunk,
    sample,
  };
  origins.set(id, node);
  ctx.nodes.push(node);
  return node;
};

const tryBranch = (
  ctx: StreetPlanCtx,
  trunk: StreetEdge,
  sample: number,
  dir: Xz,
  origins: Map<string, StreetNode>,
): boolean => {
  const at = trunk.points[sample]!;
  const length = chordLength(ctx, at, dir) - 2;
  if (length < 14) return false;
  const path = traceStreet({
    env: ctx.env,
    gradeAt: ctx.gradeAt,
    from: at,
    dir,
    length,
    bow: bowOf(ctx, at, dir, length),
    isTaken: isGroundTaken(ctx),
    fixedEnd: false,
    avoid: ctx.edges.filter((e) => e !== trunk),
    avoidM: STREET_SPACING_M * 0.55,
  });
  if (!path) return false;
  const end = path[path.length - 1]!;
  if (Math.hypot(end[0] - at[0], end[1] - at[1]) < 14) return false;
  pushStreet(
    ctx,
    `lane_${trunk.id}_${at[0]}_${at[1]}_${dir[0]}_${dir[1]}`,
    path,
    'secondary',
    LANE_W,
    laneSurface(ctx),
    branchOrigin(ctx, trunk, sample, origins),
  );
  return true;
};

/** Side lanes open wherever the buildings already standing leave a gap. */
const SLOT_STEP_M = 3;

const junctionSlots = (
  ctx: StreetPlanCtx,
): readonly {
  readonly trunk: StreetEdge;
  readonly at: Xz;
  readonly sample: number;
  readonly dir: Xz;
  readonly s: number;
}[] =>
  ctx.edges.flatMap((trunk) => {
    const [a, b] = [trunk.points[0]!, trunk.points[trunk.points.length - 1]!];
    const alongX = Math.abs(b[0] - a[0]) >= Math.abs(b[1] - a[1]);
    const dirs: readonly Xz[] = alongX
      ? [
          [0, 1],
          [0, -1],
        ]
      : [
          [1, 0],
          [-1, 0],
        ];
    const first = ctx.plazaRadius + 6;
    const out: { trunk: StreetEdge; at: Xz; sample: number; dir: Xz; s: number }[] = [];
    for (let s = first; s < ctx.reach - 6; s += SLOT_STEP_M) {
      const sample = trunk.points.findIndex(
        (p) => Math.hypot(p[0] - ctx.center[0], p[1] - ctx.center[1]) >= s,
      );
      if (sample >= 0)
        dirs.forEach((dir) => out.push({ trunk, at: trunk.points[sample]!, sample, dir, s }));
    }
    return out;
  });

/** Adds side lanes off the main streets, nearest the plaza first, up to the tier's density. */
export const addBranchLanes = (ctx: StreetPlanCtx, limit: number): void => {
  const order = (s: { readonly at: Xz; readonly dir: Xz }) =>
    hash2d(s.at[0] + s.dir[0] * 3, s.at[1] + s.dir[1] * 3, 433);
  let added = 0;
  for (let pass = 0; pass < 2; pass += 1) {
    const origins = new Map(ctx.nodes.map((n) => [n.id, n]));
    const slots = [...junctionSlots(ctx)].sort((a, b) => a.s - b.s || order(a) - order(b));
    for (const slot of slots) {
      if (added >= limit) return;
      if (tryBranch(ctx, slot.trunk, slot.sample, slot.dir, origins)) added += 1;
    }
  }
};

/** One street through the plaza, houses strung along both sides. */
export const addMainStreet = (ctx: StreetPlanCtx, gates: readonly GateAnchor[]): void => {
  addPlazaArm(ctx, gates, ctx.basis.forward);
  addPlazaArm(ctx, gates, flip(ctx.basis.forward));
};

/** Two main streets crossing at the plaza. */
export const addCrossroads = (ctx: StreetPlanCtx, gates: readonly GateAnchor[]): void => {
  addMainStreet(ctx, gates);
  addPlazaArm(ctx, gates, ctx.basis.right);
  addPlazaArm(ctx, gates, flip(ctx.basis.right));
};

export const RING_SIDES = 24;

/** Point at `ang` on a square loop with rounded corners, `radius` out along each axis. */
export const roundedSquarePoint = (center: Xz, radius: number, ang: number): Xz => {
  const [c, s] = [Math.cos(ang), Math.sin(ang)];
  const r = radius / (c ** 4 + s ** 4) ** 0.25;
  return [center[0] + c * r, center[1] + s * r];
};

/** Rounded-square loop: long fronts stay near cardinal while the corners and radius wander. */
const ringPoint = (ctx: StreetPlanCtx, radius: number, i: number): Xz => {
  const ang = (i / RING_SIDES) * Math.PI * 2;
  const wander = Math.sin(ang * 2 + hash2d(ctx.center[0], ctx.center[1], 59) * 6) * 0.06;
  return roundedSquarePoint(ctx.center, radius * (1 + wander), ang);
};

/** Widest a rounded-square loop can be before its corners leave the settlement. */
export const RING_CORNER = 2 ** 0.25;

/** Ties the plaza's streets together with a loop; each quarter swings out past what stands there. */
export const addRing = (ctx: StreetPlanCtx): void => {
  const side = RING_SIDES / 4;
  const isTaken = isGroundTaken(ctx);
  for (let q = 0; q < 4; q += 1) {
    const widest = ctx.reach / RING_CORNER / 1.06;
    for (let r = Math.min(widest, ctx.reach * 0.6); r <= widest + 1e-6; r += 1) {
      const path = Array.from({ length: side + 1 }, (_, k) => ringPoint(ctx, r, q * side + k));
      const clear = path.every(
        (p, i) => !isTaken(p) && (i === 0 || isSegmentDry(ctx.env, path[i - 1]!, p)),
      );
      if (!clear) continue;
      pushStreet(
        ctx,
        `ring_${q}`,
        path,
        'ring',
        3.4,
        laneSurface(ctx),
        addJunction(ctx, `ring_${q}_start`, path[0]!),
      );
      break;
    }
  }
};

/** Terrace streets following the contour above and below the plaza, joined by stepped alleys. */
export const addTerraceStreets = (ctx: StreetPlanCtx): void => {
  for (const side of [-1, 1] as const) {
    const climb: Xz = [ctx.basis.right[0] * side, ctx.basis.right[1] * side];
    const path = traceStreet({
      env: ctx.env,
      gradeAt: ctx.gradeAt,
      from: ctx.center,
      dir: climb,
      length: Math.min(ctx.plazaRadius + STREET_SPACING_M * 0.75, ctx.reach * 0.75),
      bow: 2 * side,
      isTaken: isGroundTaken(ctx),
      fixedEnd: false,
    });
    if (!path) continue;
    const alley = `alley_${side > 0 ? 'up' : 'down'}`;
    pushStreet(ctx, alley, path, 'secondary', LANE_W, laneSurface(ctx), ctx.nodes[0]!);
    const trunk = ctx.edges[ctx.edges.length - 1]!;
    const last = trunk.points.length - 1;
    const origins = new Map([[trunk.toId, ctx.nodes[ctx.nodes.length - 1]!]]);
    tryBranch(ctx, trunk, last, ctx.basis.forward, origins);
    tryBranch(ctx, trunk, last, flip(ctx.basis.forward), origins);
  }
};
