import { withLookExtras } from '../gltfDocument';
import type { ResolvedLook } from '../../../../../../library/sdk/spec/look';
import { clamp01 } from '@ashfox/internal-contracts';
import {
  mulQuat,
  quatFromAxisAngle,
  quatFromEulerXyzDeg,
  slerpQuat,
} from '../../../../animation/quat';
import { resolveTextureFilter } from '../../../../model/textureFilter';
import { srgbFromHex, toLinear } from '../../../../textures/colorSpace';
import { encodeCanonicalPng } from '../../../../textures/textureRecipe/png';
import { createCanonicalTextureRaster } from '../../../../textures/textureRecipe/raster';
import {
  VFX_BURST_MATERIAL_PREFIX,
  VFX_ELEMENT_MATERIAL_PREFIX,
} from '../../../../vfx/blendRuntime';
import {
  VFX_UNIT_SCALE,
  type CompiledVfx,
  type CompiledVfxElement,
  type VfxBakedBurst,
  type VfxBlendMode,
} from '../../../../vfx/contract';
import { scaleStopsToTrack } from '../../../../vfx/particleCurves';
import { burstEffect, elementEffect } from '../../../../vfx/specEmit';
import { cardOutline, isFragment } from '../../../../vfx/flipbook';
import { addFacetedQuad, createMeshDraft } from '../../../../vfx/primMesh';
import type {
  GltfAnimation,
  GltfImage,
  GltfMaterial,
  GltfMesh,
  GltfNode,
  GltfSampler,
} from '../contract';
import { createUnlitMaterial } from '../material/material';
import {
  computePositionsBounds,
  GltfBinaryWriter,
  normalizePositionsWithBounds,
} from '../mesh/binary';
import { finalizeGlbSync } from '../mesh/glb';

const clipTrackToClipStart = (
  times: readonly number[],
  values: readonly number[],
  componentCount: 3 | 4,
  interpolation: 'LINEAR' | 'STEP',
  rotation: boolean,
): {
  readonly times: readonly number[];
  readonly values: readonly number[];
} => {
  if (times.length === 0 || times[0]! >= 0) return { times, values };
  const keys = times.map((_, i) => values.slice(i * componentCount, (i + 1) * componentCount));
  let atZero: readonly number[] = keys[0]!;
  if (times[0]! < 0) {
    atZero = keys[keys.length - 1]!;
    for (let i = 0; i < times.length - 1; i += 1) {
      const [t0, t1] = [times[i]!, times[i + 1]!];
      if (t1 <= 0) continue;
      const [a, b] = [keys[i]!, keys[i + 1]!];
      if (interpolation === 'STEP' || t1 <= t0) atZero = a;
      else {
        const u = -t0 / (t1 - t0);
        atZero = rotation
          ? slerpQuat(
              a as [number, number, number, number],
              b as [number, number, number, number],
              u,
            )
          : a.map((v, c) => v + (b[c]! - v) * u);
      }
      break;
    }
  }
  const first = times.findIndex((t) => t > 0);
  const tail = first < 0 ? [] : times.slice(first).map((t, i) => [t, i + first] as const);
  return {
    times: [0, ...tail.map(([t]) => t)],
    values: [...atZero, ...tail.flatMap(([, i]) => keys[i]!)],
  };
};

interface VfxGlbState {
  readonly writer: GltfBinaryWriter;
  readonly nodes: GltfNode[];
  readonly rootNodes: number[];
  readonly meshes: GltfMesh[];
  readonly images: GltfImage[];
  readonly samplers: GltfSampler[];
  readonly materials: GltfMaterial[];
  readonly animations: GltfAnimation[];
  readonly floatCache: Map<string, number>;
}

const getOrAddFloat = (
  state: VfxGlbState,
  values: readonly number[],
  comps: 1 | 3 | 4,
  bounds: boolean,
): number => {
  if (values.length > 24) return state.writer.addFloatAccessor(values, comps, bounds);
  const key = `${comps}:${bounds ? 1 : 0}:${values.map((v) => Math.fround(v)).join(',')}`;
  const hit = state.floatCache.get(key);
  if (hit !== undefined) return hit;
  const acc = state.writer.addFloatAccessor(values, comps, bounds);
  state.floatCache.set(key, acc);
  return acc;
};

const uploadImage = (
  state: VfxGlbState,
  name: string,
  width: number,
  height: number,
  rgba: Uint8Array,
): number => {
  const png = encodeCanonicalPng(createCanonicalTextureRaster(width, height, rgba));
  const bufferView = state.writer.addBufferView(png);
  const idx = state.images.push({ bufferView, mimeType: 'image/png', name }) - 1;
  state.samplers.push({ ...resolveTextureFilter('linear', false), wrapS: 10497, wrapT: 10497 });
  return idx;
};

const addUnlitMat = (
  state: VfxGlbState,
  name: string,
  imageIndex: number,
  blendMode: VfxBlendMode,
  extras: GltfMaterial['extras'],
  colorFactor: readonly [number, number, number, number] = [1, 1, 1, 1],
): number => {
  const hasTint = colorFactor.some((v, idx) => Math.abs(v - 1) > 1e-4 || (idx === 3 && v < 0.9999));
  const tint: readonly [number, number, number, number] | undefined = hasTint
    ? [
        Number(colorFactor[0].toFixed(4)),
        Number(colorFactor[1].toFixed(4)),
        Number(colorFactor[2].toFixed(4)),
        Number(clamp01(colorFactor[3]).toFixed(4)),
      ]
    : undefined;
  const mat = createUnlitMaterial(name, imageIndex, blendMode, true, tint);
  mat.extras = extras;
  return state.materials.push(mat) - 1;
};

const addAnimatedChannel = (
  state: VfxGlbState,
  anim: GltfAnimation,
  node: number,
  path: 'translation' | 'rotation' | 'scale',
  rawTimes: readonly number[],
  rawValues: readonly number[],
  comps: 3 | 4,
): void => {
  const { times, values } = clipTrackToClipStart(
    rawTimes,
    rawValues,
    comps,
    'LINEAR',
    path === 'rotation',
  );
  const [cleanTimes, cleanValues]: [number[], number[]] = [[], []];
  let prevF32 = -Infinity;
  for (let i = 0; i < times.length; i += 1) {
    const f32 = Math.fround(times[i]!);
    if (f32 <= prevF32) continue;
    prevF32 = f32;
    cleanTimes.push(times[i]!);
    for (let c = 0; c < comps; c += 1) cleanValues.push(values[i * comps + c]!);
  }
  if (cleanTimes.length === 0) return;
  const input = getOrAddFloat(state, cleanTimes, 1, true);
  const output =
    path === 'rotation'
      ? state.writer.addNormalizedShortAccessor(cleanValues, 4)
      : getOrAddFloat(state, cleanValues, comps, false);
  const sampler = anim.samplers.push({ input, output, interpolation: 'LINEAR' }) - 1;
  anim.channels.push({ sampler, target: { node, path } });
};

const emitSpinTrack = (
  state: VfxGlbState,
  anim: GltfAnimation,
  nodeIndex: number,
  el: CompiledVfxElement,
  baseQuat: readonly [number, number, number, number],
): void => {
  const spinDeg = el.spinDeg ?? 0;
  if (Math.abs(spinDeg) <= 1e-4) return;
  const span = Math.max(0.01, el.endTime - el.startTime);
  const steps = Math.max(2, Math.ceil(Math.abs(spinDeg) / 45));
  const [times, quats]: [number[], number[]] = [[], []];
  for (let s = 0; s <= steps; s += 1) {
    const u = s / steps;
    times.push(Number((el.startTime + u * span).toFixed(4)));
    const q = mulQuat(baseQuat, quatFromAxisAngle([0, 1, 0], (spinDeg * u * Math.PI) / 180));
    quats.push(q[0], q[1], q[2], q[3]);
  }
  addAnimatedChannel(state, anim, nodeIndex, 'rotation', times, quats, 4);
};

const addVfxMesh = (
  state: VfxGlbState,
  name: string,
  positions: ArrayLike<number>,
  normals: ArrayLike<number>,
  uvs: ArrayLike<number>,
  indices: ArrayLike<number>,
  material: number,
): number => {
  const attrs = state.writer.addInterleavedVertexAccessors(positions, normals, uvs);
  return (
    state.meshes.push({
      name,
      primitives: [
        {
          attributes: {
            POSITION: attrs.position,
            NORMAL: attrs.normal,
            ...(attrs.uv !== undefined ? { TEXCOORD_0: attrs.uv } : {}),
          },
          indices: state.writer.addIndexAccessor(indices),
          material,
          mode: 4,
        },
      ],
    }) - 1
  );
};

const emitElement = (
  state: VfxGlbState,
  anim: GltfAnimation,
  el: CompiledVfxElement,
  duration: number,
): void => {
  const name = VFX_ELEMENT_MATERIAL_PREFIX + el.id;
  const image = uploadImage(state, name, el.texture.width, el.texture.height, el.texture.rgba);
  const [r, g, b] = toLinear(srgbFromHex(el.colorHex));
  const tint = toLinear(srgbFromHex(el.tintHex ?? '#ffffff'));
  const material = addUnlitMat(
    state,
    name,
    image,
    el.blendMode,
    { ashfoxBlendMode: el.blendMode, ashfoxEffect: elementEffect(el) },
    [r * tint[0], g * tint[1], b * tint[2], el.alphaCurve[0]?.value ?? 1],
  );
  const baseQuat = el.rotationDeg ? quatFromEulerXyzDeg(el.rotationDeg) : ([0, 0, 0, 1] as const);
  const scaledPos = el.mesh.positions.map((x) => x * VFX_UNIT_SCALE);
  const bounds = computePositionsBounds([scaledPos]);
  const mesh = addVfxMesh(
    state,
    name,
    normalizePositionsWithBounds(scaledPos, bounds),
    el.mesh.normals,
    el.mesh.uvs,
    el.mesh.indices,
    material,
  );
  const nodeIndex = state.nodes.length;
  state.nodes.push(
    {
      name: `vfx_el_${el.id}`,
      ...(el.position
        ? {
            translation: [
              el.position[0] * VFX_UNIT_SCALE,
              el.position[1] * VFX_UNIT_SCALE,
              el.position[2] * VFX_UNIT_SCALE,
            ],
          }
        : {}),
      ...(el.rotationDeg ? { rotation: [baseQuat[0], baseQuat[1], baseQuat[2], baseQuat[3]] } : {}),
      children: [nodeIndex + 1],
      extras: { ashfoxId: el.id, ashfoxKind: 'vfx_element' },
    },
    { mesh, name, translation: [...bounds.center], scale: [...bounds.halfExtent] },
  );
  state.rootNodes.push(nodeIndex);
  emitSpinTrack(state, anim, nodeIndex, el, baseQuat);
  const scaleTrack = scaleStopsToTrack(el, duration);
  if (scaleTrack.times.length >= 2) {
    addAnimatedChannel(state, anim, nodeIndex, 'scale', scaleTrack.times, scaleTrack.values, 3);
  }
};

function fragmentMesh(state: VfxGlbState, name: string, material: number, chip: boolean) {
  const draft = createMeshDraft();
  const x = chip ? 0.48 : 1,
    y = chip ? 2.1 : 1,
    z = chip ? 0.31 : 1;
  const tip = chip ? 0.44 : 1;
  const corners = [
    [-x, -y, -z],
    [x, -y, -z],
    [x * tip, y, -z],
    [-x * tip, y, -z],
    [-x, -y, z],
    [x, -y, z],
    [x * tip, y, z],
    [-x * tip, y, z],
  ] as const;
  for (const [a, b, c, d] of [
    [4, 5, 6, 7],
    [1, 0, 3, 2],
    [0, 4, 7, 3],
    [5, 1, 2, 6],
    [3, 7, 6, 2],
    [0, 1, 5, 4],
  ] as const)
    addFacetedQuad(
      draft,
      corners[a],
      corners[b],
      corners[c],
      corners[d],
      [0, 1],
      [1, 1],
      [1, 0],
      [0, 0],
    );
  return addVfxMesh(
    state,
    name,
    draft.positions.subarray(),
    draft.normals.subarray(),
    draft.uvs.subarray(),
    draft.indices.subarray(),
    material,
  );
}
const emitParticleBurst = (state: VfxGlbState, burst: VfxBakedBurst, clip: CompiledVfx): void => {
  const name = VFX_BURST_MATERIAL_PREFIX + burst.id;
  const image = uploadImage(state, name, burst.atlas.width, burst.atlas.height, burst.atlas.rgba);
  const material = addUnlitMat(state, name, image, burst.blendMode, {
    ashfoxBlendMode: burst.blendMode,
    ashfoxEffect: burstEffect(burst, clip),
  });
  const outline = cardOutline(burst.particleShape);
  const mesh = isFragment(burst.particleShape)
    ? fragmentMesh(state, name, material, burst.particleShape === 'chip')
    : addVfxMesh(
        state,
        name,
        outline.flatMap(([x, y]) => [x, y, 0]),
        outline.flatMap(() => [0, 0, 1]),
        outline.flatMap(([x, y]) => [(1 + x) / 2, (1 - y) / 2]),
        outline.slice(2).flatMap((_, i) => [0, i + 1, i + 2]),
        material,
      );
  state.rootNodes.push(
    state.nodes.push({ name, mesh, extras: { ashfoxKind: 'vfx_burst', ashfoxId: burst.id } }) - 1,
  );
};

export const emitVfxGlb = (compiled: CompiledVfx, look?: ResolvedLook): Uint8Array => {
  const state: VfxGlbState = {
    writer: new GltfBinaryWriter({ deferVertexCache: true }),
    nodes: [],
    rootNodes: [],
    meshes: [],
    images: [],
    samplers: [],
    materials: [],
    animations: [],
    floatCache: new Map(),
  };
  const anim: GltfAnimation = {
    name: compiled.name,
    samplers: [],
    channels: [],
    extras: {
      ashfoxActions: [compiled.name],
      ashfoxLoop: compiled.loop === 'loop' ? 'loop' : 'once',
      ashfoxDurationSeconds: compiled.durationSeconds,
      ashfoxFps: compiled.fps,
    },
  };
  for (const el of compiled.elements) emitElement(state, anim, el, compiled.durationSeconds);
  for (const burst of compiled.particleBursts) emitParticleBurst(state, burst, compiled);
  if (anim.channels.length > 0) state.animations.push(anim);
  const gltf = state.writer.assembleDocument({
    name: compiled.name,
    generator: 'ashfox vfx compiler',
    rootNodes: state.rootNodes,
    nodes: state.nodes,
    meshes: state.meshes,
    ...(state.images.length > 0
      ? {
          images: state.images,
          samplers: state.samplers,
          textures: state.images.map((img, idx) => ({
            sampler: idx,
            source: idx,
            name: img.name,
          })),
        }
      : {}),
    materials: state.materials,
    animations: state.animations,
  });
  return finalizeGlbSync({
    ...gltf,
    document: withLookExtras(gltf.document, look),
  });
};
