import { groundCoverForm } from '../../../../../../library/sdk/language/world';
import { linearFactor, type LinearRgb } from '../../../../textures/colorSpace';
import { createVertexColorWriter, type LinearVertexColors } from '../../../../textures/vertexColor';
import { worldBlockHash } from '../../../../compiler/world/worldBlockHash';
import { pickSpecies } from './worldFloraData';
import type { BiomeFloraProfile, FloraSpecies } from '../../../../compiler/world/flora/contract';

import { floraCellUvRect } from './worldFloraTex';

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

interface CellPlantParams {
  readonly wx: number;
  readonly h: number;
  readonly wz: number;
  readonly stepM: number;
  readonly seed: number;
  readonly profile: BiomeFloraProfile;
  readonly floraDensity: number;
  readonly terrainLin: LinearRgb;
  readonly patchLush: number;
  readonly patchClump: number;
  readonly isYard: boolean;
  readonly edgeClamp: boolean;
}

const ROOT_GROUND_AO = 0.86;
const MAX_CHUNK_FLORA_VERTS = 56000;
const CROSS_WIDTH_RATIO = 0.96;
const CROSS_JITTER_MAX = 0.16;
const FLOWERBED_HOVER_M = 0.015;
const FLOWERBED_HALF_SPAN = 0.49;
const CROSS_NORMAL_H = 0.15;
const CROSS_NORMAL_Y = Math.sqrt(1 - CROSS_NORMAL_H * CROSS_NORMAL_H);
const CROSS_ANGLES: readonly number[] = [Math.PI * 0.25, Math.PI * 0.75];
const WHITE_LIN = linearFactor(1, 1, 1);

interface CrossLayerArgs {
  readonly cell: number;
  readonly cx: number;
  readonly cy: number;
  readonly cz: number;
  readonly width: number;
  readonly height: number;
  readonly tBot: number;
  readonly tTop: number;
  readonly packedUv1X: number;
  readonly sway: boolean;
  readonly rootColor: LinearRgb;
  readonly tipColor: LinearRgb;
}

const resolvePlantColors = (
  spec: FloraSpecies,
  terrainLin: LinearRgb,
  tone: number,
): readonly [LinearRgb, LinearRgb] => {
  if (spec.tint) {
    return [
      linearFactor(
        terrainLin[0] * ROOT_GROUND_AO,
        terrainLin[1] * ROOT_GROUND_AO,
        terrainLin[2] * ROOT_GROUND_AO,
      ),
      linearFactor(
        Math.min(1, terrainLin[0] * 1.12 * tone),
        Math.min(1, terrainLin[1] * 1.12 * tone),
        Math.min(1, terrainLin[2] * 1.08 * tone),
      ),
    ];
  }
  return [
    linearFactor(
      Math.min(1, WHITE_LIN[0] * 0.9 * tone),
      Math.min(1, WHITE_LIN[1] * 0.9 * tone),
      Math.min(1, WHITE_LIN[2] * 0.9 * tone),
    ),
    linearFactor(
      Math.min(1, WHITE_LIN[0] * tone),
      Math.min(1, WHITE_LIN[1] * tone),
      Math.min(1, WHITE_LIN[2] * tone),
    ),
  ];
};

const pushUprightQuad = (dst: FloraEmitTarget, a: CrossLayerArgs, angle: number): void => {
  const [u0, v0, u1, v1] = floraCellUvRect(a.cell);
  const [ca, sa] = [Math.cos(angle), Math.sin(angle)];
  const [dx, dz] = [ca * a.width * 0.5, sa * a.width * 0.5];
  const [nx, ny, nz] = [-sa * CROSS_NORMAL_H, CROSS_NORMAL_Y, ca * CROSS_NORMAL_H];
  const base = dst.positions.length / 3;
  const corners: readonly (readonly [number, number, number, number, number])[] = [
    [-1, 0, u0, v1, a.tBot],
    [1, 0, u1, v1, a.tBot],
    [1, a.height, u1, v0, a.tTop],
    [-1, a.height, u0, v0, a.tTop],
  ];
  for (const [s, dy, u, v, tVert] of corners) {
    dst.positions.push(a.cx + dx * s, a.cy + dy, a.cz + dz * s);
    dst.normals.push(nx, ny, nz);
    dst.uvs.push(u, v);
    dst.uv1.push(a.packedUv1X, a.sway ? tVert : 0);
    const vertTint = linearFactor(
      Math.min(1, a.rootColor[0] + (a.tipColor[0] - a.rootColor[0]) * tVert),
      Math.min(1, a.rootColor[1] + (a.tipColor[1] - a.rootColor[1]) * tVert),
      Math.min(1, a.rootColor[2] + (a.tipColor[2] - a.rootColor[2]) * tVert),
    );
    dst.colors.corner(vertTint, 1, 1);
  }
  dst.indices.push(base, base + 1, base + 2, base, base + 2, base + 3);
};

const pushCrossPair = (dst: FloraEmitTarget, layer: CrossLayerArgs): void => {
  for (const angle of CROSS_ANGLES) pushUprightQuad(dst, layer, angle);
};

const pushFlowerbedQuad = (
  dst: FloraEmitTarget,
  spec: FloraSpecies,
  p: CellPlantParams,
  rotSteps: number,
  tone: number,
  tipColor: LinearRgb,
): void => {
  const [u0, v0, u1, v1] = floraCellUvRect(spec.cell);
  const hs = spec.width ? spec.width / 2 : FLOWERBED_HALF_SPAN * p.stepM;
  const color = spec.tint
    ? linearFactor(
        Math.min(1, p.terrainLin[0] * 1.06 * tone),
        Math.min(1, p.terrainLin[1] * 1.06 * tone),
        Math.min(1, p.terrainLin[2] * 1.04 * tone),
      )
    : tipColor;
  const uvRing: readonly (readonly [number, number])[] = [
    [u0, v1],
    [u1, v1],
    [u1, v0],
    [u0, v0],
  ];
  const pts: readonly (readonly [number, number])[] = [
    [p.wx - hs, p.wz + hs],
    [p.wx + hs, p.wz + hs],
    [p.wx + hs, p.wz - hs],
    [p.wx - hs, p.wz - hs],
  ];
  const base = dst.positions.length / 3;
  for (let i = 0; i < 4; i += 1) {
    const [px, pz] = pts[i]!;
    const [u, v] = uvRing[(i + rotSteps) & 3]!;
    dst.positions.push(px, p.h + FLOWERBED_HOVER_M, pz);
    dst.normals.push(0, 1, 0);
    dst.uvs.push(u, v);
    dst.uv1.push(0, 0);
    dst.colors.corner(color, 1, 1);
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

const emitCrossPlant = (
  dst: FloraEmitTarget,
  spec: FloraSpecies,
  p: CellPlantParams,
  th: number,
  rootColor: LinearRgb,
  tipColor: LinearRgb,
): void => {
  const jitter = p.edgeClamp ? 0 : CROSS_JITTER_MAX * p.stepM;
  const ox = (((th & 0xff) / 255) * 2 - 1) * jitter;
  const oz = ((((th >>> 8) & 0xff) / 255) * 2 - 1) * jitter;
  const [cx, cy, cz] = [p.wx + ox, p.h, p.wz + oz];
  const height = spec.height
    ? spec.height[0] + ((spec.height[1] - spec.height[0]) * (th & 65535)) / 65535
    : p.stepM;
  const sway = (spec.wind ?? 1) > 0;
  const width = spec.width ?? CROSS_WIDTH_RATIO * p.stepM;
  const rawPhase = cx * 0.11 + cz * 0.08 + (((th >>> 12) & 0xff) / 255) * 0.18;
  const phase01 = 0.001 + 0.998 * (rawPhase - Math.floor(rawPhase));
  const shared = { cx, cz, width, height, sway, rootColor, tipColor };
  if (spec.upperCell !== undefined) {
    const packedUv1X = packFloraUv1X(2 * height, phase01, sway);
    pushCrossPair(dst, { ...shared, cell: spec.cell, cy, tBot: 0, tTop: 0.5, packedUv1X });
    pushCrossPair(dst, {
      ...shared,
      cell: spec.upperCell,
      cy: cy + height,
      tBot: 0.5,
      tTop: 1,
      packedUv1X,
    });
    return;
  }
  const packedUv1X = packFloraUv1X(height, phase01, sway);
  pushCrossPair(dst, { ...shared, cell: spec.cell, cy, tBot: 0, tTop: 1, packedUv1X });
};

/** Emits at most 1 voxel-pixel plant per block: upright 45°/135° X-Cross, 2-block double stack, or flat flowerbed. */
export const emitFloraPlant = (dst: FloraEmitTarget, p: CellPlantParams): void => {
  if (dst.positions.length / 3 >= MAX_CHUNK_FLORA_VERTS) return;
  const hash = worldBlockHash(Math.floor(p.wx), p.h, Math.floor(p.wz), p.seed + 7919);
  if (!shouldEmitCellPlant(p, hash)) return;
  const th = worldBlockHash(Math.floor(p.wx), p.h + 17, Math.floor(p.wz), p.seed + 31337);
  const spec = pickSpecies(p.profile.species, ((th >>> 16) & 0xff) / 255);
  const tone = 0.95 + (((th >>> 20) & 0xf) / 15) * 0.1;
  const [rootColor, tipColor] = resolvePlantColors(spec, p.terrainLin, tone);
  if (spec.form === groundCoverForm) {
    pushFlowerbedQuad(dst, spec, p, (th >>> 28) & 3, tone, tipColor);
    return;
  }
  emitCrossPlant(dst, spec, p, th, rootColor, tipColor);
};
