import { createLazyValue } from '../../../lazy';
import { worldBlockHash } from '../../../math/blockHash';
import { cross3, dot3, normalize3 as normalizeVec3 } from '../../../math/vec3';
import type { TextureAsset } from '../../../model/texture';
import { publishReadonly } from '../../../readonlyBuffer';
import { DEFAULT_ASHFOX_SETTINGS } from '../../../settings/index';
import {
  linearFactor,
  srgbChannelToLinear,
  srgbFromHex,
  toLinear,
} from '../../../textures/colorSpace';
import { createVertexColorWriter, type LinearVertexColors } from '../../../textures/vertexColor';
import { clamp01, compareText, smoothstep } from '@ashfox/internal-contracts';
import type { StructureBakedBatch, StructureGrid, StructureLightingField } from '../contract';
import { cachedStructureTile, createStructureTextureSheet, tileMeanSrgb } from '../mesh/atlas';
import { createBatchDraft, type BatchStore } from '../mesh/lighting';
import { DIR_OFFSETS6 } from '../spatial';
import {
  extractStructureCrownLobes,
  rotateVecByQuat,
  type CrownLobe,
  type TreeHierarchy,
  type TreeLimb,
  type TreeLimbKind,
  type TreeLimbSample,
  type Vec3Tuple,
} from './hierarchy';
import { surfaceOf, type SurfaceCatalog } from '../../surface/surfaceLookup';

export interface CrownSpeciesMaterialInfo {
  /** Atlas UV rectangle `[u0, v0, u1, v1]` for this species' 128px leaf cluster tile. */
  readonly rect: readonly [number, number, number, number];
  /** Mean linear RGB color of the species cluster, used to derive bounded hue variation. */
  readonly meanLinearRgb: readonly [number, number, number];
  /** Optional width/height card aspect ratio (> 1 wider, < 1 taller/drooping). */
  readonly aspect?: number;
}

export interface CrownVertexOcclusion {
  /** Sky visibility in [0, 1]. */
  readonly sky: number;
  /** Contact darkening multiplier in [0.5, 1] near trunks/branches/solids. */
  readonly contactDark: number;
  /** True when the card center lies inside solid architecture and should be skipped. */
  readonly blocked: boolean;
}

interface CrownClusterEmitOptions {
  readonly lod: 0 | 1 | 2;
  readonly colorChannels: 3 | 4;
  readonly resolveSpecies: (species: string) => CrownSpeciesMaterialInfo | null;
  readonly sampleOcclusion?: (x: number, y: number, z: number) => CrownVertexOcclusion;
  readonly sampleLightBake?: (
    positions: readonly number[],
    normal: Vec3Tuple,
    out: number[],
    baseCoordIndex: number,
  ) => void;
}

interface CrownClusterMeshBuffer {
  readonly positions: number[];
  readonly normals: number[];
  readonly uvs: number[];
  readonly uv1: number[];
  readonly colors: LinearVertexColors;
  readonly lightBake: number[];
  readonly indices: number[];
}

interface TuftSite {
  readonly pos: Vec3Tuple;
  readonly scale: number;
  readonly seed: number;
  readonly droop: boolean;
}

const GOLDEN_ANGLE = 2.399963229728653;

const DOME_BLEND = 0.84;

const hashFloat = (a: number, b: number, c: number, salt: number): number =>
  (worldBlockHash(a, b, c, salt) & 0xffff) / 65535;

const rgbToHsl = (r: number, g: number, b: number): readonly [number, number, number] => {
  const max = Math.max(r, g, b);
  const min = Math.min(r, g, b);
  const l = (max + min) * 0.5;
  const d = max - min;
  if (d < 1e-5) return [0, 0, l];
  const s = l > 0.5 ? d / (2 - max - min) : d / (max + min);
  let h = 0;
  if (max === r) h = ((g - b) / d + (g < b ? 6 : 0)) / 6;
  else if (max === g) h = ((b - r) / d + 2) / 6;
  else h = ((r - g) / d + 4) / 6;
  return [h, s, l];
};

const hueChannel = (p: number, q: number, t: number): number => {
  const u = t < 0 ? t + 1 : t > 1 ? t - 1 : t;
  if (u < 1 / 6) return p + (q - p) * 6 * u;
  if (u < 0.5) return q;
  if (u < 2 / 3) return p + (q - p) * (2 / 3 - u) * 6;
  return p;
};

const hslToRgb = (h: number, s: number, l: number): readonly [number, number, number] => {
  if (s < 1e-5) return [l, l, l];
  const q = l < 0.5 ? l * (1 + s) : l + s - l * s;
  const p = 2 * l - q;
  return [hueChannel(p, q, h + 1 / 3), hueChannel(p, q, h), hueChannel(p, q, h - 1 / 3)];
};

/**
 * Derives a bounded, coherent linear RGB multiplier from the species mean color, applying a
 * tree-wide hue/saturation/value shift plus a smaller per-lobe shift.
 */
const computeLobeColorTint = (
  meanLinearRgb: readonly [number, number, number],
  treeId: number,
  lobeIndex: number,
): readonly [number, number, number] => {
  const tH = (hashFloat(treeId, 1, 0, 0x311) - 0.5) * (10 / 360);
  const tS = (hashFloat(treeId, 2, 0, 0x317) - 0.5) * 0.12;
  const tL = (hashFloat(treeId, 3, 0, 0x331) - 0.5) * 0.14;
  const lH = (hashFloat(treeId, lobeIndex, 4, 0x419) - 0.5) * (5 / 360);
  const lL = (hashFloat(treeId, lobeIndex, 5, 0x421) - 0.5) * 0.08;
  const [r0, g0, b0] = meanLinearRgb;
  const [h, s, l] = rgbToHsl(Math.max(0.02, r0), Math.max(0.02, g0), Math.max(0.02, b0));
  const nextH = (h + tH + lH + 1) % 1;
  const nextS = clamp01(s * (1 + tS));
  const nextL = Math.max(0.03, Math.min(0.95, l * (1 + tL + lL)));
  const [r1, g1, b1] = hslToRgb(nextH, nextS, nextL);
  const ratio = (a: number, b: number) => Math.max(0.76, Math.min(1.18, a / Math.max(0.02, b)));
  const raw: readonly [number, number, number] = [ratio(r1, r0), ratio(g1, g0), ratio(b1, b0)];
  const peak = Math.max(1, raw[0], raw[1], raw[2]);
  return [raw[0] / peak, raw[1] / peak, raw[2] / peak];
};

const packClusterSwayUv1 = (wy: number, baseY: number): readonly [number, number] => {
  const relH = wy - baseY;
  if (relH <= 0) return [0, 0];
  const hQ = Math.min(1024, Math.max(1, Math.round(Math.min(16, relH) * 64)));
  const tSway = clamp01((relH / 10) * 0.35);
  return [hQ, tSway];
};

const appendDroopTufts = (selected: TuftSite[], lobe: CrownLobe, lod: 0 | 1 | 2): void => {
  if (lobe.droopM <= 0 || lod >= 2) return;
  const [rx, ry, rz] = lobe.extent;
  const horizR = Math.max(rx, rz);
  // Vertically elongated hanging curtain lobes already cascade continuously via their own shell tufts.
  if (ry > horizR * 1.4) return;
  const stepCount = lod === 0 ? Math.min(5, Math.max(2, Math.ceil(lobe.droopM / 0.9))) : 1;
  const ringCount = lod === 0 ? Math.min(5, Math.max(3, Math.round(horizR * 2.0))) : 2;
  const minClearY = lobe.baseY + 1.35;
  for (let i = 0; i < ringCount; i += 1) {
    const baseSeed = worldBlockHash(lobe.treeId, lobe.lobeIndex, i, 0x347);
    const phi = (i / ringCount) * Math.PI * 2 + hashFloat(baseSeed, 1, i, 0x349) * 0.55;
    const rim = 0.62 + hashFloat(baseSeed, 2, i, 0x34b) * 0.22;
    const sx = lobe.center[0] + Math.cos(phi) * rx * rim;
    const sz = lobe.center[2] + Math.sin(phi) * rz * rim;
    const startY = lobe.center[1] - ry * 0.05;
    for (let d = 1; d <= stepCount; d += 1) {
      const frac = d / stepCount;
      const py = startY - frac * lobe.droopM;
      if (py < minClearY) break;
      selected.push({
        pos: [sx, py, sz],
        scale: 0.96 - frac * 0.16,
        seed: worldBlockHash(baseSeed, d, i, 0x353),
        droop: true,
      });
    }
  }
};

const buildLod2Tufts = (lobe: CrownLobe, meanR: number): TuftSite[] => {
  const [rx, ry, rz] = lobe.extent;
  const seed0 = worldBlockHash(lobe.treeId, lobe.lobeIndex, 0, 0x227);
  if (meanR < 2.8) {
    return [{ pos: lobe.center, scale: 1, seed: seed0, droop: false }];
  }
  const offset = rotateVecByQuat([rx * 0.28, ry * 0.14, rz * 0.16], lobe.orientation);
  const seed1 = worldBlockHash(lobe.treeId, lobe.lobeIndex, 1, 0x227);
  return [
    {
      pos: [lobe.center[0] + offset[0], lobe.center[1] + offset[1], lobe.center[2] + offset[2]],
      scale: 1,
      seed: seed0,
      droop: false,
    },
    {
      pos: [lobe.center[0] - offset[0], lobe.center[1] - offset[1], lobe.center[2] - offset[2]],
      scale: 1,
      seed: seed1,
      droop: false,
    },
  ];
};

const selectLodTufts = (
  lobe: CrownLobe,
  meanR: number,
  core: readonly TuftSite[],
  shell: readonly TuftSite[],
  lod: 0 | 1 | 2,
): TuftSite[] => {
  if (lod === 0) return [...core, ...shell];
  if (lod === 2) return buildLod2Tufts(lobe, meanR);
  const total = core.length + shell.length;
  const desired = Math.max(1, Math.min(shell.length, Math.floor(total * 0.19)));
  if (desired === 1) {
    return [
      {
        pos: lobe.center,
        scale: 1,
        seed: worldBlockHash(lobe.treeId, lobe.lobeIndex, 0, 0x223),
        droop: false,
      },
    ];
  }
  const out: TuftSite[] = [];
  const step = shell.length / desired;
  for (let i = 0; i < desired; i += 1) {
    out.push(shell[Math.min(shell.length - 1, Math.floor((i + 0.5) * step))]!);
  }
  return out;
};

const buildLobeTufts = (lobe: CrownLobe, lod: 0 | 1 | 2): TuftSite[] => {
  const [rx, ry, rz] = lobe.extent;
  const meanR = (rx + ry + rz) / 3;
  if (lod === 2) return buildLod2Tufts(lobe, meanR);
  const surfaceArea =
    4 *
    Math.PI *
    Math.pow(
      (Math.pow(rx * ry, 1.6) + Math.pow(rx * rz, 1.6) + Math.pow(ry * rz, 1.6)) / 3,
      1 / 1.6,
    );
  const horizR = Math.max(rx, rz);
  const hangingLobe = lobe.droopM > 0 && ry > horizR * 1.4;
  const minShell = horizR < 1.05 ? 5 : 8;
  const fullShell = Math.max(
    minShell,
    Math.min(44, Math.round((surfaceArea / 4.4) * lobe.density)),
  );
  const coreCount = meanR >= 3.4 ? 2 : 1;
  const core: TuftSite[] = [];
  for (let i = 0; i < coreCount; i += 1) {
    const seed = worldBlockHash(lobe.treeId, lobe.lobeIndex, i, 0x109);
    const ox = (hashFloat(seed, 1, 0, 11) - 0.5) * rx * 0.34;
    const oy = (hashFloat(seed, 2, 0, 13) - 0.5) * ry * 0.28;
    const oz = (hashFloat(seed, 3, 0, 17) - 0.5) * rz * 0.34;
    const rot = rotateVecByQuat([ox, oy, oz], lobe.orientation);
    core.push({
      pos: [lobe.center[0] + rot[0], lobe.center[1] + rot[1], lobe.center[2] + rot[2]],
      scale: 1.04,
      seed,
      droop: hangingLobe,
    });
  }
  const shell: TuftSite[] = [];
  for (let i = 0; i < fullShell; i += 1) {
    const seed = worldBlockHash(lobe.treeId, lobe.lobeIndex, coreCount + i, 0x211);
    const yFrac = 1 - ((i + 0.5) / fullShell) * 2;
    const rHoriz = Math.sqrt(Math.max(0, 1 - yFrac * yFrac));
    const phi = i * GOLDEN_ANGLE + hashFloat(seed, 4, 0, 19) * 0.55;
    const shellR = 0.58 + hashFloat(seed, 5, 0, 23) * 0.24;
    const local: Vec3Tuple = [
      Math.cos(phi) * rHoriz * rx * shellR,
      yFrac * ry * shellR,
      Math.sin(phi) * rHoriz * rz * shellR,
    ];
    const rot = rotateVecByQuat(local, lobe.orientation);
    shell.push({
      pos: [lobe.center[0] + rot[0], lobe.center[1] + rot[1], lobe.center[2] + rot[2]],
      scale: 0.88 + hashFloat(seed, 6, 0, 29) * 0.26,
      seed,
      droop: hangingLobe,
    });
  }
  const selected = selectLodTufts(lobe, meanR, core, shell, lod);
  appendDroopTufts(selected, lobe, lod);
  return selected;
};

const computeDomeNormal = (p: Vec3Tuple, lobe: CrownLobe): Vec3Tuple => {
  const dx = (p[0] - lobe.center[0]) / Math.max(0.35, lobe.extent[0]);
  const dy = (p[1] - lobe.center[1]) / Math.max(0.35, lobe.extent[1]) + 0.22;
  const dz = (p[2] - lobe.center[2]) / Math.max(0.35, lobe.extent[2]);
  const len = Math.hypot(dx, dy, dz);
  if (len < 1e-5) return [0, 1, 0];
  return [dx / len, dy / len, dz / len];
};

const blendDomeNormal = (cardNormal: Vec3Tuple, dome: Vec3Tuple): Vec3Tuple => {
  const nx = cardNormal[0] * (1 - DOME_BLEND) + dome[0] * DOME_BLEND;
  const ny = cardNormal[1] * (1 - DOME_BLEND) + dome[1] * DOME_BLEND;
  const nz = cardNormal[2] * (1 - DOME_BLEND) + dome[2] * DOME_BLEND;
  const len = Math.hypot(nx, ny, nz);
  if (len < 1e-5) return dome;
  return [nx / len, ny / len, nz / len];
};

const interLobeFactor = (p: Vec3Tuple, own: CrownLobe, siblings: readonly CrownLobe[]): number => {
  let factor = 1;
  for (const other of siblings) {
    if (other === own) continue;
    const dx = (p[0] - other.center[0]) / Math.max(0.5, other.extent[0]);
    const dy = (p[1] - other.center[1]) / Math.max(0.5, other.extent[1]);
    const dz = (p[2] - other.center[2]) / Math.max(0.5, other.extent[2]);
    const d2 = dx * dx + dy * dy + dz * dz;
    if (d2 < 0.72) factor *= 0.86;
  }
  return Math.max(0.68, factor);
};

interface CardAxes {
  readonly right: Vec3Tuple;
  readonly up: Vec3Tuple;
  readonly normal: Vec3Tuple;
}

const buildCardAxes = (site: TuftSite, lobe: CrownLobe, pairIndex: 0 | 1): CardAxes => {
  const baseAz = hashFloat(site.seed, 10, 0, 0x503) * Math.PI * 2;
  const az = pairIndex === 0 ? baseAz : baseAz + 1.38 + hashFloat(site.seed, 11, 1, 0x509) * 0.34;
  const ca = Math.cos(az);
  const sa = Math.sin(az);
  if (site.droop) {
    const right: Vec3Tuple = [ca, 0, sa];
    const horizV: Vec3Tuple = [-sa, 0, ca];
    const tilt =
      (pairIndex === 0 ? 1 : -1) * (0.08 + hashFloat(site.seed, 12, pairIndex, 0x521) * 0.08);
    const ct = Math.cos(tilt);
    const st = Math.sin(tilt);
    const up: Vec3Tuple = [horizV[0] * st, ct, horizV[2] * st];
    const normal: Vec3Tuple = [horizV[0] * ct, -st, horizV[2] * ct];
    return { right, up, normal };
  }
  if (lobe.extent[1] < 0.7) {
    const right: Vec3Tuple = [ca, 0, sa];
    const horizV: Vec3Tuple = [-sa, 0, ca];
    const tilt =
      pairIndex === 0
        ? 0.22 + hashFloat(site.seed, 12, pairIndex, 0x521) * 0.14
        : -(0.38 + hashFloat(site.seed, 12, pairIndex, 0x521) * 0.16);
    const ct = Math.cos(tilt);
    const st = Math.sin(tilt);
    const up: Vec3Tuple = [horizV[0] * ct, st, horizV[2] * ct];
    const normal: Vec3Tuple = [-horizV[0] * st, ct, -horizV[2] * st];
    return { right, up, normal };
  }
  const dome = computeDomeNormal(site.pos, lobe);
  const ref: Vec3Tuple = Math.abs(dome[1]) < 0.9 ? [0, 1, 0] : [1, 0, 0];
  const ux0 = ref[1] * dome[2] - ref[2] * dome[1];
  const uy0 = ref[2] * dome[0] - ref[0] * dome[2];
  const uz0 = ref[0] * dome[1] - ref[1] * dome[0];
  const uLen = Math.hypot(ux0, uy0, uz0) || 1;
  const u0: Vec3Tuple = [ux0 / uLen, uy0 / uLen, uz0 / uLen];
  const v0: Vec3Tuple = [
    dome[1] * u0[2] - dome[2] * u0[1],
    dome[2] * u0[0] - dome[0] * u0[2],
    dome[0] * u0[1] - dome[1] * u0[0],
  ];
  const right: Vec3Tuple = [
    u0[0] * ca + v0[0] * sa,
    u0[1] * ca + v0[1] * sa,
    u0[2] * ca + v0[2] * sa,
  ];
  const tangV: Vec3Tuple = [
    -u0[0] * sa + v0[0] * ca,
    -u0[1] * sa + v0[1] * ca,
    -u0[2] * sa + v0[2] * ca,
  ];
  const tilt =
    (pairIndex === 0 ? 1 : -1) * (0.52 + hashFloat(site.seed, 12, pairIndex, 0x521) * 0.32);
  const ct = Math.cos(tilt);
  const st = Math.sin(tilt);
  const up: Vec3Tuple = [
    tangV[0] * ct + dome[0] * st,
    tangV[1] * ct + dome[1] * st,
    tangV[2] * ct + dome[2] * st,
  ];
  const normal: Vec3Tuple = [
    dome[0] * ct - tangV[0] * st,
    dome[1] * ct - tangV[1] * st,
    dome[2] * ct - tangV[2] * st,
  ];
  return { right, up, normal };
};

const cardUvCorners = (
  rect: readonly [number, number, number, number],
  seed: number,
  upright = false,
): readonly (readonly [number, number])[] => {
  const [u0, v0, u1, v1] = rect;
  const flipU = (seed & 1) === 1;
  const flipV = !upright && ((seed >>> 1) & 1) === 1;
  const rot90 = !upright && ((seed >>> 2) & 1) === 1;
  const ua = flipU ? u1 : u0;
  const ub = flipU ? u0 : u1;
  const va = flipV ? v1 : v0;
  const vb = flipV ? v0 : v1;
  const pts: readonly (readonly [number, number])[] = [
    [ua, vb],
    [ub, vb],
    [ub, va],
    [ua, va],
  ];
  return rot90 ? [pts[1]!, pts[2]!, pts[3]!, pts[0]!] : pts;
};

interface EmitTarget {
  readonly positions: number[];
  readonly normals: number[];
  readonly uvs: number[];
  readonly uv1: number[];
  readonly colors: ReturnType<typeof createVertexColorWriter>;
  readonly lightBake: number[];
  readonly indices: number[];
}

const emitCardQuad = (
  dst: EmitTarget,
  lobe: CrownLobe,
  siblings: readonly CrownLobe[],
  site: TuftSite,
  axes: CardAxes,
  halfW: number,
  halfH: number,
  rect: readonly [number, number, number, number],
  tint: readonly [number, number, number],
  options: CrownClusterEmitOptions,
  pairIndex: 0 | 1,
): void => {
  const corners: readonly (readonly [number, number])[] = [
    [-halfW, -halfH],
    [halfW, -halfH],
    [halfW, halfH],
    [-halfW, halfH],
  ];
  const uvs = cardUvCorners(rect, site.seed ^ (pairIndex * 7), site.droop);
  const base = dst.positions.length / 3;
  const [rx, ry, rz] = lobe.extent;
  for (let i = 0; i < 4; i += 1) {
    const [cu, cv] = corners[i]!;
    const px = site.pos[0] + axes.right[0] * cu + axes.up[0] * cv;
    const py = site.pos[1] + axes.right[1] * cu + axes.up[1] * cv;
    const pz = site.pos[2] + axes.right[2] * cu + axes.up[2] * cv;
    const p: Vec3Tuple = [px, py, pz];
    const dome = computeDomeNormal(p, lobe);
    const norm = blendDomeNormal(axes.normal, dome);
    const rNorm = Math.hypot(
      (px - lobe.center[0]) / Math.max(0.4, rx),
      (py - lobe.center[1]) / Math.max(0.4, ry),
      (pz - lobe.center[2]) / Math.max(0.4, rz),
    );
    const radialAo = 0.62 + 0.38 * smoothstep(0, 1.05, rNorm);
    const vertAo = 0.8 + 0.2 * clamp01(((py - lobe.center[1]) / Math.max(0.4, ry) + 1) * 0.5);
    const occ = options.sampleOcclusion?.(px, py, pz);
    const skyMul = occ ? 0.78 + 0.22 * occ.sky : 1;
    const contactMul = occ ? occ.contactDark : 1;
    const sibMul = interLobeFactor(p, lobe, siblings);
    const ao = Math.max(0.36, Math.min(1, radialAo * vertAo * contactMul * sibMul));
    const shadeR = Math.min(1, tint[0] * skyMul);
    const shadeG = Math.min(1, tint[1] * skyMul);
    const shadeB = Math.min(1, tint[2] * skyMul);
    const [su1, sv1] = packClusterSwayUv1(py, lobe.baseY);
    dst.positions.push(px, py, pz);
    dst.normals.push(norm[0], norm[1], norm[2]);
    dst.uvs.push(uvs[i]![0], uvs[i]![1]);
    dst.uv1.push(su1, sv1);
    dst.colors.corner(linearFactor(shadeR, shadeG, shadeB), ao, 1);
  }
  options.sampleLightBake?.(dst.positions, axes.normal, dst.lightBake, base * 3);
  dst.indices.push(base, base + 1, base + 2, base, base + 2, base + 3);
};

const cardHalfExtents = (
  lobe: CrownLobe,
  site: TuftSite,
  lod: 0 | 1 | 2,
  sqrtAspect: number,
  flatYScale: number,
): readonly [number, number] => {
  const [rx, ry, rz] = lobe.extent;
  const meanR = (rx + ry + rz) / 3;
  const horizR = Math.max(rx, rz);
  if (lod === 2) {
    const mult = meanR >= 2.8 ? 1.1 : 1.28;
    const halfW = horizR * mult * sqrtAspect;
    const halfH = (Math.max(ry * (mult + 0.08), horizR * (mult - 0.1)) / sqrtAspect) * flatYScale;
    return [halfW, halfH];
  }
  const rawSpan = Math.min(2.58, meanR * 0.7 + 0.68);
  const clampedSpan =
    horizR < 1.05
      ? Math.max(0.72, Math.min(rawSpan, horizR * 1.65 + 0.15))
      : Math.max(1.74, rawSpan);
  const baseSpan = clampedSpan * (lod === 1 ? 1.58 : 1);
  const halfSpan = baseSpan * site.scale * 0.5;
  const rawW = lod === 1 ? Math.max(halfSpan, horizR * 0.96) : halfSpan;
  const halfW = rawW * sqrtAspect * (site.droop ? 0.56 : 1);
  const rawH = lod === 1 ? Math.max(halfSpan, ry * 1.04) : halfSpan;
  const halfH = (rawH / sqrtAspect) * (site.droop ? 1.52 : flatYScale);
  return [halfW, halfH];
};

const emitLobeCluster = (
  dst: EmitTarget,
  lobe: CrownLobe,
  siblings: readonly CrownLobe[],
  options: CrownClusterEmitOptions,
): void => {
  const mat = options.resolveSpecies(lobe.species);
  if (!mat) return;
  const sqrtAspect = Math.sqrt(mat.aspect ?? 1);
  const flatYScale = lobe.extent[1] < 0.7 ? Math.max(0.56, lobe.extent[1] / 0.8) : 1;
  const tint = computeLobeColorTint(mat.meanLinearRgb, lobe.treeId, lobe.lobeIndex);
  const tufts = buildLobeTufts(lobe, options.lod);
  for (const site of tufts) {
    if (options.sampleOcclusion?.(site.pos[0], site.pos[1], site.pos[2]).blocked) continue;
    const [halfW, halfH] = cardHalfExtents(lobe, site, options.lod, sqrtAspect, flatYScale);
    for (const pair of [0, 1] as const) {
      const axes = buildCardAxes(site, lobe, pair);
      emitCardQuad(dst, lobe, siblings, site, axes, halfW, halfH, mat.rect, tint, options, pair);
    }
  }
};

/**
 * Single canonical crown-lobe leaf cluster emitter shared by standalone structures and streamed
 * world chunks across LOD0, LOD1, and LOD2.
 */
export const emitCrownClusterMesh = (
  lobes: readonly CrownLobe[],
  options: CrownClusterEmitOptions,
): CrownClusterMeshBuffer | null => {
  if (lobes.length === 0) return null;
  const dst: EmitTarget = {
    positions: [],
    normals: [],
    uvs: [],
    uv1: [],
    colors: createVertexColorWriter(options.colorChannels),
    lightBake: [],
    indices: [],
  };
  const byTree = new Map<number, CrownLobe[]>();
  for (const lobe of lobes) {
    const group = byTree.get(lobe.treeId);
    if (group) group.push(lobe);
    else byTree.set(lobe.treeId, [lobe]);
  }
  for (const lobe of lobes) {
    emitLobeCluster(dst, lobe, byTree.get(lobe.treeId)!, options);
  }
  if (dst.indices.length === 0) return null;
  return {
    positions: dst.positions,
    normals: dst.normals,
    uvs: dst.uvs,
    uv1: dst.uv1,
    colors: dst.colors.finish(),
    lightBake: dst.lightBake,
    indices: dst.indices,
  };
};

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
  return len > 1e-6 ? normalizeVec3([x, y, z]) : [0, 1, 0];
};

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

const CROWN_TILE_PX = DEFAULT_ASHFOX_SETTINGS.blocks.tilePx;

const crownGridDims = (count: number): { readonly cols: number; readonly rows: number } => {
  let maxCols = 1;
  while (maxCols < Math.max(1, count)) maxCols *= 2;
  let best = { cols: 1, rows: maxCols };
  for (let cols = 1; cols <= maxCols; cols *= 2) {
    let rows = 1;
    while (rows < Math.ceil(count / cols)) rows *= 2;
    const area = cols * rows;
    const bestArea = best.cols * best.rows;
    if (
      area < bestArea ||
      (area === bestArea &&
        Math.abs(Math.log2(cols / rows)) < Math.abs(Math.log2(best.cols / best.rows)))
    ) {
      best = { cols, rows };
    }
  }
  return best;
};

const createSolidWhiteTile = (): ReturnType<typeof cachedStructureTile> => {
  const n = CROWN_TILE_PX;
  const count = n * n;
  const rgba = new Uint8Array(count * 4);
  const alphaMask = new Uint8Array(count);
  const ao = new Float32Array(count).fill(1);
  const roughness = new Float32Array(count).fill(0.88);
  const metallic = new Float32Array(count);
  const height = new Float32Array(count).fill(0.005);
  const normals = new Float32Array(count * 3);
  const pad = 8;
  for (let y = 0; y < n; y += 1) {
    for (let x = 0; x < n; x += 1) {
      const i = y * n + x;
      normals[i * 3 + 2] = 1;
      if (x >= pad && x < n - pad && y >= pad && y < n - pad) {
        rgba[i * 4] = 255;
        rgba[i * 4 + 1] = 255;
        rgba[i * 4 + 2] = 255;
        rgba[i * 4 + 3] = 255;
        alphaMask[i] = 255;
      }
    }
  }
  return {
    size: n,
    reliefDepthM: 0.01,
    rgba: publishReadonly(rgba),
    alphaMask: publishReadonly(alphaMask),
    ao: publishReadonly(ao),
    roughness: publishReadonly(roughness),
    metallic: publishReadonly(metallic),
    height: publishReadonly(height),
    normals: publishReadonly(normals),
  };
};

const getSolidWhiteTile = createLazyValue(createSolidWhiteTile);

const packCrownAtlas = (
  catalog: SurfaceCatalog,
  tileIds: readonly string[],
): {
  readonly texture: TextureAsset;
  readonly rects: ReadonlyMap<string, readonly [number, number, number, number]>;
} => {
  const sorted = [...new Set(tileIds)].sort(compareText);
  // Reserve the bottom-right cell for a solid white opaque tile so LOD2 can combine trunk and
  // crown cluster cards in a single draw call without any cube fallback.
  const { cols, rows } = crownGridDims(sorted.length + 1);
  const width = cols * CROWN_TILE_PX;
  const height = rows * CROWN_TILE_PX;
  const maxRelief = Math.max(
    0.01,
    ...sorted.map((id) => surfaceOf(catalog, id).recipe.value.relief),
  );
  const sheet = createStructureTextureSheet(width, height, 0, maxRelief);
  const rects = new Map<string, readonly [number, number, number, number]>();
  const insetU = 0.5 / width;
  const insetV = 0.5 / height;
  for (let i = 0; i < sorted.length; i += 1) {
    const id = sorted[i]!;
    const col = i % cols;
    const row = Math.floor(i / cols);
    sheet.blit(
      cachedStructureTile(catalog, id, CROWN_TILE_PX),
      col * CROWN_TILE_PX,
      row * CROWN_TILE_PX,
      0,
    );
    rects.set(id, [
      col / cols + insetU,
      row / rows + insetV,
      (col + 1) / cols - insetU,
      (row + 1) / rows - insetV,
    ]);
  }
  sheet.blit(getSolidWhiteTile(), (cols - 1) * CROWN_TILE_PX, (rows - 1) * CROWN_TILE_PX, 0);
  const encoded = sheet.encode('struct_crown_cutout', 'cutout', false);
  const { raster: _omitted, ...withoutRaster } = encoded;
  const texture: TextureAsset = { ...withoutRaster, sampling: 'linear', renderSides: 'double' };
  return { texture, rects };
};

const SPECIES_ASPECT: Readonly<Record<string, number>> = {
  willow_leaves: 0.72,
  moss_vine_leaves: 0.75,
  conifer_leaves: 1.18,
  spruce_leaves: 1.18,
  spruce_snow_leaves: 1.18,
  acacia_leaves: 1.25,
  palm_leaves: 1.2,
};

const meanLinearForSurface = (
  catalog: SurfaceCatalog,
  tileId: string,
): readonly [number, number, number] => {
  const ramp = surfaceOf(catalog, tileId).recipe.value.ramp;
  const hex = ramp[Math.floor(ramp.length / 2)]!;
  return toLinear(srgbFromHex(hex));
};

const limbContactDark = (
  hierarchy: NonNullable<StructureGrid['treeHierarchy']>,
  px: number,
  py: number,
  pz: number,
): number => {
  for (const limb of hierarchy.limbs) {
    for (const s of limb.samples) {
      const d2 = (px - s.pos[0]) ** 2 + (py - s.pos[1]) ** 2 + (pz - s.pos[2]) ** 2;
      if (d2 <= (s.radius + 0.65) ** 2) return 0.82;
    }
  }
  return 1;
};

const sampleGridOcclusion = (
  grid: StructureGrid,
  lighting: StructureLightingField,
  maxY: number,
  px: number,
  py: number,
  pz: number,
): CrownVertexOcclusion => {
  const [w, h, d] = grid.size;
  const oy = grid.originY ?? 0;
  const gx = Math.floor(px + w * 0.5);
  const gy = Math.floor(py - oy);
  const gz = Math.floor(pz + d * 0.5);
  if (gx < 0 || gx >= w || gy < 0 || gy >= Math.min(h, maxY) || gz < 0 || gz >= d) {
    return { sky: 1, contactDark: 1, blocked: false };
  }
  const idx = (gy * d + gz) * w + gx;
  const sky = lighting.sky[idx]! / 255;
  let contactDark = 1;
  for (const [dx, dy, dz] of DIR_OFFSETS6) {
    const [nx, ny, nz] = [gx + dx, gy + dy, gz + dz];
    if (nx < 0 || nx >= w || ny < 0 || ny >= h || nz < 0 || nz >= d) continue;
    const nv = grid.voxels[(ny * d + nz) * w + nx]!;
    if (nv <= 0) continue;
    const nd = grid.states[nv]!.descriptor;
    if (nd.bark || nd.solidOpaque) {
      contactDark = 0.8;
      break;
    }
  }
  if (contactDark === 1 && grid.treeHierarchy) {
    contactDark = limbContactDark(grid.treeHierarchy, px, py, pz);
  }
  return { sky, contactDark, blocked: false };
};

const buildSpeciesInfoMap = (
  catalog: SurfaceCatalog,
  blockToTile: ReadonlyMap<string, string>,
  rects: ReadonlyMap<string, readonly [number, number, number, number]>,
): ReadonlyMap<string, CrownSpeciesMaterialInfo> => {
  const speciesInfo = new Map<string, CrownSpeciesMaterialInfo>();
  for (const [block, tileId] of blockToTile) {
    const rect = rects.get(tileId);
    if (!rect) continue;
    speciesInfo.set(block, {
      rect,
      meanLinearRgb: meanLinearForSurface(catalog, tileId),
      aspect: SPECIES_ASPECT[block],
    });
  }
  return speciesInfo;
};

const resolveFoliageBlockTiles = (
  grid: StructureGrid,
  lobes: readonly { readonly species: string }[],
): { readonly blockToTile: ReadonlyMap<string, string>; readonly tileIds: readonly string[] } => {
  const blockToTile = new Map<string, string>();
  for (const state of grid.states) {
    if (state.descriptor.foliage && !blockToTile.has(state.block)) {
      blockToTile.set(state.block, state.descriptor.side);
    }
  }
  const tileIds: string[] = [];
  for (const lobe of lobes) {
    const tileId = blockToTile.get(lobe.species);
    if (tileId) tileIds.push(tileId);
  }
  return { blockToTile, tileIds };
};

/**
 * Emits crown-lobe leaf cluster cards for a standalone structure using the shared `CrownLobe`
 * representation and `emitCrownClusterMesh` emitter across LOD0, LOD1, and LOD2.
 */
export const emitStructureCrownBatch = (
  catalog: SurfaceCatalog,
  grid: StructureGrid,
  lighting: StructureLightingField,
  lod: 0 | 1 | 2,
  maxY: number = grid.size[1],
): {
  readonly batch: StructureBakedBatch | null;
  readonly textures: Readonly<Record<string, TextureAsset>>;
} => {
  if (lod === 2 && !grid.treeHierarchy && grid.auditProfile !== 'tree') {
    return { batch: null, textures: {} };
  }
  const rawLobes = extractStructureCrownLobes(grid);
  if (rawLobes.length === 0) return { batch: null, textures: {} };
  const clipMaxY = maxY + (grid.originY ?? 0);
  const lobes = rawLobes.filter((l) => l.center[1] - l.extent[1] < clipMaxY);
  if (lobes.length === 0) return { batch: null, textures: {} };

  const { blockToTile, tileIds } = resolveFoliageBlockTiles(grid, lobes);
  if (tileIds.length === 0) return { batch: null, textures: {} };

  // Share one canonical power-of-two 128px-grid leaf cluster atlas across LOD0, LOD1, and LOD2.
  const packed = packCrownAtlas(catalog, tileIds);
  const speciesInfo = buildSpeciesInfoMap(catalog, blockToTile, packed.rects);

  const mesh = emitCrownClusterMesh(lobes, {
    lod,
    colorChannels: 3,
    resolveSpecies: (sp) => speciesInfo.get(sp) ?? null,
    sampleOcclusion: (x, y, z) => sampleGridOcclusion(grid, lighting, maxY, x, y, z),
  });
  if (!mesh) return { batch: null, textures: {} };
  return {
    batch: {
      layer: 'cutout',
      isFoliage: true,
      textureId: packed.texture.id,
      pomBounds: [],
      positions: mesh.positions,
      normals: mesh.normals,
      uvs: mesh.uvs,
      uv1: mesh.uv1,
      colors: Array.from(mesh.colors.values),
      indices: mesh.indices,
    },
    textures: { [packed.texture.id]: packed.texture },
  };
};

const sampleGridSky = (
  grid: StructureGrid,
  lighting: StructureLightingField,
  x: number,
  y: number,
  z: number,
): number => {
  const [w, h, d] = grid.size;
  const gx = Math.max(0, Math.min(w - 1, Math.floor(x + w * 0.5)));
  const gy = Math.max(0, Math.min(h - 1, Math.floor(y - (grid.originY ?? 0))));
  const gz = Math.max(0, Math.min(d - 1, Math.floor(z + d * 0.5)));
  return 0.42 + 0.58 * (lighting.sky[(gy * d + gz) * w + gx]! / 255);
};

const resolveBarkLinearRgb = (
  catalog: SurfaceCatalog | undefined,
  barkSurface: string,
  cache: Map<string, readonly [number, number, number]>,
): readonly [number, number, number] => {
  const hit = cache.get(barkSurface);
  if (hit) return hit;
  const srgb = catalog ? tileMeanSrgb(barkSurface, catalog) : null;
  const rgb: readonly [number, number, number] = srgb
    ? [srgbChannelToLinear(srgb[0]), srgbChannelToLinear(srgb[1]), srgbChannelToLinear(srgb[2])]
    : [0.16, 0.11, 0.07];
  cache.set(barkSurface, rgb);
  return rgb;
};

/**
 * Emits tapered wood geometry from `grid.treeHierarchy` into a structure `BatchStore`.
 * For `horizon = false` (LOD0/LOD1), routes into per-bark opaque textured batches; for
 * `horizon = true` (LOD2), routes into the single untextured vertex-colored batch so
 * `lodEmit.ts` merges trunk + boughs + crown into one LOD2 draw call.
 */
export const emitStructureTreeWood = (
  grid: StructureGrid,
  lighting: StructureLightingField,
  store: BatchStore,
  lod: 0 | 1 | 2,
  maxY: number,
  horizon: boolean,
  catalog?: SurfaceCatalog,
): number => {
  const hierarchy = grid.treeHierarchy;
  if (!hierarchy || hierarchy.limbs.length === 0) return 0;
  const originY = grid.originY ?? 0;
  const yShift = -originY;
  const clipMaxY = maxY + originY;
  const rgbCache = new Map<string, readonly [number, number, number]>();
  const horizonBatch = horizon
    ? store.getOrCreateRaw('opaque:', () => createBatchDraft('opaque', '', ''))
    : null;
  let quads = 0;
  emitTreeWoodQuads(
    hierarchy,
    { lod, unitSquareUv: true, maxY: clipMaxY, groundY: 0 },
    (limb, q) => {
      const batch = horizonBatch ?? store.get('opaque', limb.barkSurface);
      const base = batch.positions.length / 3;
      const midX = (q.p0[0] + q.p2[0]) * 0.5;
      const midY = (q.p0[1] + q.p2[1]) * 0.5;
      const midZ = (q.p0[2] + q.p2[2]) * 0.5;
      const sky = sampleGridSky(grid, lighting, midX, midY, midZ);
      const [br, bg, bb] = horizon
        ? resolveBarkLinearRgb(catalog, limb.barkSurface, rgbCache)
        : ([1, 1, 1] as const);
      const cBot = q.aoBottom * sky;
      const cTop = q.aoTop * sky;
      for (const [p, n, u, v, c] of [
        [q.p0, q.n0, q.u0, q.v0, cBot],
        [q.p1, q.n1, q.u1, q.v0, cBot],
        [q.p2, q.n2, q.u1, q.v1, cTop],
        [q.p3, q.n3, q.u0, q.v1, cTop],
      ] as const) {
        batch.positions.push3(p[0], p[1] + yShift, p[2]);
        batch.normals.push3(n[0], n[1], n[2]);
        batch.uvs.push2(u, v);
        batch.colors.push3(br * c, bg * c, bb * c);
      }
      batch.indices.pushQuadIndices(base, false);
      quads += 1;
    },
  );
  return quads;
};
