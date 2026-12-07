import { linearFactor, srgb, toLinear, type LinearRgb } from '../../../../textures/colorSpace';
import { createVertexColorWriter, type LinearVertexColors } from '../../../../textures/vertexColor';
import { worldBlockHash } from './worldBlockHash';
import {
  pickSpecies,
  pickStratumSpecies,
  type BiomeFloraProfile,
  type FloraSpecies,
} from './worldFloraData';
import { floraCellQuad, floraCellUvRect } from './worldFloraTex';

export interface FloraMeshBuffer {
  readonly positions: number[];
  readonly normals: number[];
  readonly uvs: number[];
  readonly uv1: number[];
  readonly colors: LinearVertexColors;
  readonly indices: number[];
}

export interface FloraEmitTarget {
  readonly positions: number[];
  readonly normals: number[];
  readonly uvs: number[];
  readonly uv1: number[];
  readonly indices: number[];
  readonly colors: ReturnType<typeof createVertexColorWriter>;
}

interface CellTuftParams {
  readonly wx: number;
  readonly h: number;
  readonly wz: number;
  readonly stepM: number;
  readonly seed: number;
  readonly profile: BiomeFloraProfile;
  readonly floraDensity: number;
  readonly terrainLin: LinearRgb;
  readonly groundNorm: readonly [number, number, number];
  readonly patchLush: number;
  readonly patchClump: number;
  readonly isYard: boolean;
  readonly edgeClamp: boolean;
}

const ROOT_GROUND_AO = 0.84;
const MAX_CHUNK_FLORA_VERTS = 56000;

const SUB_SLOTS: readonly (readonly [number, number])[] = [
  [-0.18, -0.15],
  [0.2, -0.11],
  [0.01, 0.21],
];

interface FloraCardArgs {
  readonly cx: number;
  readonly cy: number;
  readonly cz: number;
  readonly width: number;
  readonly height: number;
  readonly angle: number;
  readonly leanM: number;
  readonly phase01: number;
  readonly tone: number;
  readonly spec: FloraSpecies;
  readonly tintLin: LinearRgb;
  readonly terrainLin: LinearRgb;
  readonly groundNorm: readonly [number, number, number];
}

const computeCardNormal = (
  sa: number,
  ca: number,
  leanM: number,
  groundNorm: readonly [number, number, number],
): readonly [number, number, number] => {
  const dir = leanM > 0 ? -1 : 1;
  const rawNx = groundNorm[0] * 0.06 - dir * sa * 0.14;
  const rawNz = groundNorm[2] * 0.06 + dir * ca * 0.14;
  const hLen = Math.hypot(rawNx, rawNz);
  const scaleH = hLen > 0.22 ? 0.22 / hLen : 1;
  const [nx, nz] = [rawNx * scaleH, rawNz * scaleH];
  const ny = Math.sqrt(Math.max(0.95, 1 - nx * nx - nz * nz));
  return [nx, ny, nz];
};

const cardColors = (a: FloraCardArgs): readonly [LinearRgb, LinearRgb] => {
  const rootColor = linearFactor(
    a.terrainLin[0] * ROOT_GROUND_AO,
    a.terrainLin[1] * ROOT_GROUND_AO,
    a.terrainLin[2] * ROOT_GROUND_AO,
  );
  const tipColor = a.spec.tintByGround
    ? linearFactor(
        Math.min(1, a.terrainLin[0] * 1.14 * a.tone),
        Math.min(1, a.terrainLin[1] * 1.14 * a.tone),
        Math.min(1, a.terrainLin[2] * 1.08 * a.tone),
      )
    : linearFactor(
        Math.min(1, a.tintLin[0] * a.tone),
        Math.min(1, a.tintLin[1] * a.tone),
        Math.min(1, a.tintLin[2] * a.tone),
      );
  return [rootColor, tipColor];
};

const pushFloraCard = (dst: FloraEmitTarget, a: FloraCardArgs): void => {
  const [u0, v0, u1, v1] = floraCellUvRect(a.spec.cell);
  const quad = floraCellQuad(a.spec.cell);
  const [ca, sa] = [Math.cos(a.angle), Math.sin(a.angle)];
  const [dx, dz] = [ca * a.width * 0.5, sa * a.width * 0.5];
  const [leanNx, leanNz] = [-sa * a.leanM, ca * a.leanM];
  const [nx, ny, nz] = computeCardNormal(sa, ca, a.leanM, a.groundNorm);
  const base = dst.positions.length / 3;
  const hQ = Math.max(1, Math.round(a.height * 64));
  const phaseStep = Math.round(a.phase01 * 64) / 64;
  const packedUv1X = a.spec.sway ? hQ + Math.min(63 / 64, Math.max(1 / 64, phaseStep)) : 0;
  const [rootColor, tipColor] = cardColors(a);
  const tBot = quad[0][1] >= 0.96 ? 0 : Math.round((1 - quad[0][1]) * 32) / 32;
  const tTop = Math.max(tBot + 1 / 32, Math.round((1 - quad[2][1]) * 32) / 32);
  for (let i = 0; i < 4; i += 1) {
    const [lu, lv] = quad[i]!;
    const tVert = i < 2 ? tBot : tTop;
    const s = 2 * lu - 1;
    dst.positions.push(
      a.cx + dx * s + leanNx * tVert,
      a.cy + a.height * tVert,
      a.cz + dz * s + leanNz * tVert,
    );
    dst.normals.push(nx, ny, nz);
    dst.uvs.push(u0 + (u1 - u0) * lu, v0 + (v1 - v0) * lv);
    dst.uv1.push(packedUv1X, a.spec.sway ? tVert : 0);
    const blend = a.spec.tintByGround
      ? Math.pow(tVert, 0.72)
      : Math.min(1, Math.pow(tVert, 0.65) * 1.45);
    const vertTint = linearFactor(
      Math.min(1, rootColor[0] + (tipColor[0] - rootColor[0]) * blend),
      Math.min(1, rootColor[1] + (tipColor[1] - rootColor[1]) * blend),
      Math.min(1, rootColor[2] + (tipColor[2] - rootColor[2]) * blend),
    );
    dst.colors.corner(vertTint, 1, 1);
  }
  const i0 = base * 3;
  const [e1x, e1y, e1z] = [
    dst.positions[i0 + 3]! - dst.positions[i0]!,
    dst.positions[i0 + 4]! - dst.positions[i0 + 1]!,
    dst.positions[i0 + 5]! - dst.positions[i0 + 2]!,
  ];
  const [e2x, e2y, e2z] = [
    dst.positions[i0 + 6]! - dst.positions[i0]!,
    dst.positions[i0 + 7]! - dst.positions[i0 + 1]!,
    dst.positions[i0 + 8]! - dst.positions[i0 + 2]!,
  ];
  const fnDot =
    (e1y * e2z - e1z * e2y) * nx + (e1z * e2x - e1x * e2z) * ny + (e1x * e2y - e1y * e2x) * nz;
  if (fnDot >= 0) dst.indices.push(base, base + 1, base + 2, base, base + 2, base + 3);
  else dst.indices.push(base, base + 2, base + 1, base, base + 3, base + 2);
};

const appendCrossedCards = (
  dst: FloraEmitTarget,
  cx: number,
  cy: number,
  cz: number,
  width: number,
  height: number,
  yaw: number,
  phase01: number,
  tone: number,
  tiltFactor: number,
  cardSpread: number,
  spec: FloraSpecies,
  terrainLin: LinearRgb,
  groundNorm: readonly [number, number, number],
  maxLeanM: number,
): void => {
  const tintLin = toLinear(srgb(spec.tint[0], spec.tint[1], spec.tint[2]));
  const stepAng = Math.PI / spec.quads;
  for (let q = 0; q < spec.quads; q += 1) {
    const asym = q === 0 ? 0 : (q % 2 === 1 ? 1 : -1) * cardSpread;
    const leanM = Math.min(maxLeanM, tiltFactor * height) * (q % 2 === 0 ? 1 : -1);
    pushFloraCard(dst, {
      cx,
      cy,
      cz,
      width,
      height,
      angle: yaw + q * stepAng + asym,
      leanM,
      phase01,
      tone,
      spec,
      tintLin,
      terrainLin,
      groundNorm,
    });
  }
};

const resolveCellTuftCount = (p: CellTuftParams, hash: number): number => {
  const clumpMul = p.isYard ? 0.92 + p.patchClump * 0.24 : 0.65 + p.patchClump * 0.72;
  const lushMul = p.isYard ? 1 : 0.58 + p.patchLush * 0.42;
  const eff = p.profile.density * lushMul * clumpMul * p.floraDensity;
  if ((hash & 0xffff) / 65536 >= Math.min(0.96, eff)) return 0;
  if (p.edgeClamp || p.isYard) return 1;
  let count = 1;
  const r2 = ((hash >>> 16) & 0xff) / 255;
  if (eff > 0.62 && r2 < (eff - 0.52) * 0.92) count = 2;
  const r3 = ((hash >>> 24) & 0xff) / 255;
  if (count === 2 && eff > 0.92 && p.patchClump > 0.56 && r3 < (eff - 0.8) * 0.75) count = 3;
  return count;
};

const rotateSubSlot = (slotIdx: number, rot: number): readonly [number, number] => {
  const [sx, sz] = SUB_SLOTS[slotIdx % SUB_SLOTS.length]!;
  if (rot === 1) return [-sz, sx];
  if (rot === 2) return [-sx, -sz];
  if (rot === 3) return [sz, -sx];
  return [sx, sz];
};

const pickTuftSpecies = (
  profile: BiomeFloraProfile,
  tuftIdx: number,
  totalTufts: number,
  u: number,
): FloraSpecies => {
  if (totalTufts <= 1) return pickSpecies(profile.species, u);
  if (tuftIdx === 0) return pickStratumSpecies(profile.species, 'low', u);
  if (tuftIdx === 1) return pickStratumSpecies(profile.species, 'mid', u);
  return u > 0.42
    ? pickStratumSpecies(profile.species, 'tall', u)
    : pickSpecies(profile.species, u);
};

/** Emits 0–3 ecologically clumped, multi-strata crossed quad tufts inside one voxel column. */
export const emitFloraTufts = (dst: FloraEmitTarget, p: CellTuftParams): void => {
  if (dst.positions.length / 3 >= MAX_CHUNK_FLORA_VERTS) return;
  const hash = worldBlockHash(Math.floor(p.wx), p.h, Math.floor(p.wz), p.seed + 7919);
  const totalTufts = resolveCellTuftCount(p, hash);
  if (totalTufts <= 0) return;
  const maxWidth = (p.edgeClamp ? 0.86 : totalTufts > 1 ? 0.88 : 1.04) * p.stepM;
  const jitter = (p.edgeClamp ? 0.03 : 0.045) * p.stepM;
  const maxLeanM = p.edgeClamp ? 0 : 0.14 * p.stepM;
  const cellRot = (hash >>> 28) & 3;
  for (let t = 0; t < totalTufts; t += 1) {
    if (dst.positions.length / 3 >= MAX_CHUNK_FLORA_VERTS) break;
    const th = worldBlockHash(Math.floor(p.wx), p.h + t * 17, Math.floor(p.wz), p.seed + 31337);
    const spec = pickTuftSpecies(p.profile, t, totalTufts, ((th >>> 16) & 0xff) / 255);
    const w = Math.min(maxWidth, spec.wMin + (spec.wMax - spec.wMin) * (((th >>> 24) & 0xf) / 15));
    const [ax, az] = p.edgeClamp ? ([0, 0] as const) : rotateSubSlot(t, cellRot);
    const ox = ax * p.stepM + (((th & 0xff) / 255) * 2 - 1) * jitter;
    const oz = az * p.stepM + ((((th >>> 8) & 0xff) / 255) * 2 - 1) * jitter;
    const ht = spec.hMin + (spec.hMax - spec.hMin) * (((th >>> 28) & 0xf) / 15);
    const yaw = (((th >>> 4) & 0xfff) / 4096) * Math.PI;
    const tone = 0.94 + (((th >>> 20) & 0xf) / 15) * 0.13;
    const tiltFactor = p.edgeClamp ? 0 : 0.1 + (((th >>> 12) & 0xf) / 15) * 0.08;
    const cardSpread = 0.14 + (((th >>> 8) & 0xf) / 15) * 0.18;
    const [cx, cy, cz] = [p.wx + ox, p.h - 0.04, p.wz + oz];
    const rawPhase = cx * 0.11 + cz * 0.08 + (((th >>> 12) & 0xff) / 255) * 0.18;
    const phase01 = 0.001 + 0.998 * (rawPhase - Math.floor(rawPhase));
    appendCrossedCards(
      dst,
      cx,
      cy,
      cz,
      w,
      ht,
      yaw,
      phase01,
      tone,
      tiltFactor,
      cardSpread,
      spec,
      p.terrainLin,
      p.groundNorm,
      maxLeanM,
    );
  }
};
