import { clamp } from '@ashfox/internal-contracts';
import type { WorldCaveSpec } from '../../project/world/contract';
import type {
  WorldCaveOpening,
  WorldCavePortal,
  WorldCaveSegment,
  WorldSubterraneanSocket,
} from './contract';
import { sampleGridBilinear } from './noise';
import { clampOverburdenAndWater } from './subExtras';

const catmullScalar = (p0: number, p1: number, p2: number, p3: number, t: number): number => {
  const t2 = t * t;
  const t3 = t2 * t;
  return (
    0.5 *
    (2 * p1 +
      (-p0 + p2) * t +
      (2 * p0 - 5 * p1 + 4 * p2 - p3) * t2 +
      (-p0 + 3 * p1 - 3 * p2 + p3) * t3)
  );
};

/** Evaluates a smooth 3D Catmull-Rom spline through control points every ~1m. */
export const sampleCatmullRom3d = (
  controls: readonly (readonly [number, number, number])[],
  stepM = 1.0,
): readonly (readonly [number, number, number])[] => {
  if (controls.length <= 1) return [...controls];
  const out: (readonly [number, number, number])[] = [];
  for (let i = 0; i < controls.length - 1; i += 1) {
    const c0 = controls[Math.max(0, i - 1)]!;
    const c1 = controls[i]!;
    const c2 = controls[i + 1]!;
    const c3 = controls[Math.min(controls.length - 1, i + 2)]!;
    const len = Math.hypot(c2[0] - c1[0], c2[1] - c1[1], c2[2] - c1[2]);
    const steps = Math.max(1, Math.ceil(len / stepM));
    const startK = i === 0 ? 0 : 1;
    for (let k = startK; k <= steps; k += 1) {
      const t = k / steps;
      out.push([
        catmullScalar(c0[0], c1[0], c2[0], c3[0], t),
        catmullScalar(c0[1], c1[1], c2[1], c3[1], t),
        catmullScalar(c0[2], c1[2], c2[2], c3[2], t),
      ]);
    }
  }
  return out;
};

export const clampCavePt = (
  pt: readonly [number, number, number],
  size: number,
): readonly [number, number, number] => {
  const h = size * 0.5 - 1;
  return [clamp(pt[0], -h, h), pt[1], clamp(pt[2], -h, h)];
};

export const dockToSocket = (
  pt: readonly [number, number, number],
  hasY: boolean,
  heights: Float32Array,
  gridSize: number,
  size: number,
  sockets: readonly WorldSubterraneanSocket[],
): { readonly pos: readonly [number, number, number]; readonly socketId?: string } => {
  for (const sk of sockets) {
    if (Math.hypot(pt[0] - sk.position[0], pt[2] - sk.position[2]) <= 6.0) {
      return {
        pos: [sk.position[0], hasY ? pt[1] : sk.position[1], sk.position[2]],
        socketId: `${sk.placementAlias}.${sk.id}`,
      };
    }
  }
  const h = sampleGridBilinear(heights, gridSize, size, pt[0], pt[2]);
  return { pos: [pt[0], hasY ? pt[1] : h - 0.5, pt[2]] };
};

export const buildCavePortals = (
  spec: WorldCaveSpec,
  entPos: readonly [number, number, number],
  entSock: string | undefined,
  exitPos: readonly [number, number, number] | undefined,
  exitSock: string | undefined,
  firstTarget: readonly [number, number, number],
  lastPrev: readonly [number, number, number],
  crownH: number,
): { readonly portals: WorldCavePortal[]; readonly dir: readonly [number, number] } => {
  const edx = firstTarget[0] - entPos[0];
  const edz = firstTarget[2] - entPos[2];
  const eLen = Math.hypot(edx, edz) || 1;
  const dir: readonly [number, number] = [edx / eLen, edz / eLen];
  const portals: WorldCavePortal[] = [
    {
      id: `${spec.name}:entrance`,
      kind: 'entrance',
      position: entPos,
      outwardDir: [-dir[0], -dir[1]],
      radius: spec.radius,
      height: crownH,
      ...(entSock ? { dockedSocketId: entSock } : {}),
    },
  ];
  if (exitPos) {
    const xdx = exitPos[0] - lastPrev[0];
    const xdz = exitPos[2] - lastPrev[2];
    const xLen = Math.hypot(xdx, xdz) || 1;
    portals.push({
      id: `${spec.name}:exit`,
      kind: 'exit',
      position: exitPos,
      outwardDir: [xdx / xLen, xdz / xLen],
      radius: spec.radius,
      height: crownH,
      ...(exitSock ? { dockedSocketId: exitSock } : {}),
    });
  }
  return { portals, dir };
};

const pushBranchExitPortal = (
  spec: WorldCaveSpec,
  br: WorldCaveSpec['branches'][number],
  ex: { readonly pos: readonly [number, number, number]; readonly socketId?: string },
  prev: readonly [number, number, number],
  bRadius: number,
  bHeight: number,
  portals: WorldCavePortal[],
  openings: WorldCaveOpening[],
): void => {
  const d = Math.hypot(ex.pos[0] - prev[0], ex.pos[2] - prev[2]) || 1;
  portals.push({
    id: `${spec.name}:${br.id}:exit`,
    kind: 'branch_exit',
    position: ex.pos,
    outwardDir: [(ex.pos[0] - prev[0]) / d, (ex.pos[2] - prev[2]) / d],
    radius: bRadius,
    height: bHeight,
    ...(ex.socketId ? { dockedSocketId: ex.socketId } : {}),
  });
  openings.push({ position: ex.pos, radius: bRadius, kind: 'portal' });
};

const appendBranchSpanSegments = (
  spec: WorldCaveSpec,
  brId: string,
  bRadius: number,
  bHeight: number,
  sampled: readonly (readonly [number, number, number])[],
  heights: Float32Array,
  gridSize: number,
  size: number,
  portals: readonly WorldCavePortal[],
  openings: readonly WorldCaveOpening[],
  segments: WorldCaveSegment[],
): void => {
  for (let i = 0; i < sampled.length; i += 1) {
    const p = clampCavePt(sampled[i]!, size);
    const [fl, cl] = clampOverburdenAndWater(
      p[1],
      p[1] + bHeight,
      p[0],
      p[2],
      heights,
      gridSize,
      size,
      portals,
      openings,
    );
    segments.push({
      center: [p[0], fl, p[2]],
      radius: bRadius,
      height: cl - fl,
      floorY: fl,
      ceilingY: cl,
      profile: spec.profile,
      breakBefore: i === 0,
      branchId: brId,
      ...(spec.waterLevel !== undefined ? { waterLevel: Math.min(spec.waterLevel, cl - 1.5) } : {}),
    });
  }
};

/** Compiles segments and optional exit portal for one subterranean cave branch. */
export const compileBranchSegments = (
  spec: WorldCaveSpec,
  br: WorldCaveSpec['branches'][number],
  crownH: number,
  heights: Float32Array,
  gridSize: number,
  size: number,
  sockets: readonly WorldSubterraneanSocket[],
  portals: WorldCavePortal[],
  openings: WorldCaveOpening[],
  segments: WorldCaveSegment[],
): void => {
  const fromY = br.fromHasY
    ? br.from[1]
    : sampleGridBilinear(heights, gridSize, size, br.from[0], br.from[2]) - 4.0;
  const fromPt: readonly [number, number, number] = [br.from[0], fromY, br.from[2]];
  const bRadius = br.radius ?? Math.max(2.2, spec.radius * 0.78);
  const bHeight = br.height ?? Math.max(3.0, crownH * 0.85);
  const ex = br.exit
    ? dockToSocket(br.exit, br.exitHasY, heights, gridSize, size, sockets)
    : undefined;
  const ctrls = [
    fromPt,
    ...br.path.map((p, idx) =>
      p.hasY ? p.pos : ([p.pos[0], fromY - idx * 0.5, p.pos[2]] as const),
    ),
    ...(ex ? [ex.pos] : []),
  ];
  if (ex) {
    pushBranchExitPortal(
      spec,
      br,
      ex,
      ctrls[ctrls.length - 2] ?? fromPt,
      bRadius,
      bHeight,
      portals,
      openings,
    );
  }
  const sampled = sampleCatmullRom3d(ctrls, 1.0);
  appendBranchSpanSegments(
    spec,
    br.id,
    bRadius,
    bHeight,
    sampled,
    heights,
    gridSize,
    size,
    portals,
    openings,
    segments,
  );
};
