import { clamp01 } from '@ashfox/internal-contracts';
import { slerpQuat } from '../../../../animation/quat';
import { resolveTextureFilter } from '../../../../model/textureFilter';
import { encodeCanonicalPng } from '../../../../textures/textureRecipe/png';
import { createCanonicalTextureRaster } from '../../../../textures/textureRecipe/raster';
import { VFX_UNIT_SCALE, type VfxBlendMode } from '../../../../vfx/contract';
import { GltfBinaryWriter } from '../mesh/binary';
import { isMeshoptEncoderReady } from '../mesh/meshopt';
import type { VertexColorAttribute } from '../mesh/primitive';
import type { PositionBounds } from '../mesh/vertexLayout';
import type {
  GltfAnimation,
  GltfImage,
  GltfMaterial,
  GltfMesh,
  GltfNode,
  GltfSampler,
  GltfSkin,
} from '../contract';
import { createUnlitMaterial } from '../material/material';

export const UNIT_SCALE = VFX_UNIT_SCALE;

export interface VfxGlbState {
  readonly writer: GltfBinaryWriter;
  readonly nodes: GltfNode[];
  readonly rootNodes: number[];
  readonly meshes: GltfMesh[];
  readonly images: GltfImage[];
  readonly samplers: GltfSampler[];
  readonly materials: GltfMaterial[];
  readonly skins: GltfSkin[];
  readonly animations: GltfAnimation[];
  readonly floatCache: Map<string, number>;
}

export const createVfxGlbState = (): VfxGlbState => ({
  writer: new GltfBinaryWriter({ deferVertexCache: isMeshoptEncoderReady() }),
  nodes: [],
  rootNodes: [],
  meshes: [],
  images: [],
  samplers: [],
  materials: [],
  skins: [],
  animations: [],
  floatCache: new Map(),
});

const getOrAddFloatAccessor = (
  state: VfxGlbState,
  values: readonly number[],
  componentCount: 1 | 3 | 4,
  includeBounds: boolean,
): number => {
  if (values.length <= 24) {
    const key = `${componentCount}:${includeBounds ? 1 : 0}:${values.map((v) => Math.fround(v)).join(',')}`;
    const cached = state.floatCache.get(key);
    if (cached !== undefined) return cached;
    const acc = state.writer.addFloatAccessor(values, componentCount, includeBounds);
    state.floatCache.set(key, acc);
    return acc;
  }
  return state.writer.addFloatAccessor(values, componentCount, includeBounds);
};

export const uploadTextureImage = (
  state: VfxGlbState,
  name: string,
  width: number,
  height: number,
  rgba: Uint8Array,
): number => {
  const raster = createCanonicalTextureRaster(width, height, rgba);
  const png = encodeCanonicalPng(raster);
  const bufferView = state.writer.addBufferView(png);
  const imageIndex = state.images.length;
  state.images.push({ bufferView, mimeType: 'image/png', name });
  // Flipbook frames share one sheet, so the VFX preview and export never minify across frames.
  state.samplers.push({ ...resolveTextureFilter('linear', false), wrapS: 10497, wrapT: 10497 });
  return imageIndex;
};

export const addUnlitMaterial = (
  state: VfxGlbState,
  name: string,
  imageIndex: number | undefined,
  blendMode: VfxBlendMode,
  doubleSided: boolean,
  colorFactor: readonly [number, number, number, number] = [1, 1, 1, 1],
): number => {
  const matIndex = state.materials.length;
  const hasTint = colorFactor.some((v, idx) => Math.abs(v - 1) > 1e-4 || (idx === 3 && v < 0.9999));
  const baseColorFactor: readonly [number, number, number, number] | undefined = hasTint
    ? [
        Number(colorFactor[0].toFixed(4)),
        Number(colorFactor[1].toFixed(4)),
        Number(colorFactor[2].toFixed(4)),
        Number(clamp01(colorFactor[3]).toFixed(4)),
      ]
    : undefined;
  state.materials.push(
    createUnlitMaterial(name, imageIndex, blendMode, doubleSided, baseColorFactor),
  );
  return matIndex;
};

type Key = readonly number[];
type Quat4 = [number, number, number, number];

/** Value of a sorted track at `t`, interpolated the way the preview evaluator and glTF do. */
const sampleKeysAt = (
  times: readonly number[],
  keys: readonly Key[],
  t: number,
  interpolation: 'LINEAR' | 'STEP',
  rotation: boolean,
): Key => {
  if (t <= times[0]!) return keys[0]!;
  for (let i = 0; i < times.length - 1; i += 1) {
    const t0 = times[i]!;
    const t1 = times[i + 1]!;
    if (t >= t1) continue;
    const a = keys[i]!;
    if (interpolation === 'STEP' || t1 <= t0) return a;
    const u = (t - t0) / (t1 - t0);
    const b = keys[i + 1]!;
    if (rotation) return slerpQuat(a as Quat4, b as Quat4, u);
    return a.map((v, c) => v + (b[c]! - v) * u);
  }
  return keys[keys.length - 1]!;
};

/**
 * Clips a track to the clip's [0, ∞) timeline. A track with keys before t = 0 (a visibility
 * timeline whose first switch is at 0) would otherwise write negative sampler inputs, which
 * glTF forbids; the clipped track keeps the exact pose the evaluator shows at t = 0.
 */
export const clipTrackToClipStart = (
  times: readonly number[],
  values: readonly number[],
  componentCount: 3 | 4,
  interpolation: 'LINEAR' | 'STEP',
  rotation: boolean,
): { readonly times: readonly number[]; readonly values: readonly number[] } => {
  if (times.length === 0 || times[0]! >= 0) return { times, values };
  const keys: Key[] = times.map((_, i) =>
    values.slice(i * componentCount, (i + 1) * componentCount),
  );
  const first = times.findIndex((t) => t > 0);
  const tail = first < 0 ? [] : times.slice(first).map((t, i) => [t, i + first] as const);
  const atZero = sampleKeysAt(times, keys, 0, interpolation, rotation);
  return {
    times: [0, ...tail.map(([t]) => t)],
    values: [...atZero, ...tail.flatMap(([, i]) => keys[i]!)],
  };
};

/**
 * Start of a visibility timeline whose first switch lands at `firstSwitch`: clip start when
 * the switch is later, otherwise a moment before it (clipped back to 0 by the channel writer).
 */
export const visibilityTrackStart = (firstSwitch: number): number =>
  firstSwitch > 0 ? 0 : firstSwitch - 1;

export const addAnimatedChannel = (
  state: VfxGlbState,
  anim: GltfAnimation,
  node: number,
  path: 'translation' | 'rotation' | 'scale',
  rawTimes: readonly number[],
  rawValues: readonly number[],
  componentCount: 3 | 4,
  interpolation: 'LINEAR' | 'STEP',
): void => {
  const clipped = clipTrackToClipStart(
    rawTimes,
    rawValues,
    componentCount,
    interpolation,
    path === 'rotation',
  );
  const { times, values } = clipped;
  const cleanTimes: number[] = [];
  const cleanValues: number[] = [];
  let prevF32 = -Infinity;
  for (let i = 0; i < times.length; i += 1) {
    const f32 = Math.fround(times[i]!);
    if (f32 <= prevF32) continue;
    prevF32 = f32;
    cleanTimes.push(times[i]!);
    const base = i * componentCount;
    for (let c = 0; c < componentCount; c += 1) cleanValues.push(values[base + c]!);
  }
  if (cleanTimes.length === 0) return;
  const input = getOrAddFloatAccessor(state, cleanTimes, 1, true);
  const output =
    path === 'rotation'
      ? state.writer.addNormalizedShortAccessor(cleanValues, 4)
      : getOrAddFloatAccessor(state, cleanValues, componentCount, false);
  const sampler = anim.samplers.length;
  anim.samplers.push({ input, output, interpolation });
  anim.channels.push({ sampler, target: { node, path } });
};

export const addUnsignedByteVec4Accessor = (
  writer: GltfBinaryWriter,
  values: ArrayLike<number>,
  normalized: boolean,
): number => {
  if (values.length % 4 !== 0) {
    throw new Error('glTF UNSIGNED_BYTE vertex values must be VEC4 tuples.');
  }
  const bytes = new Uint8Array(values.length);
  for (let index = 0; index < values.length; index += 1) {
    const value = values[index]!;
    if (!Number.isInteger(value) || value < 0 || value > 255) {
      throw new Error('glTF UNSIGNED_BYTE vertex values must be integers in 0..255.');
    }
    bytes[index] = value;
  }
  const bufferView = writer.addBufferView(bytes);
  writer.state.bufferViews[bufferView]!.target = 34962;
  writer.state.accessors.push({
    bufferView,
    componentType: 5121,
    ...(normalized ? { normalized: true } : {}),
    count: values.length / 4,
    type: 'VEC4',
  });
  return writer.state.accessors.length - 1;
};

export const addStaticElementMesh = (
  state: VfxGlbState,
  name: string,
  posAcc: number,
  normAcc: number,
  uvAcc: number | undefined,
  indices: number,
  matIndex: number,
  colorAttr?: VertexColorAttribute,
): number => {
  const meshIndex = state.meshes.length;
  state.meshes.push({
    name,
    primitives: [
      {
        attributes: {
          POSITION: posAcc,
          NORMAL: normAcc,
          ...(uvAcc !== undefined ? { TEXCOORD_0: uvAcc } : {}),
          ...colorAttr,
        },
        indices,
        material: matIndex,
        mode: 4,
      },
    ],
  });
  return meshIndex;
};

/** Writes `jointCount` identical dequantizing `inverseBindMatrices` (`T(center) * S(halfExtent)`). */
export const addVfxSkinDequantIbmAccessor = (
  writer: GltfBinaryWriter,
  bounds: PositionBounds,
  jointCount: number,
): number => {
  const [cx, cy, cz] = bounds.center;
  const [hx, hy, hz] = bounds.halfExtent;
  const ibm = new Float32Array(jointCount * 16);
  for (let j = 0; j < jointCount; j += 1) {
    const o = j * 16;
    ibm[o] = hx;
    ibm[o + 5] = hy;
    ibm[o + 10] = hz;
    ibm[o + 12] = cx;
    ibm[o + 13] = cy;
    ibm[o + 14] = cz;
    ibm[o + 15] = 1;
  }
  return writer.addFloatMatrixAccessor(ibm);
};
