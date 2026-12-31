import { brickField, writeCell, cellIndices, readCell } from '../bricks';

import { ART_DIRECTION_CONTACT } from '../../../../../library/sdk/spec/artDirection';
import { WORLD_FACE_EDGE as edge } from '../../../../../library/sdk/spec/lightBake';
import { classifyContact, packFaceEdgeWord, remapFaceEdgeToUv } from '../../../math/faceEdge';
import { voxelAoLevel } from '../../../math/voxelAo';
import { CUBE_FACE_FRAMES, mapCubeFaces, type CubeFaceFrame } from '../../../model/scene';
import type { IntVec3 } from '../../../project/structure/contract';
import { emissionEmitsPointLight } from '../../../project/program/syntax/emission';
import { linearRgbToHex } from '../../../textures/colorSpace';
import { clamp01 } from '@ashfox/internal-contracts';
import {
  type PlayableLight,
  type StructureBakedBatch,
  type StructureGrid,
  type StructureLightingField,
  type StructureProduct,
} from '../contract';
import { collectInteriorLights } from '../meta/playable';
import {
  isUnexcavated,
  nativeVoxelAt,
  ROOM_INSIDE,
  ROOM_NEAR,
  roomFlagsAt,
  structureFrameOffset,
  voxelAt,
} from '../spatial';
import { type BlockDescriptor } from '../tiles';
import { cacheBlockState } from './atlasTiles';
import { rotateBox } from './shapes';
import { lightCoverage, voxelSky } from './occluder';

export const isInsideEnclosedRoom = (
  grid: StructureGrid,
  x: number,
  y: number,
  z: number,
): boolean => (roomFlagsAt(grid, x, y, z) & ROOM_INSIDE) !== 0;

export const isNearEnclosedRoom = (grid: StructureGrid, x: number, y: number, z: number): boolean =>
  (roomFlagsAt(grid, x, y, z) & ROOM_NEAR) !== 0;

/** Physical contact visibility reach in metres, from the shared art-direction contract. */
export const CONTACT_VISIBILITY_REACH_M = ART_DIRECTION_CONTACT.referenceScaleM;

/** Physical minimum contact/sky visibility floor, from the shared art-direction contract. */
const CONTACT_VISIBILITY_FLOOR = ART_DIRECTION_CONTACT.minVisibility;

const CONTACT_EPS = 1e-4;

/** Oriented occluder box in physical metres (axis-aligned or yaw-rotated around `pivot`). */
export interface OrientedOccluderBox {
  readonly from: readonly [number, number, number];
  readonly to: readonly [number, number, number];
  readonly pivot?: readonly [number, number, number];
  readonly cos?: number;
  readonly negSin?: number;
}

const CLIP_A = new Float64Array(24);
const REL_BUF = new Float64Array(12);

const nusseltQuadFactor = (
  rx: number,
  ry: number,
  rz: number,
  nx: number,
  ny: number,
  nz: number,
  q0x: number,
  q0y: number,
  q0z: number,
  q1x: number,
  q1y: number,
  q1z: number,
  q2x: number,
  q2y: number,
  q2z: number,
  q3x: number,
  q3y: number,
  q3z: number,
): number => {
  REL_BUF[0] = q0x - rx;
  REL_BUF[1] = q0y - ry;
  REL_BUF[2] = q0z - rz;
  REL_BUF[3] = q1x - rx;
  REL_BUF[4] = q1y - ry;
  REL_BUF[5] = q1z - rz;
  REL_BUF[6] = q2x - rx;
  REL_BUF[7] = q2y - ry;
  REL_BUF[8] = q2z - rz;
  REL_BUF[9] = q3x - rx;
  REL_BUF[10] = q3y - ry;
  REL_BUF[11] = q3z - rz;
  let polyLen = 0;
  for (let i = 0; i < 4; i += 1) {
    const ai = i * 3;
    const bi = ((i + 1) % 4) * 3;
    const ax = REL_BUF[ai]!;
    const ay = REL_BUF[ai + 1]!;
    const az = REL_BUF[ai + 2]!;
    const bx = REL_BUF[bi]!;
    const by = REL_BUF[bi + 1]!;
    const bz = REL_BUF[bi + 2]!;
    const da = ax * nx + ay * ny + az * nz;
    const db = bx * nx + by * ny + bz * nz;
    if (da >= 0) {
      const o = polyLen * 3;
      CLIP_A[o] = ax;
      CLIP_A[o + 1] = ay;
      CLIP_A[o + 2] = az;
      polyLen += 1;
    }
    if (da >= 0 !== db >= 0) {
      const t = da / (da - db);
      const o = polyLen * 3;
      CLIP_A[o] = ax + (bx - ax) * t;
      CLIP_A[o + 1] = ay + (by - ay) * t;
      CLIP_A[o + 2] = az + (bz - az) * t;
      polyLen += 1;
    }
  }
  if (polyLen < 3) return 0;
  let sum = 0;
  for (let i = 0; i < polyLen; i += 1) {
    const ai = i * 3;
    const bi = ((i + 1) % polyLen) * 3;
    const ax = CLIP_A[ai]!;
    const ay = CLIP_A[ai + 1]!;
    const az = CLIP_A[ai + 2]!;
    const bx = CLIP_A[bi]!;
    const by = CLIP_A[bi + 1]!;
    const bz = CLIP_A[bi + 2]!;
    const la = Math.hypot(ax, ay, az);
    const lb = Math.hypot(bx, by, bz);
    if (la < 1e-9 || lb < 1e-9) continue;
    const cx = ay * bz - az * by;
    const cy = az * bx - ax * bz;
    const cz = ax * by - ay * bx;
    const lc = Math.hypot(cx, cy, cz);
    if (lc < 1e-12) continue;
    const dotAb = Math.max(-1, Math.min(1, (ax * bx + ay * by + az * bz) / (la * lb)));
    sum += ((cx * nx + cy * ny + cz * nz) / lc) * Math.acos(dotAb);
  }
  return Math.min(1, Math.abs(sum) / (2 * Math.PI));
};

const occluderFaceFactor = (
  px: number,
  py: number,
  pz: number,
  nx: number,
  ny: number,
  nz: number,
  fnx: number,
  fny: number,
  fnz: number,
  q0x: number,
  q0y: number,
  q0z: number,
  q1x: number,
  q1y: number,
  q1z: number,
  q2x: number,
  q2y: number,
  q2z: number,
  q3x: number,
  q3y: number,
  q3z: number,
  flushFull: boolean,
): number => {
  const dPlane = (px - q0x) * fnx + (py - q0y) * fny + (pz - q0z) * fnz;
  if (dPlane < -CONTACT_EPS) return 0;
  if (flushFull && dPlane <= CONTACT_EPS && fnx * nx + fny * ny + fnz * nz < -0.999) {
    return 1;
  }
  const h0 = (q0x - px) * nx + (q0y - py) * ny + (q0z - pz) * nz;
  const h1 = (q1x - px) * nx + (q1y - py) * ny + (q1z - pz) * nz;
  const h2 = (q2x - px) * nx + (q2y - py) * ny + (q2z - pz) * nz;
  const h3 = (q3x - px) * nx + (q3y - py) * ny + (q3z - pz) * nz;
  if (Math.max(h0, h1, h2, h3) <= CONTACT_EPS) return 0;
  const bias = dPlane < CONTACT_EPS ? CONTACT_EPS - dPlane : 0;
  return nusseltQuadFactor(
    px + fnx * bias,
    py + fny * bias,
    pz + fnz * bias,
    nx,
    ny,
    nz,
    q0x,
    q0y,
    q0z,
    q1x,
    q1y,
    q1z,
    q2x,
    q2y,
    q2z,
    q3x,
    q3y,
    q3z,
  );
};

const isInsideSpan = (v: number, lo: number, hi: number): boolean =>
  v > lo + CONTACT_EPS && v < hi - CONTACT_EPS;

const OCC_DIRS = ['east', 'west', 'up', 'down', 'south', 'north'] as const;
const REACH_SQ = CONTACT_VISIBILITY_REACH_M * CONTACT_VISIBILITY_REACH_M;

const axisDist = (p: number, lo: number, hi: number): number =>
  p < lo ? lo - p : p > hi ? p - hi : 0;

const pickAxis = <T>(a: T, b: T, c: T, d: number): T => (d < 2 ? a : d < 4 ? b : c);

const aabbFaceOcc = (
  d: number,
  x0: number,
  y0: number,
  z0: number,
  x1: number,
  y1: number,
  z1: number,
  px: number,
  py: number,
  pz: number,
  nx: number,
  ny: number,
  nz: number,
  inX: boolean,
  inY: boolean,
  inZ: boolean,
): number => {
  const { normal: fn, corners: t } = CUBE_FACE_FRAMES[OCC_DIRS[d]!];
  const plane = (d & 1) === 0 ? pickAxis(x1, y1, z1, d) : pickAxis(x0, y0, z0, d);
  const pVal = pickAxis(px, py, pz, d);
  if ((pVal - plane) * (fn[0] + fn[1] + fn[2]) < -CONTACT_EPS) return 0;
  const flush = pickAxis(inY && inZ, inX && inZ, inX && inY, d);
  const cx = (i: number) => (t[i] ? x1 : x0);
  const cy = (i: number) => (t[i + 1] ? y1 : y0);
  const cz = (i: number) => (t[i + 2] ? z1 : z0);
  return occluderFaceFactor(
    px,
    py,
    pz,
    nx,
    ny,
    nz,
    fn[0],
    fn[1],
    fn[2],
    cx(0),
    cy(0),
    cz(0),
    cx(3),
    cy(3),
    cz(3),
    cx(6),
    cy(6),
    cz(6),
    cx(9),
    cy(9),
    cz(9),
    flush,
  );
};

/** Zero-allocation cosine-weighted hemisphere occlusion in `[0, 1]` from an AABB in physical metres. */
const aabbContactOcclusion = (
  x0: number,
  y0: number,
  z0: number,
  x1: number,
  y1: number,
  z1: number,
  px: number,
  py: number,
  pz: number,
  nx: number,
  ny: number,
  nz: number,
): number => {
  const dx = axisDist(px, x0, x1);
  const dy = axisDist(py, y0, y1);
  const dz = axisDist(pz, z0, z1);
  const distSq = dx * dx + dy * dy + dz * dz;
  if (distSq >= REACH_SQ) return 0;
  const fx = nx >= 0 ? x1 : x0;
  const fy = ny >= 0 ? y1 : y0;
  const fz = nz >= 0 ? z1 : z0;
  if ((fx - px) * nx + (fy - py) * ny + (fz - pz) * nz <= CONTACT_EPS) return 0;
  const inX = isInsideSpan(px, x0, x1);
  const inY = isInsideSpan(py, y0, y1);
  const inZ = isInsideSpan(pz, z0, z1);
  let occ = 0;
  for (let d = 0; d < 6; d += 1) {
    occ += aabbFaceOcc(d, x0, y0, z0, x1, y1, z1, px, py, pz, nx, ny, nz, inX, inY, inZ);
  }
  if (occ <= 0) return 0;
  const t = Math.sqrt(distSq) / CONTACT_VISIBILITY_REACH_M;
  return Math.min(1, occ) * (1 - t * t * (3 - 2 * t));
};

/**
 * Exact cosine-weighted hemisphere occlusion in `[0, 1]` from one oriented box in physical
 * metres, windowed smoothly to zero at `ART_DIRECTION_CONTACT.referenceScaleM`.
 */
export const boxContactOcclusion = (
  box: OrientedOccluderBox,
  px: number,
  py: number,
  pz: number,
  nx: number,
  ny: number,
  nz: number,
): number => {
  let lpx = px;
  let lpz = pz;
  let lnx = nx;
  let lnz = nz;
  const cos = box.cos ?? 1;
  const negSin = box.negSin ?? 0;
  if (box.pivot && (negSin !== 0 || cos !== 1)) {
    const rx = px - box.pivot[0];
    const rz = pz - box.pivot[2];
    lpx = box.pivot[0] + rx * cos - rz * negSin;
    lpz = box.pivot[2] + rx * negSin + rz * cos;
    lnx = nx * cos - nz * negSin;
    lnz = nx * negSin + nz * cos;
  }
  return aabbContactOcclusion(
    box.from[0],
    box.from[1],
    box.from[2],
    box.to[0],
    box.to[1],
    box.to[2],
    lpx,
    py,
    lpz,
    lnx,
    ny,
    lnz,
  );
};

/** Maps accumulated occlusion in `[0, 1]` to linear contact visibility floored at `minVisibility`. */
export const finalizeContactVisibility = (occlusion: number, strength = 1): number =>
  Math.max(CONTACT_VISIBILITY_FLOOR, 1 - clamp01(occlusion) * clamp01(strength));

/** Linear contact visibility for discrete voxel corner AO level `0..3`. */
const discreteContactVisibility = (level: number): number =>
  1 - (Math.min(3, Math.max(0, level)) / 3) * (1 - CONTACT_VISIBILITY_FLOOR);

const occluderAt = (
  grid: StructureGrid,
  descs: readonly BlockDescriptor[],
  x: number,
  y: number,
  z: number,
  maxY: number,
): 0 | 1 => {
  const size = grid.size;
  const w = size[0];
  const h = size[1];
  const d = size[2];
  const yLim = h < maxY ? h : maxY;
  if (x < 0 || x >= w || y < 0 || y >= yLim || z < 0 || z >= d) return 0;
  const idx = (y * d + z) * w + x;
  const v = readCell(grid.voxels, idx);
  if (v <= 0 || grid.customTags.has(idx)) return 0;
  const desc = descs[v]!;
  return lightCoverage(grid.states[v]!).closed === 1 && desc.layer !== 'emissive' && !desc.emissive
    ? 1
    : 0;
};

const aoCorner = (
  s1: 0 | 1,
  s2: 0 | 1,
  grid: StructureGrid,
  descs: readonly BlockDescriptor[],
  cx: number,
  cy: number,
  cz: number,
  maxY: number,
): number =>
  s1 === 1 && s2 === 1 ? 3 : voxelAoLevel(s1, s2, occluderAt(grid, descs, cx, cy, cz, maxY));

export const faceAo4 = (
  grid: StructureGrid,
  descs: readonly BlockDescriptor[],
  sx: number,
  sy: number,
  sz: number,
  uAxis: IntVec3,
  vAxis: IntVec3,
  maxY: number,
): number => {
  const ux = uAxis[0];
  const uy = uAxis[1];
  const uz = uAxis[2];
  const vx = vAxis[0];
  const vy = vAxis[1];
  const vz = vAxis[2];
  const nU = occluderAt(grid, descs, sx - ux, sy - uy, sz - uz, maxY);
  const pU = occluderAt(grid, descs, sx + ux, sy + uy, sz + uz, maxY);
  const nV = occluderAt(grid, descs, sx - vx, sy - vy, sz - vz, maxY);
  const pV = occluderAt(grid, descs, sx + vx, sy + vy, sz + vz, maxY);
  const ao0 = aoCorner(nU, nV, grid, descs, sx - ux - vx, sy - uy - vy, sz - uz - vz, maxY);
  const ao1 = aoCorner(pU, nV, grid, descs, sx + ux - vx, sy + uy - vy, sz + uz - vz, maxY);
  const ao2 = aoCorner(pU, pV, grid, descs, sx + ux + vx, sy + uy + vy, sz + uz + vz, maxY);
  const ao3 = aoCorner(nU, pV, grid, descs, sx - ux + vx, sy - uy + vy, sz - uz + vz, maxY);
  return (ao0 << 12) | (ao1 << 8) | (ao2 << 4) | ao3;
};

/** Writes one linear vertex color: the face occlusion factor times the corner AO factor. */
export const writeVertexShade = (
  out: number[],
  offset: number,
  fr: number,
  fg: number,
  fb: number,
  ao: number,
): void => {
  const factor = discreteContactVisibility(ao);
  out[offset] = clamp01(fr * factor);
  out[offset + 1] = clamp01(fg * factor);
  out[offset + 2] = clamp01(fb * factor);
};

type Mesh = Pick<StructureBakedBatch, 'positions' | 'normals' | 'uvs'>;

type P3 = readonly [number, number, number];

const artificial = { surfaceFlags: [] };

export interface SurfaceContact {
  readonly ground: number;
  readonly water: number;
}

function kind(grid: StructureGrid, p: P3, n: P3, d: P3, contact: SurfaceContact) {
  const x = p[0] + d[0],
    y = p[1] + d[1],
    z = p[2] + d[2];
  if (d[1] < 0) {
    if (p[1] === contact.water) return edge.kindWaterContact;
    if (p[1] === contact.ground) return edge.kindGroundContact;
  }
  const at = (a: number, b: number, c: number) => nativeVoxelAt(grid, a, b, c) - 1;
  const beside = at(x, y, z);
  const front = at(x + n[0], y + n[1], z + n[2]);
  const back = at(p[0] - n[0], p[1] - n[1], p[2] - n[2]);
  return classifyContact(artificial, front, beside, at(...p), d[1] < 0, back);
}

function lowestLayer(grid: StructureGrid) {
  const area = grid.size[0] * grid.size[2];
  for (const i of cellIndices(grid.voxels, 1))
    if (readCell(grid.voxels, i) > 0 && !grid.customTags.has(i)) return Math.floor(i / area);
  return 0;
}

// A face word has one class per side. Cut across a run only at a transition,
// then check the newly exposed sides too (different states can share a tile).
export function structureFaceSpans(grid: StructureGrid) {
  const contact = { ground: lowestLayer(grid), water: -1 };
  const cell: [number, number, number] = [0, 0, 0];
  function transition(
    frame: CubeFaceFrame,
    along: 1 | 2,
    start: number,
    length: number,
    low: number,
    breadth: number,
  ) {
    if (length === 1) return 0;
    const axis = frame.axes[along],
      side = frame.axes[along === 1 ? 2 : 1];
    const direction: [number, number, number] = [0, 0, 0];
    let cut = length;
    for (const sign of [-1, 1]) {
      direction[side] = sign;
      cell[side] = sign < 0 ? low : low + breadth - 1;
      cell[axis] = start;
      const first = kind(grid, cell, frame.normal, direction, contact);
      for (let i = 1; i < cut; i++) {
        cell[axis] = start + i;
        if (kind(grid, cell, frame.normal, direction, contact) !== first) cut = i;
      }
    }
    return cut === length ? 0 : cut;
  }
  return (
    frame: CubeFaceFrame,
    s: number,
    u: number,
    v: number,
    width: number,
    height: number,
    emit: (u: number, v: number, w: number, h: number) => void,
  ) => {
    cell[frame.axes[0]] = s;
    function visit(x: number, y: number, w: number, h: number): void {
      const dx = transition(frame, 1, x, w, y, h);
      if (dx) {
        visit(x, y, dx, h);
        visit(x + dx, y, w - dx, h);
        return;
      }
      const dy = transition(frame, 2, y, h, x, w);
      if (dy) {
        visit(x, y, w, dy);
        visit(x, y + dy, w, h - dy);
        return;
      }
      emit(x, y, w, h);
    }
    visit(u, v, width, height);
  };
}

// Resolve the actual UV axes after rotation, demotion and the final atlas collapse.
function quad(mesh: Mesh, i: number, origin: P3, grid: StructureGrid, contact: SurfaceContact) {
  const { positions: p, normals: n, uvs: uv } = mesh;
  const k = i * 3,
    j = i * 2;
  const normal: P3 = [n[k]!, n[k + 1]!, n[k + 2]!];
  const axis = (a: number, b: number) => Math.sign(p[k + b + a]! - p[k + a]!);
  const dir = (b: number): P3 => [axis(0, b), axis(1, b), axis(2, b)];
  const u = dir(3),
    v = dir(9);
  const span = (b: number) =>
    Math.max(...[0, 1, 2].map((a) => Math.abs(p[k + b + a]! - p[k + a]!)));
  // The mesher has made each side uniform. Sample just inside its midpoint.
  const sample = (b: number, d: P3) => {
    const cell = (a: number) =>
      Math.floor(
        (p[k + b + a]! + p[k + ((b + 3) % 12) + a]!) / 2 -
          origin[a]! -
          0.001 * (normal[a]! + d[a]!),
      );
    return kind(grid, [cell(0), cell(1), cell(2)], normal, d, contact);
  };
  const nu: P3 = [-u[0], -u[1], -u[2]],
    nv: P3 = [-v[0], -v[1], -v[2]];
  const rot = uv[j] === uv[j + 2];
  const word = packFaceEdgeWord(sample(9, nu), sample(3, u), sample(0, nv), sample(6, v));
  return remapFaceEdgeToUv(word, span(3), span(9), rot, uv[j + 1]! > uv[j + 7]!);
}

function sampleFace(mesh: Mesh, k: number, at: (a: number, side?: number) => number) {
  const axis = mesh.normals[k + 1] ? 1 : mesh.normals[k] ? 0 : 2;
  return at(axis) === at(axis, -1) ? undefined : axis * 2 + Number(mesh.normals[k + axis]! < 0);
}

export function structureFaceSampler(
  { grid, lighting }: Pick<StructureProduct, 'grid' | 'lighting'>,
  placement?: SurfaceContact,
) {
  const origin = structureFrameOffset(grid),
    contact = placement ?? { ground: lowestLayer(grid), water: -1 };
  const [w, h, d] = grid.size;
  // Only a direct sky seed reaches 255. Light can turn a corner under a roof, rain cannot.
  const skyAt = (x: number, y: number, z: number, face?: number) =>
    x < 0 || x >= w || y >= h || z < 0 || z >= d
      ? 255
      : y < 0
        ? 0
        : skyValue(lighting.sky, (y * d + z) * w + x, face);
  return (mesh: Mesh) => {
    const count = mesh.positions.length / 3;
    const faceEdge = new Uint8Array(2 * count),
      faceSt = new Uint8Array(2 * count);
    const access = new Float32Array(count);
    const exposure = new Float32Array(count);
    for (let i = 0; i + 3 < count; i += 4) {
      const data = quad(mesh, i, origin, grid, contact);
      const at = (a: number, side = 1) =>
        Math.floor(
          (mesh.positions[i * 3 + a]! + mesh.positions[i * 3 + 6 + a]!) / 2 -
            origin[a]! +
            mesh.normals[i * 3 + a]! * side * 0.001,
        );
      const y = at(1);
      const up = mesh.normals[i * 3 + 1]!;
      const sky = skyAt(at(0), y, at(2), sampleFace(mesh, 3 * i, at));
      let exposed = up >= 0 && sky === 255;
      // An outside face can sit flush with an awning. Check the air over its own
      // block too, unless the wall continues into the next block.
      if (exposed && up === 0) {
        const x = at(0, -1),
          z = at(2, -1);
        exposed = nativeVoxelAt(grid, x, y + 1, z) > 0 || skyAt(x, y + 1, z) === 255;
      }
      for (let v = i; v < i + 4; v++) {
        faceEdge.set(data.edge, 2 * v);
        faceSt.set(data.st, 2 * v);
        access[v] = sky / 255;
        exposure[v] = Number(exposed);
      }
    }
    return { faceEdge, faceSt, access, exposure };
  };
}

/** Geometry-only view of the canonical frames for lighting and mesh consumers. */
export const FACE_BASIS = CUBE_FACE_FRAMES;

export const FACE_CORNER_TABLE = mapCubeFaces((dir) => CUBE_FACE_FRAMES[dir].corners);

/** Authored fire intent shared by flicker and chimney smoke. */
export const HEARTH_LIGHT_KIND = 'hearth';

// A single glowing box locates the bulb. Whole blocks and distributed glows use the cell centre.
const bulbOffset = (desc: BlockDescriptor, state: StructureGrid['states'][number]) => {
  const glow = desc.boxes.filter((box) => (box.layer ?? desc.layer) === 'emissive');
  if (glow.length !== 1) return undefined;
  const { from, to } = rotateBox(glow[0]!, cacheBlockState(state).facing);
  return [(from[0] + to[0]) / 32, (from[1] + to[1]) / 32, (from[2] + to[2]) / 32] as const;
};

const precomputeStateProfiles = (grid: StructureGrid, descs: readonly BlockDescriptor[]) =>
  descs.map((desc, index) => {
    const emission = desc.emissive;
    if (!emissionEmitsPointLight(emission)) return null;
    return {
      kind: emission.kind,
      offset: bulbOffset(desc, grid.states[index]!),
      color: linearRgbToHex(emission.color),
      intensity: emission.intensity,
      radius: emission.radius,
    };
  });

type Sky = StructureLightingField['sky'];

// Descending discontinuities. The first opaque block closes the column.
// Only the four highest foliage cells can attenuate the direct beam.
function skyColumns(
  grid: StructureGrid,
  descs: readonly BlockDescriptor[],
  ids: readonly number[],
) {
  const area = grid.size[0] * grid.size[2];
  const columns = new Map<number, number[]>();
  for (const i of cellIndices(grid.voxels, 1)) {
    const v = readCell(grid.voxels, i);
    const desc = descs[v]!;
    const col = i % area,
      y = Math.floor(i / area);
    if (ids[v] && !grid.customTags.has(i)) columns.set(col, [y]);
    else if (desc.foliage || desc.clinging) {
      const layers = columns.get(col) ?? [-1];
      if (layers.length === 5) layers.splice(1, 1);
      layers.push(y);
      columns.set(col, layers);
    }
  }
  return columns;
}
function direct(layers: readonly number[] | undefined, y: number) {
  if (!layers) return 255;
  if (y <= layers[0]!) return 0;
  let light = 255;
  for (let i = layers.length - 1; i > 0 && layers[i]! >= y; i--) light -= 56;
  return Math.max(64, light);
}
export function skyValue(sky: Sky, i: number, face?: number) {
  const value = face === undefined ? undefined : sky.openings.get(i)?.[face];
  if (value !== undefined) return value;
  const [w, , d] = sky.diffuse.size;
  return Math.max(
    readCell(sky.diffuse, i),
    direct(sky.columns.get(i % (w * d)), Math.floor(i / (w * d))),
  );
}

function seedWindow(
  grid: StructureGrid,
  ids: readonly number[],
  columns: Sky['columns'],
  input: Uint32Array,
  [x0, y0, z0]: IntVec3,
  [width, height, depth]: IntVec3,
) {
  const [w, h, d] = grid.size;
  const layer = width * depth;
  const groundY = -(grid.originY ?? 0);
  for (let z = z0; z < z0 + depth; z++)
    for (let x = x0; x < x0 + width; x++) {
      const col = z * w + x;
      const layers = x >= 0 && x < w && z >= 0 && z < d ? columns.get(col) : undefined;
      let k = 2 * ((z - z0) * width + x - x0);
      for (let y = y0; y < y0 + height; y++, k += 2 * layer) {
        const i = y * w * d + col;
        const v = layers || y < groundY ? voxelAt(grid, x, y, z) : 0;
        const id =
          v > 0 && !grid.customTags.has(i) ? ids[v]! : Number(isUnexcavated(v, y, groundY));
        input[k] = id;
        input[k + 1] = id === 0 ? direct(layers, y) : Number(y + 1 === h) * 255;
      }
    }
}

// Transfer only columns in the shadow of a blocker. The private window
// includes the solver's entire support, including an exterior air column.
function bakeWindow(
  grid: StructureGrid,
  ids: readonly number[],
  columns: Sky['columns'],
  diffuse: Sky['diffuse'],
  openings: Map<number, Uint8Array>,
  lo: IntVec3,
  hi: IntVec3,
) {
  const { reach, api, reserve } = voxelSky();
  const [w, h, d] = grid.size;
  const x0 = Math.max(-1, lo[0] - reach),
    x1 = Math.min(w + 1, hi[0] + reach);
  const z0 = Math.max(-1, lo[2] - reach),
    z1 = Math.min(d + 1, hi[2] + reach);
  const y0 = Math.max(0, lo[1] - reach),
    y1 = Math.min(h, hi[1] + reach);
  const width = x1 - x0,
    depth = z1 - z0,
    height = y1 - y0;
  const layer = width * depth,
    bytes = 8 * layer * height;
  const ptr = reserve(bytes);
  const input = new Uint32Array(api.memory.buffer, ptr, bytes / 4);
  seedWindow(grid, ids, columns, input, [x0, y0, z0], [width, height, depth]);
  if (api.coverage(width, height, depth) !== 0)
    throw new RangeError('Invalid structure sky window');
  const output = new Uint8Array(api.memory.buffer, ptr, bytes);
  for (let z = lo[2]; z < hi[2]; z++)
    for (let x = lo[0]; x < hi[0]; x++) {
      const col = z * w + x;
      const layers = columns.get(col);
      if (!layers) continue;
      let j = 8 * ((lo[1] - y0) * layer + (z - z0) * width + x - x0);
      for (let y = lo[1]; y < hi[1]; y++, j += layer * 8) {
        const i = y * w * d + col;
        if (output[j]! > direct(layers, y)) writeCell(diffuse, i, output[j]!);
        const v = readCell(grid.voxels, i);
        if (v > 0 && ids[v]! > 1 && !grid.customTags.has(i))
          openings.set(i, output.slice(j + 1, j + 7));
      }
    }
}

function floodSkyLight(grid: StructureGrid, descs: readonly BlockDescriptor[]): Sky {
  const [w, , d] = grid.size;
  const ids = grid.states.map((s) => lightCoverage(s).id);
  const columns = skyColumns(grid, descs, ids);
  const diffuse = brickField(grid.size);
  const openings = new Map<number, Uint8Array>();
  const span = 48;
  const regions = new Map<number, number>();
  for (const [col, layers] of columns) {
    const key = Math.floor((col % w) / span) * span + Math.floor(col / w / span) * span * w;
    regions.set(key, Math.max(regions.get(key) ?? 0, layers[layers.length - 1]! + 1));
  }
  for (const [key, top] of regions) {
    const x = key % w,
      z = Math.floor(key / w);
    for (let y = 0; y < top; y += span)
      bakeWindow(
        grid,
        ids,
        columns,
        diffuse,
        openings,
        [x, y, z],
        [Math.min(w, x + span), Math.min(top, y + span), Math.min(d, z + span)],
      );
  }
  return { columns, diffuse, openings };
}

export const cellLightId = (x: number, y: number, z: number) => `light_${x}_${y}_${z}`;

/** Emits one runtime light descriptor per emitting block; nothing is baked into COLOR_0. */
export const collectBlockLights = (
  grid: StructureGrid,
  descs: readonly BlockDescriptor[],
): readonly PlayableLight[] => {
  const [w, , d] = grid.size;
  const [dx, dy, dz] = structureFrameOffset(grid);
  const stateProfiles = precomputeStateProfiles(grid, descs);
  const lights: PlayableLight[] = [];
  for (const idx of cellIndices(grid.voxels, 1)) {
    const active = stateProfiles[readCell(grid.voxels, idx)];
    if (!active) continue;
    const x = idx % w;
    const z = Math.floor(idx / w) % d;
    const y = Math.floor(idx / (w * d));
    const [ox, oy, oz] = active.offset ?? [0.5, 0.5, 0.5];
    lights.push({
      id: cellLightId(x, y, z),
      position: [x + ox + dx, y + oy + dy, z + oz + dz],
      color: active.color,
      intensity: active.intensity,
      radius: active.radius,
      kind: active.kind,
    });
  }
  return lights;
};

/**
 * Sky visibility (view-independent occlusion) plus the runtime light descriptors. Block,
 * torch, window and interior bounce light are never baked: the engine lights the structure
 * from the compiled light descriptors.
 */
export const computeStructureLighting = (
  grid: StructureGrid,
  descs: readonly BlockDescriptor[],
): {
  readonly lighting: StructureLightingField;
  readonly lights: readonly PlayableLight[];
} => {
  const sky = floodSkyLight(grid, descs);
  return {
    lighting: { size: grid.size, sky },
    lights: collectInteriorLights(grid, collectBlockLights(grid, descs)).initial,
  };
};

/** Occlusion floor for cells the sky never reaches (closed rooms, below ground). */
const SKY_OCCLUSION_FLOOR = CONTACT_VISIBILITY_FLOOR;

/** Linear sky-visibility occlusion in [SKY_OCCLUSION_FLOOR, 1]: a scalar, never a colour. */
export const sampleSkyVisibility = (
  lighting: StructureLightingField,
  x: number,
  y: number,
  z: number,
  reads?: Set<number>,
  face?: number,
): number => {
  const size = lighting.size;
  const w = size[0];
  const d = size[2];
  if (x < 0 || x >= w || y >= size[1] || z < 0 || z >= d) return 1;
  if (y < 0) return SKY_OCCLUSION_FLOOR;
  const at = (y * d + z) * w + x;
  reads?.add(at);
  const open = skyValue(lighting.sky, at, face) / 255;
  return SKY_OCCLUSION_FLOOR + (1 - SKY_OCCLUSION_FLOOR) * open;
};

/** Trilinear sky-visibility sample in block coordinates, shared by shell and sub-voxel interiors. */
export const sampleSkyVisibilitySmooth = (
  lighting: StructureLightingField,
  x: number,
  y: number,
  z: number,
  reads?: Set<number>,
): number => {
  const gx = x - 0.5;
  const gy = y - 0.5;
  const gz = z - 0.5;
  const x0 = Math.floor(gx);
  const y0 = Math.floor(gy);
  const z0 = Math.floor(gz);
  const fx = gx - x0;
  const fy = gy - y0;
  const fz = gz - z0;
  const s = (dx: number, dy: number, dz: number) =>
    sampleSkyVisibility(lighting, x0 + dx, y0 + dy, z0 + dz, reads);
  const c00 = s(0, 0, 0) * (1 - fx) + s(1, 0, 0) * fx;
  const c10 = s(0, 1, 0) * (1 - fx) + s(1, 1, 0) * fx;
  const c01 = s(0, 0, 1) * (1 - fx) + s(1, 0, 1) * fx;
  const c11 = s(0, 1, 1) * (1 - fx) + s(1, 1, 1) * fx;
  const c0 = c00 * (1 - fy) + c10 * fy;
  const c1 = c01 * (1 - fy) + c11 * fy;
  return c0 * (1 - fz) + c1 * fz;
};

export interface FaceShadeInfo {
  readonly aoCode: number;
  readonly flip: boolean;
  readonly skyByte: number;
  readonly colors: readonly number[];
}
