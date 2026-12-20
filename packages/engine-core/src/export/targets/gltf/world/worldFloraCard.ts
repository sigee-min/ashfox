import { groundCoverForm } from '../../../../../../library/sdk/language/world';
import { linearFactor, type LinearRgb } from '../../../../textures/colorSpace';
import type { LinearVertexColors, VertexColorWriter } from '../../../../textures/vertexColor';
import { worldBlockHash } from '../../../../math/blockHash';
import { pickSpecies } from './worldFloraData';
import type { BiomeFloraProfile, FloraSpecies } from '../../../../compiler/world/flora/contract';
import { sampleVertexLightBake, type LightBakeField } from './worldLightBake';

import { floraCellUvRect } from './floraAtlas';

export interface FloraMeshBuffer<Colors = LinearVertexColors> {
  readonly positions: number[];
  readonly normals: number[];
  readonly uvs: number[];
  readonly uv1: number[];
  readonly tangents?: number[];
  readonly colors: Colors;
  readonly indices: number[];
  readonly lightBake?: number[];
}

interface CellPlantParams {
  readonly wx: number;
  readonly h: number;
  readonly wz: number;
  readonly stepM: number;
  readonly seed: number;
  readonly profile: BiomeFloraProfile;
  readonly floraDensity: number;
  readonly terrainLin: LinearRgb;
  readonly groundOcc: number;
  readonly patchLush: number;
  readonly patchClump: number;
  readonly isYard: boolean;
  readonly edgeClamp: boolean;
  readonly minX: number;
  readonly maxX: number;
  readonly minZ: number;
  readonly maxZ: number;
  readonly light?: LightBakeField;
}

const ROOT_OCCLUSION_BASE = 0.58;
const MAX_CHUNK_FLORA_VERTS = 56000;
const CROSS_WIDTH_RATIO = 0.56;
const CROSS_JITTER_MAX = 0.18;
const SUB_TUFT_RADIUS_MAX = 0.11;
const FLOWERBED_HOVER_M = 0.014;
const FLOWERBED_HALF_SPAN = 0.36;
const TWO_PI = Math.PI * 2;
const WHITE_LIN = linearFactor(1, 1, 1);

const hash01 = (hash: number, shift: number): number => ((hash >>> shift) & 0xff) / 255;

/** Blends underlying ground color/occlusion at the foot (`t=0`) smoothly into natural tip color (`t=1`). */
const groundedFloraColor = (
  groundLin: LinearRgb,
  tipLin: LinearRgb,
  t: number,
  groundOcc: number,
): LinearRgb => {
  const k = Math.max(0, Math.min(1, t));
  const rootW = (1 - k) * (1 - k);
  const footMul = ROOT_OCCLUSION_BASE * groundOcc;
  const tipMul = (0.98 + 0.2 * k) * (0.78 + 0.22 * groundOcc);
  return linearFactor(
    Math.min(1, groundLin[0] * footMul * rootW + tipLin[0] * tipMul * (1 - rootW)),
    Math.min(1, groundLin[1] * footMul * rootW + tipLin[1] * tipMul * (1 - rootW)),
    Math.min(1, groundLin[2] * footMul * rootW + tipLin[2] * tipMul * (1 - rootW)),
  );
};

const scaledLinear = (base: LinearRgb, mul: number): LinearRgb =>
  linearFactor(Math.min(1, base[0] * mul), Math.min(1, base[1] * mul), Math.min(1, base[2] * mul));

const domeNormal = (outX: number, outZ: number, t: number): readonly [number, number, number] => {
  const tilt = 0.2 + 0.24 * t;
  const nx = outX * tilt;
  const nz = outZ * tilt;
  const ny = 1;
  const invLen = 1 / Math.hypot(nx, ny, nz);
  return [nx * invLen, ny * invLen, nz * invLen];
};

const clampBounds = (v: number, lo: number, hi: number): number => (v < lo ? lo : v > hi ? hi : v);

const pushFloraVertex = (
  dst: FloraMeshBuffer<VertexColorWriter>,
  x: number,
  y: number,
  z: number,
  normal: readonly [number, number, number],
  uDir: readonly [number, number, number],
  tangentW: number,
  u: number,
  v: number,
  uv1x: number,
  uv1y: number,
  color: LinearRgb,
  p: CellPlantParams,
): void => {
  const at = dst.positions.length;
  dst.positions.push(clampBounds(x, p.minX, p.maxX), y, clampBounds(z, p.minZ, p.maxZ));
  dst.normals.push(normal[0], normal[1], normal[2]);
  dst.uvs.push(u, v);
  dst.uv1.push(uv1x, uv1y);
  if (dst.tangents) {
    const d = uDir[0] * normal[0] + uDir[1] * normal[1] + uDir[2] * normal[2];
    const tx = uDir[0] - normal[0] * d;
    const ty = uDir[1] - normal[1] * d;
    const tz = uDir[2] - normal[2] * d;
    const inv = 1 / Math.max(1e-6, Math.hypot(tx, ty, tz));
    dst.tangents.push(tx * inv, ty * inv, tz * inv, tangentW);
  }
  dst.colors.corner(color, 1, 1);
  if (p.light && dst.lightBake) {
    sampleVertexLightBake(p.light, dst.positions, at, normal, dst.lightBake);
  }
};

interface CardLayerArgs {
  readonly cell: number;
  readonly cx: number;
  readonly cy: number;
  readonly cz: number;
  readonly width: number;
  readonly totalHeight: number;
  readonly tBot: number;
  readonly tTop: number;
  readonly bend: number;
  readonly angle: number;
  readonly packedUv1X: number;
  readonly sway: boolean;
  readonly baseTint: LinearRgb;
  readonly p: CellPlantParams;
}

/** Emits one curved, splayed botanical card with base, mid-height wind, and tip rows (6 verts, 4 tris). */
const pushCurvedCard = (dst: FloraMeshBuffer<VertexColorWriter>, a: CardLayerArgs): void => {
  const [u0, v0, u1, v1] = floraCellUvRect(a.cell);
  const ca = Math.cos(a.angle);
  const sa = Math.sin(a.angle);
  const sideX = ca * a.width * 0.5;
  const sideZ = sa * a.width * 0.5;
  const outX = -sa;
  const outZ = ca;
  const base = dst.positions.length / 3;
  const rows = a.tTop - a.tBot <= 0.51 ? ([0, 1] as const) : ([0, 0.5, 1] as const);
  for (const r of rows) {
    const t = a.tBot + (a.tTop - a.tBot) * r;
    const arch = a.bend * a.totalHeight * t * t;
    const dy = a.totalHeight * t;
    const v = v1 + (v0 - v1) * r;
    const normal = domeNormal(outX, outZ, t);
    const color = groundedFloraColor(a.p.terrainLin, a.baseTint, t, a.p.groundOcc);
    const swayY = a.sway ? t : 0;
    const wx = a.cx + outX * arch;
    const wy = a.cy + dy;
    const wz = a.cz + outZ * arch;
    const uDir: readonly [number, number, number] = [ca, 0, sa];
    pushFloraVertex(
      dst,
      wx - sideX,
      wy,
      wz - sideZ,
      normal,
      uDir,
      -1,
      u0,
      v,
      a.packedUv1X,
      swayY,
      color,
      a.p,
    );
    pushFloraVertex(
      dst,
      wx + sideX,
      wy,
      wz + sideZ,
      normal,
      uDir,
      -1,
      u1,
      v,
      a.packedUv1X,
      swayY,
      color,
      a.p,
    );
  }
  if (rows.length === 2) {
    dst.indices.push(base, base + 1, base + 3, base, base + 3, base + 2);
    return;
  }
  dst.indices.push(
    base,
    base + 1,
    base + 3,
    base,
    base + 3,
    base + 2,
    base + 2,
    base + 3,
    base + 5,
    base + 2,
    base + 5,
    base + 4,
  );
};

const pushFlowerbedQuad = (
  dst: FloraMeshBuffer<VertexColorWriter>,
  spec: FloraSpecies,
  p: CellPlantParams,
  th: number,
  tone: number,
  baseTint: LinearRgb,
): void => {
  const [u0, v0, u1, v1] = floraCellUvRect(spec.cell);
  const scaleJitter = 0.84 + hash01(th, 4) * 0.32;
  const hs = (spec.width ? spec.width * 0.5 : FLOWERBED_HALF_SPAN * p.stepM) * scaleJitter;
  const yaw = (((th >>> 12) & 0xfff) / 4096) * TWO_PI;
  const ca = Math.cos(yaw);
  const sa = Math.sin(yaw);
  const maxOff = p.edgeClamp ? 0 : Math.min(0.12 * p.stepM, Math.max(0, 0.45 * p.stepM - hs));
  const ox = (hash01(th, 0) * 2 - 1) * maxOff;
  const oz = (hash01(th, 8) * 2 - 1) * maxOff;
  const color = scaledLinear(
    groundedFloraColor(p.terrainLin, baseTint, 0.35, p.groundOcc),
    0.94 + 0.08 * tone,
  );
  const corners: readonly (readonly [number, number, number, number])[] = [
    [-hs, hs, u0, v1],
    [hs, hs, u1, v1],
    [hs, -hs, u1, v0],
    [-hs, -hs, u0, v0],
  ];
  const base = dst.positions.length / 3;
  const normal: readonly [number, number, number] = [0, 1, 0];
  const uDir: readonly [number, number, number] = [ca, 0, sa];
  for (const [lx, lz, u, v] of corners) {
    const px = p.wx + ox + lx * ca - lz * sa;
    const pz = p.wz + oz + lx * sa + lz * ca;
    pushFloraVertex(dst, px, p.h + FLOWERBED_HOVER_M, pz, normal, uDir, -1, u, v, 0, 0, color, p);
  }
  dst.indices.push(base, base + 1, base + 2, base, base + 2, base + 3);
};

const shouldEmitCellPlant = (p: CellPlantParams, hash: number): boolean => {
  const clumpMul = p.isYard ? 0.92 + p.patchClump * 0.2 : 0.72 + p.patchClump * 0.56;
  const lushMul = p.isYard ? 1 : 0.68 + p.patchLush * 0.44;
  const eff = p.profile.density * lushMul * clumpMul * p.floraDensity;
  return (hash & 0xffff) / 65536 < Math.min(0.85, eff);
};

const packFloraUv1X = (totalHeightM: number, phase01: number, sway: boolean): number => {
  if (!sway) return 0;
  const hQ = Math.max(1, Math.round(totalHeightM * 64));
  const phaseStep = Math.round(phase01 * 64) / 64;
  return hQ + Math.min(63 / 64, Math.max(1 / 64, phaseStep));
};

const emitUprightPlant = (
  dst: FloraMeshBuffer<VertexColorWriter>,
  spec: FloraSpecies,
  p: CellPlantParams,
  th: number,
  th2: number,
  baseTint: LinearRgb,
): void => {
  const isDouble = spec.upperCell !== undefined;
  const halfSpan = (spec.width ?? CROSS_WIDTH_RATIO * p.stepM) * 0.5;
  const nearChunkEdge =
    p.wx - halfSpan - 0.15 < p.minX ||
    p.wx + halfSpan + 0.15 > p.maxX ||
    p.wz - halfSpan - 0.15 < p.minZ ||
    p.wz + halfSpan + 0.15 > p.maxZ;
  const jitter = p.edgeClamp || nearChunkEdge ? 0 : CROSS_JITTER_MAX * p.stepM;
  const ox = (hash01(th, 0) * 2 - 1) * jitter;
  const oz = (hash01(th, 8) * 2 - 1) * jitter;
  const cx = p.wx + ox;
  const cz = p.wz + oz;
  const cy = p.h;
  const scaleJitter = 0.86 + hash01(th2, 0) * 0.3;
  const widthJitter = 0.88 + hash01(th2, 8) * 0.26;
  const segH =
    (spec.height
      ? spec.height[0] + ((spec.height[1] - spec.height[0]) * (th & 65535)) / 65535
      : 0.42 * p.stepM) *
    (0.92 + (0.16 * (scaleJitter - 0.86)) / 0.3);
  const totalHeight = isDouble ? segH * 2 : segH;
  const width = (spec.width ?? CROSS_WIDTH_RATIO * p.stepM) * widthJitter * scaleJitter;
  const sway = (spec.wind ?? 1) > 0;
  const cardCount = Math.max(2, Math.min(3, Math.round(spec.blades ?? (isDouble ? 3 : 2))));
  const baseYaw = (((th2 >>> 16) & 0xfff) / 4096) * TWO_PI;
  const baseBend = spec.bend ?? 0.14;
  const subTuftAllowed = !isDouble && !p.edgeClamp && !nearChunkEdge && cardCount >= 3;

  for (let i = 0; i < cardCount; i += 1) {
    const ch = worldBlockHash(Math.floor(p.wx), p.h + i * 31, Math.floor(p.wz), p.seed + 9277);
    const angleStep = TWO_PI / cardCount;
    const angleJitter = (hash01(ch, 0) - 0.5) * 0.42;
    const angle = baseYaw + i * angleStep + angleJitter;
    const bend = baseBend * (0.75 + hash01(ch, 8) * 0.55);
    const cardScale = subTuftAllowed ? 0.88 + hash01(ch, 16) * 0.24 : 1;
    const tuftR = subTuftAllowed ? SUB_TUFT_RADIUS_MAX * p.stepM * (0.4 + hash01(ch, 24) * 0.6) : 0;
    const subX = cx + Math.cos(angle) * tuftR;
    const subZ = cz + Math.sin(angle) * tuftR;
    const cardW = width * cardScale;
    const cardH = totalHeight * (isDouble ? 1 : cardScale);
    // Per-card independent phase keeps every blade root pinned (uv1.y=0) while tips move freely.
    const rawPhase = subX * 0.17 + subZ * 0.13 + hash01(ch, 12) * 0.78;
    const cardPhase01 = 0.001 + 0.998 * (rawPhase - Math.floor(rawPhase));
    const cardUv1X = packFloraUv1X(cardH, cardPhase01, sway);
    if (isDouble) {
      pushCurvedCard(dst, {
        cell: spec.cell,
        cx: subX,
        cy,
        cz: subZ,
        width: cardW,
        totalHeight: cardH,
        tBot: 0,
        tTop: 0.5,
        bend,
        angle,
        packedUv1X: cardUv1X,
        sway,
        baseTint,
        p,
      });
      pushCurvedCard(dst, {
        cell: spec.upperCell!,
        cx: subX,
        cy,
        cz: subZ,
        width: cardW,
        totalHeight: cardH,
        tBot: 0.5,
        tTop: 1,
        bend,
        angle,
        packedUv1X: cardUv1X,
        sway,
        baseTint,
        p,
      });
    } else {
      pushCurvedCard(dst, {
        cell: spec.cell,
        cx: subX,
        cy,
        cz: subZ,
        width: cardW,
        totalHeight: cardH,
        tBot: 0,
        tTop: 1,
        bend,
        angle,
        packedUv1X: cardUv1X,
        sway,
        baseTint,
        p,
      });
    }
  }
};

/**
 * Emits rooted, curved, splayed multi-card ground flora (2-3 sub-tufts for lush grasses/ferns,
 * seamless double-height stacks, or jittered ground flowerbed pads) with dome normals and ~0.55 root AO.
 */
export const emitFloraPlant = (
  dst: FloraMeshBuffer<VertexColorWriter>,
  p: CellPlantParams,
): void => {
  if (dst.positions.length / 3 >= MAX_CHUNK_FLORA_VERTS) return;
  const hash = worldBlockHash(Math.floor(p.wx), p.h, Math.floor(p.wz), p.seed + 7919);
  if (!shouldEmitCellPlant(p, hash)) return;
  const th = worldBlockHash(Math.floor(p.wx), p.h + 17, Math.floor(p.wz), p.seed + 31337);
  const th2 = worldBlockHash(Math.floor(p.wx), p.h + 53, Math.floor(p.wz), p.seed + 51427);
  const spec = pickSpecies(p.profile.species, ((th >>> 16) & 0xff) / 255);
  const tone = 0.92 + (((th >>> 20) & 0xf) / 15) * 0.16;
  const baseTint = scaledLinear(spec.tint ? p.terrainLin : WHITE_LIN, tone);
  if (spec.form === groundCoverForm) {
    pushFlowerbedQuad(dst, spec, p, th, tone, baseTint);
    return;
  }
  emitUprightPlant(dst, spec, p, th, th2, baseTint);
};
