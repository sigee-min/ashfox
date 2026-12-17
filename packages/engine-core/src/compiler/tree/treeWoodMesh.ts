import { clamp01 } from '@ashfox/internal-contracts';
import type { Vec3Tuple } from './crownLobes';
import type { TreeHierarchy, TreeLimb, TreeLimbKind, TreeLimbSample } from './treeHierarchy';

export interface TreeWoodQuad {
  readonly p0: Vec3Tuple;
  readonly p1: Vec3Tuple;
  readonly p2: Vec3Tuple;
  readonly p3: Vec3Tuple;
  readonly n0: Vec3Tuple;
  readonly n1: Vec3Tuple;
  readonly n2: Vec3Tuple;
  readonly n3: Vec3Tuple;
  readonly u0: number;
  readonly u1: number;
  readonly v0: number;
  readonly v1: number;
  readonly aoBottom: number;
  readonly aoTop: number;
}

interface TreeWoodEmitOptions {
  readonly lod: 0 | 1 | 2;
  /** True for standalone packed atlas (keeps UVs inside [0, 1]); false for world repeat tiling. */
  readonly unitSquareUv: boolean;
  /** Optional vertical Y clip (structure cutaway). */
  readonly maxY?: number;
  /** Optional base ground Y for subtle ground-collar AO darkening. */
  readonly groundY?: number;
}

const normalize3 = (x: number, y: number, z: number): Vec3Tuple => {
  const len = Math.hypot(x, y, z);
  return len > 1e-6 ? [x / len, y / len, z / len] : [0, 1, 0];
};

const cross3 = (a: Vec3Tuple, b: Vec3Tuple): Vec3Tuple => [
  a[1] * b[2] - a[2] * b[1],
  a[2] * b[0] - a[0] * b[2],
  a[0] * b[1] - a[1] * b[0],
];

const dot3 = (a: Vec3Tuple, b: Vec3Tuple): number => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];

const sidesForLimb = (kind: TreeLimbKind, lod: 0 | 1 | 2): number => {
  if (lod === 2) return 4;
  if (lod === 1) {
    if (kind === 'trunk') return 6;
    if (kind === 'bough' || kind === 'root') return 5;
    return 4;
  }
  if (kind === 'trunk') return 8;
  if (kind === 'bough' || kind === 'root') return 6;
  if (kind === 'branch') return 5;
  return 4;
};

const collectLod2KeptLimbs = (hierarchy: TreeHierarchy): ReadonlySet<number> => {
  const kept = new Set<number>();
  for (const limb of hierarchy.limbs) {
    if (limb.kind === 'trunk' || limb.kind === 'bough') kept.add(limb.id);
  }
  for (const lobe of hierarchy.lobes) {
    let cur: number | null | undefined = lobe.parentLimbId;
    let guard = 0;
    while (cur !== undefined && cur !== null && guard < hierarchy.limbs.length) {
      kept.add(cur);
      cur = hierarchy.limbs[cur]?.parentId ?? null;
      guard += 1;
    }
  }
  return kept;
};

const selectSamplesForLod = (
  samples: readonly TreeLimbSample[],
  lod: 0 | 1 | 2,
): readonly TreeLimbSample[] => {
  if (samples.length <= 2 || lod === 0) return samples;
  if (lod === 2) {
    if (samples.length <= 3) return samples;
    return [samples[0]!, samples[Math.floor(samples.length * 0.5)]!, samples[samples.length - 1]!];
  }
  const out: TreeLimbSample[] = [samples[0]!];
  for (let i = 2; i < samples.length - 1; i += 2) out.push(samples[i]!);
  out.push(samples[samples.length - 1]!);
  return out;
};

interface RingFrame {
  readonly u: Vec3Tuple;
  readonly v: Vec3Tuple;
  readonly t: Vec3Tuple;
}

const initialFrame = (t: Vec3Tuple): RingFrame => {
  const ref: Vec3Tuple = Math.abs(t[1]) < 0.9 ? [0, 1, 0] : [1, 0, 0];
  const u = normalize3(...cross3(ref, t));
  const v = normalize3(...cross3(t, u));
  return { u, v, t };
};

const transportFrame = (prev: RingFrame, nextT: Vec3Tuple): RingFrame => {
  const proj = dot3(prev.u, nextT);
  const ux = prev.u[0] - nextT[0] * proj;
  const uy = prev.u[1] - nextT[1] * proj;
  const uz = prev.u[2] - nextT[2] * proj;
  if (Math.hypot(ux, uy, uz) < 1e-4) return initialFrame(nextT);
  const u = normalize3(ux, uy, uz);
  const v = normalize3(...cross3(nextT, u));
  return { u, v, t: nextT };
};

const sampleTangent = (samples: readonly TreeLimbSample[], idx: number): Vec3Tuple => {
  const prev = samples[Math.max(0, idx - 1)]!.pos;
  const next = samples[Math.min(samples.length - 1, idx + 1)]!.pos;
  return normalize3(next[0] - prev[0], next[1] - prev[1], next[2] - prev[2]);
};

const sampleAo = (limb: TreeLimb, sample: TreeLimbSample, groundY: number): number => {
  const heightAboveGround = sample.pos[1] - groundY;
  const groundDark = 0.78 + 0.22 * clamp01((heightAboveGround + 0.25) / 1.4);
  const collarDark = limb.parentId !== null ? 0.84 + 0.16 * clamp01(sample.t / 0.22) : 1;
  return Math.max(0.62, Math.min(1, groundDark * collarDark));
};

const buildRingVertices = (
  sample: TreeLimbSample,
  frame: RingFrame,
  sides: number,
  slope: number,
): { readonly positions: Vec3Tuple[]; readonly normals: Vec3Tuple[] } => {
  const positions: Vec3Tuple[] = [];
  const normals: Vec3Tuple[] = [];
  const [cx, cy, cz] = sample.pos;
  const r = sample.radius;
  for (let k = 0; k < sides; k += 1) {
    const a = (k / sides) * Math.PI * 2;
    const ca = Math.cos(a);
    const sa = Math.sin(a);
    const rx = frame.u[0] * ca + frame.v[0] * sa;
    const ry = frame.u[1] * ca + frame.v[1] * sa;
    const rz = frame.u[2] * ca + frame.v[2] * sa;
    positions.push([cx + rx * r, cy + ry * r, cz + rz * r]);
    normals.push(
      normalize3(rx + frame.t[0] * slope, ry + frame.t[1] * slope, rz + frame.t[2] * slope),
    );
  }
  return { positions, normals };
};

const emitTipCap = (
  limb: TreeLimb,
  tipSample: TreeLimbSample,
  ring: { readonly positions: Vec3Tuple[]; readonly normals: Vec3Tuple[] },
  tangent: Vec3Tuple,
  ao: number,
  onQuad: (limb: TreeLimb, quad: TreeWoodQuad) => void,
): void => {
  const sides = ring.positions.length;
  const tipPos: Vec3Tuple = [
    tipSample.pos[0] + tangent[0] * tipSample.radius * 0.45,
    tipSample.pos[1] + tangent[1] * tipSample.radius * 0.45,
    tipSample.pos[2] + tangent[2] * tipSample.radius * 0.45,
  ];
  for (let k = 0; k < sides; k += 1) {
    const next = (k + 1) % sides;
    onQuad(limb, {
      p0: ring.positions[k]!,
      p1: ring.positions[next]!,
      p2: tipPos,
      p3: tipPos,
      n0: ring.normals[k]!,
      n1: ring.normals[next]!,
      n2: tangent,
      n3: tangent,
      u0: k / sides,
      u1: (k + 1) / sides,
      v0: 0,
      v1: 0.2,
      aoBottom: ao,
      aoTop: ao,
    });
  }
};

interface RingData {
  readonly positions: Vec3Tuple[];
  readonly normals: Vec3Tuple[];
}

const buildLimbRings = (
  samples: readonly TreeLimbSample[],
  sides: number,
): { readonly rings: readonly RingData[]; readonly arcLens: readonly number[] } => {
  let frame = initialFrame(sampleTangent(samples, 0));
  const rings: RingData[] = [];
  const arcLens: number[] = [0];
  let totalArc = 0;
  for (let i = 0; i < samples.length; i += 1) {
    const tVec = sampleTangent(samples, i);
    if (i > 0) {
      frame = transportFrame(frame, tVec);
      const a = samples[i - 1]!.pos;
      const b = samples[i]!.pos;
      totalArc += Math.hypot(b[0] - a[0], b[1] - a[1], b[2] - a[2]);
      arcLens.push(totalArc);
    }
    const prevS = samples[Math.max(0, i - 1)]!;
    const nextS = samples[Math.min(samples.length - 1, i + 1)]!;
    const span = Math.max(
      0.08,
      Math.hypot(
        nextS.pos[0] - prevS.pos[0],
        nextS.pos[1] - prevS.pos[1],
        nextS.pos[2] - prevS.pos[2],
      ),
    );
    const slope = Math.max(-0.5, Math.min(0.6, (prevS.radius - nextS.radius) / span));
    rings.push(buildRingVertices(samples[i]!, frame, sides, slope));
  }
  return { rings, arcLens };
};

const emitRingPanels = (
  limb: TreeLimb,
  rA: RingData,
  rB: RingData,
  uScale: number,
  v0: number,
  v1: number,
  aoA: number,
  aoB: number,
  onQuad: (limb: TreeLimb, quad: TreeWoodQuad) => void,
): void => {
  const sides = rA.positions.length;
  for (let k = 0; k < sides; k += 1) {
    const next = (k + 1) % sides;
    onQuad(limb, {
      p0: rA.positions[k]!,
      p1: rA.positions[next]!,
      p2: rB.positions[next]!,
      p3: rB.positions[k]!,
      n0: rA.normals[k]!,
      n1: rA.normals[next]!,
      n2: rB.normals[next]!,
      n3: rB.normals[k]!,
      u0: (k / sides) * uScale,
      u1: ((k + 1) / sides) * uScale,
      v0,
      v1,
      aoBottom: aoA,
      aoTop: aoB,
    });
  }
};

const segmentUvRange = (
  arc0: number,
  arc1: number,
  unitSquareUv: boolean,
  vCursor: number,
): readonly [number, number, number] => {
  if (!unitSquareUv) return [arc0, arc1, vCursor];
  const dv = Math.min(1, Math.max(0.05, arc1 - arc0) * 0.85);
  const start = vCursor + dv > 1 ? 0 : vCursor;
  const end = Math.min(1, start + dv);
  return [start, end, end >= 0.99 ? 0 : end];
};

const emitLimbTube = (
  limb: TreeLimb,
  options: TreeWoodEmitOptions,
  onQuad: (limb: TreeLimb, quad: TreeWoodQuad) => void,
): void => {
  const samples = selectSamplesForLod(limb.samples, options.lod);
  if (samples.length < 2) return;
  const groundY = options.groundY ?? 0;
  const { rings, arcLens } = buildLimbRings(samples, sidesForLimb(limb.kind, options.lod));
  let vCursor = 0;
  for (let i = 0; i + 1 < samples.length; i += 1) {
    const [sA, sB] = [samples[i]!, samples[i + 1]!];
    if (options.maxY !== undefined && Math.min(sA.pos[1], sB.pos[1]) >= options.maxY) continue;
    const [v0, v1, nextCursor] = segmentUvRange(
      arcLens[i]!,
      arcLens[i + 1]!,
      options.unitSquareUv,
      vCursor,
    );
    vCursor = nextCursor;
    const avgR = (sA.radius + sB.radius) * 0.5;
    const uScale = options.unitSquareUv ? 1 : Math.max(1, Math.round(avgR * Math.PI * 2));
    emitRingPanels(
      limb,
      rings[i]!,
      rings[i + 1]!,
      uScale,
      v0,
      v1,
      sampleAo(limb, sA, groundY),
      sampleAo(limb, sB, groundY),
      onQuad,
    );
  }
  const tipSample = samples[samples.length - 1]!;
  const underCap = options.maxY === undefined || tipSample.pos[1] < options.maxY;
  if (options.lod < 2 && tipSample.radius >= 0.06 && underCap) {
    emitTipCap(
      limb,
      tipSample,
      rings[rings.length - 1]!,
      sampleTangent(samples, samples.length - 1),
      sampleAo(limb, tipSample, groundY),
      onQuad,
    );
  }
};

/**
 * Single canonical tapered cylindrical wood emitter shared by standalone structures and streamed
 * world chunks across LOD0, LOD1, and LOD2.
 */
export const emitTreeWoodQuads = (
  hierarchy: TreeHierarchy,
  options: TreeWoodEmitOptions,
  onQuad: (limb: TreeLimb, quad: TreeWoodQuad) => void,
): void => {
  if (hierarchy.limbs.length === 0) return;
  const lod2Kept = options.lod === 2 ? collectLod2KeptLimbs(hierarchy) : null;
  for (const limb of hierarchy.limbs) {
    if (options.lod === 1 && limb.kind === 'twig') continue;
    if (lod2Kept && !lod2Kept.has(limb.id)) continue;
    emitLimbTube(limb, options, onQuad);
  }
};
