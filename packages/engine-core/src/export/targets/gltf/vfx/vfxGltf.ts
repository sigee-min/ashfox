import { mulQuat, quatFromAxisAngle, quatFromEulerXyzDeg } from '../../../../animation/quat';
import { clamp01 } from '@ashfox/internal-contracts';
import { srgbFromHex, toLinear, type LinearRgb } from '../../../../textures/colorSpace';
import type {
  CompiledVfx,
  CompiledVfxElement,
  VfxBakedBurst,
  VfxParticleTrack,
} from '../../../../vfx/contract';
import {
  analyzeAlphaCurve,
  computeDissolveCellUvs,
  evalScalarLifeCurve,
  scaleStopsToTrack,
  selectStageColorIndices,
} from '../../../../vfx/particleGeo';
import {
  VFX_BURST_MATERIAL_PREFIX,
  VFX_ELEMENT_MATERIAL_PREFIX,
} from '../../../../vfx/blendRuntime';
import { vfxClipSpans, type VfxParticleClip } from '../../../../vfx/particleLife';
import type { GltfAnimation, GltfDocument, GltfNode } from '../contract';
import { buildGlb } from '../mesh/glb';
import { compressGltfWithMeshoptSync } from '../mesh/meshopt';
import { quantizeGltfDocument } from '../mesh/quantize';
import {
  UNIT_SCALE,
  type VfxGlbState,
  addAnimatedChannel,
  addStaticElementMesh,
  addUnlitMaterial,
  createVfxGlbState,
  uploadTextureImage,
} from './vfxState';
import { type VfxFrame, emitVfxFrameSkin } from './vfxFrames';
import { type VfxSkinCopy, emitVfxSkinnedChunks, weldVfxPositions } from './vfxSkin';

const createAlphaMaterialResolver = (
  state: VfxGlbState,
  el: CompiledVfxElement,
  imageIndex: number,
): ((alpha: number) => number) => {
  const cache = new Map<number, number>();
  return (alpha: number): number => {
    const q = Math.round(clamp01(alpha) * 1000);
    const existing = cache.get(q);
    if (existing !== undefined) return existing;
    const matIndex = addUnlitMaterial(
      state,
      `${VFX_ELEMENT_MATERIAL_PREFIX}${el.id}`,
      imageIndex,
      el.blendMode,
      true,
      [1, 1, 1, q / 1000],
    );
    cache.set(q, matIndex);
    return matIndex;
  };
};

/**
 * Bakes each dissolve frame's life-curve alpha into its atlas cell so every frame shares one
 * material and selects its cell (and opacity) purely through its UV-cell transform.
 */
const bakeDissolveFrameAlpha = (el: CompiledVfxElement): Uint8Array => {
  const atlas = el.dissolveAtlas!;
  const rgba = new Uint8Array(atlas.rgba);
  for (let f = 0; f < atlas.frameCount; f += 1) {
    const alpha = clamp01(evalScalarLifeCurve(el.alphaCurve, (f + 0.5) / atlas.frameCount));
    if (alpha >= 0.9999) continue;
    const x0 = (f % atlas.columns) * atlas.cellWidth;
    const y0 = Math.floor(f / atlas.columns) * atlas.cellHeight;
    for (let y = y0; y < y0 + atlas.cellHeight; y += 1) {
      for (let x = x0; x < x0 + atlas.cellWidth; x += 1) {
        const a = (y * atlas.atlasWidth + x) * 4 + 3;
        rgba[a] = Math.round(rgba[a]! * alpha);
      }
    }
  }
  return rgba;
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
  const times: number[] = [];
  const quats: number[] = [];
  for (let s = 0; s <= steps; s += 1) {
    const u = s / steps;
    times.push(Number((el.startTime + u * span).toFixed(4)));
    const q = mulQuat(baseQuat, quatFromAxisAngle([0, 1, 0], (spinDeg * u * Math.PI) / 180));
    quats.push(q[0], q[1], q[2], q[3]);
  }
  addAnimatedChannel(state, anim, nodeIndex, 'rotation', times, quats, 4, 'LINEAR');
};

const buildElementRootNode = (
  el: CompiledVfxElement,
  baseQuat: readonly [number, number, number, number],
): GltfNode => ({
  name: `vfx_el_${el.id}`,
  ...(el.position
    ? {
        translation: [
          el.position[0] * UNIT_SCALE,
          el.position[1] * UNIT_SCALE,
          el.position[2] * UNIT_SCALE,
        ],
      }
    : {}),
  ...(el.rotationDeg ? { rotation: [baseQuat[0], baseQuat[1], baseQuat[2], baseQuat[3]] } : {}),
  extras: { ashfoxId: el.id, ashfoxKind: 'vfx_element' },
});

const emitElementBody = (
  state: VfxGlbState,
  anim: GltfAnimation,
  el: CompiledVfxElement,
  duration: number,
  root: { readonly index: number; readonly node: GltfNode },
  getAlphaMat: (alpha: number) => number,
): void => {
  const alphaInfo = analyzeAlphaCurve(el.alphaCurve);
  if (!el.dissolveAtlas && !alphaInfo.varies) {
    const accessors = state.writer.addInterleavedVertexAccessors(
      el.mesh.positions.map((v) => v * UNIT_SCALE),
      el.mesh.normals,
      el.mesh.uvs,
    );
    const indices = state.writer.addIndexAccessor(el.mesh.indices);
    root.node.mesh = addStaticElementMesh(
      state,
      el.id,
      accessors.position,
      accessors.normal,
      accessors.uv,
      indices,
      getAlphaMat(alphaInfo.midAlpha),
    );
    return;
  }
  const atlas = el.dissolveAtlas;
  const count = atlas ? atlas.frameCount : Math.max(4, Math.min(8, el.alphaCurve.length * 2 + 2));
  const frames: VfxFrame[] = Array.from({ length: count }, (_, f) =>
    atlas
      ? { uvs: computeDissolveCellUvs(el, f) }
      : {
          uvs: el.mesh.uvs,
          alpha: Math.round(clamp01(evalScalarLifeCurve(el.alphaCurve, (f + 0.5) / count)) * 255),
        },
  );
  emitVfxFrameSkin(state, anim, el, duration, root, frames, getAlphaMat(1));
};

const emitElement = (
  state: VfxGlbState,
  anim: GltfAnimation,
  el: CompiledVfxElement,
  duration: number,
): void => {
  const texW = el.dissolveAtlas ? el.dissolveAtlas.atlasWidth : el.texture.width;
  const texH = el.dissolveAtlas ? el.dissolveAtlas.atlasHeight : el.texture.height;
  const rgba = el.dissolveAtlas ? bakeDissolveFrameAlpha(el) : el.texture.rgba;
  const imageIndex = uploadTextureImage(state, `vfx_${el.id}`, texW, texH, rgba);
  const getAlphaMat = createAlphaMaterialResolver(state, el, imageIndex);
  const baseQuat = el.rotationDeg ? quatFromEulerXyzDeg(el.rotationDeg) : ([0, 0, 0, 1] as const);
  const nodeIndex = state.nodes.length;
  const node = buildElementRootNode(el, baseQuat);
  state.nodes.push(node);
  emitElementBody(state, anim, el, duration, { index: nodeIndex, node }, getAlphaMat);
  state.rootNodes.push(nodeIndex);
  emitSpinTrack(state, anim, nodeIndex, el, baseQuat);
  const scaleTrack = scaleStopsToTrack(el, duration);
  if (scaleTrack.times.length >= 2) {
    addAnimatedChannel(
      state,
      anim,
      nodeIndex,
      'scale',
      scaleTrack.times,
      scaleTrack.values,
      3,
      'LINEAR',
    );
  }
};

/** STEP scale keys (1 = shown) for a color stage occupying the given clip spans. */
const stageSwitchKeys = (
  spans: readonly (readonly [number, number])[],
  duration: number,
): { readonly times: number[]; readonly vals: number[] } => {
  const times: number[] = [];
  const vals: number[] = [];
  const key = (t: number, on: number): void => {
    const at = Number(Math.min(duration, Math.max(0, t)).toFixed(2));
    if (times.length > 0 && at <= times[times.length - 1]!) {
      vals.splice(-3, 3, on, on, on);
      return;
    }
    times.push(at);
    vals.push(on, on, on);
  };
  key(0, 0);
  for (const [start, end] of spans) {
    key(start, 1);
    if (end < duration) key(end, 0);
  }
  return { times, vals };
};

const emitBurstStageJoints = (
  state: VfxGlbState,
  anim: GltfAnimation,
  burstId: string,
  track: VfxParticleTrack,
  stageCount: number,
  clip: VfxParticleClip,
): readonly number[] => {
  const life = Math.max(1e-4, track.deathTime - track.birthTime);
  const joints: number[] = [];
  for (let k = 0; k < stageCount; k += 1) {
    const cNode = state.nodes.length;
    const start = track.birthTime + (k / stageCount) * life;
    const end = track.birthTime + ((k + 1) / stageCount) * life;
    const { times, vals } = stageSwitchKeys(vfxClipSpans(start, end, clip), clip.durationSeconds);
    state.nodes.push({
      name: `burst_${burstId}_${track.particleIndex}_c${k}`,
      scale: [vals[0]!, vals[0]!, vals[0]!],
    });
    joints.push(cNode);
    addAnimatedChannel(state, anim, cNode, 'scale', times, vals, 3, 'STEP');
  }
  return joints;
};

const emitParticleTrackChannels = (
  state: VfxGlbState,
  anim: GltfAnimation,
  pNode: number,
  track: VfxParticleTrack,
): void => {
  const posVals = track.position.values.flatMap((v) => [
    v[0] * UNIT_SCALE,
    v[1] * UNIT_SCALE,
    v[2] * UNIT_SCALE,
  ]);
  const { position, rotation, scale } = track;
  addAnimatedChannel(
    state,
    anim,
    pNode,
    'translation',
    position.times,
    posVals,
    3,
    position.interpolation,
  );
  const rotVals = rotation.values.flatMap((q) => [...q]);
  addAnimatedChannel(
    state,
    anim,
    pNode,
    'rotation',
    rotation.times,
    rotVals,
    4,
    rotation.interpolation,
  );
  const sclVals = scale.values.flatMap((s) => [...s]);
  addAnimatedChannel(state, anim, pNode, 'scale', scale.times, sclVals, 3, scale.interpolation);
};

/**
 * Emits one particle joint (animated T/R/S) plus one STEP-switched child joint per color stage.
 * Returns the joints that skinned copies bind to, in stage order.
 */
const emitParticleJoints = (
  state: VfxGlbState,
  anim: GltfAnimation,
  burstId: string,
  track: VfxParticleTrack,
  stageCount: number,
  clip: VfxParticleClip,
): { readonly node: number; readonly bound: readonly number[] } => {
  const pNode = state.nodes.length;
  const particle: GltfNode = { name: `burst_${burstId}_${track.particleIndex}`, scale: [0, 0, 0] };
  state.nodes.push(particle);
  const stages =
    stageCount > 1 ? emitBurstStageJoints(state, anim, burstId, track, stageCount, clip) : [];
  if (stages.length > 0) particle.children = [...stages];
  emitParticleTrackChannels(state, anim, pNode, track);
  return { node: pNode, bound: stages.length > 0 ? stages : [pNode] };
};

/** Stage tints: authored sRGB palette hex decoded to the linear space COLOR_0 carries. */
const stageColors = (burst: VfxBakedBurst): readonly LinearRgb[] =>
  selectStageColorIndices(burst.paletteColors.length).map((colorIdx) =>
    toLinear(srgbFromHex(burst.paletteColors[colorIdx] ?? '#ffffff')),
  );

/**
 * Collapses a particle burst into chunked rigid skinned meshes: one joint per particle (plus one
 * child joint per color stage) and one draw call per chunk of at most 64 joints, sharing a single
 * unlit material whose stage tint lives in COLOR_0.
 */
const emitParticleBurst = (
  state: VfxGlbState,
  anim: GltfAnimation,
  burst: VfxBakedBurst,
  clip: VfxParticleClip,
): void => {
  if (burst.tracks.length === 0) return;
  const colors = stageColors(burst);
  const burstRoot = state.nodes.length;
  const rootNode: GltfNode = {
    name: `vfx_burst_${burst.id}`,
    extras: { ashfoxId: burst.id, ashfoxKind: 'vfx_burst' },
  };
  state.nodes.push(rootNode);
  state.rootNodes.push(burstRoot);
  const particleNodes: number[] = [];
  const copies: VfxSkinCopy[] = [];
  for (const track of burst.tracks) {
    const joints = emitParticleJoints(state, anim, burst.id, track, colors.length, clip);
    particleNodes.push(joints.node);
    joints.bound.forEach((joint, k) => copies.push({ joint, color: colors[k]! }));
  }
  rootNode.children = particleNodes;
  const material = addUnlitMaterial(
    state,
    `${VFX_BURST_MATERIAL_PREFIX}${burst.id}`,
    undefined,
    burst.blendMode,
    true,
  );
  const welded = weldVfxPositions(burst.sharedMesh.positions, burst.sharedMesh.indices, UNIT_SCALE);
  emitVfxSkinnedChunks(state, welded, copies, {
    name: `burst_${burst.id}`,
    ownerId: burst.id,
    material,
    skeleton: burstRoot,
    groupSize: colors.length,
  });
};

export const emitVfxGlb = (compiled: CompiledVfx): Uint8Array => {
  const state = createVfxGlbState();
  const { writer } = state;
  const anim: GltfAnimation = {
    name: compiled.name,
    samplers: [],
    channels: [],
    extras: {
      ashfoxLoop: compiled.loop === 'loop' ? 'loop' : 'once',
      ashfoxDurationSeconds: compiled.durationSeconds,
      ashfoxFps: compiled.fps,
    },
  };
  for (const el of compiled.elements) emitElement(state, anim, el, compiled.durationSeconds);
  for (const burst of compiled.particleBursts) emitParticleBurst(state, anim, burst, compiled);
  if (anim.channels.length > 0) state.animations.push(anim);
  const binary = writer.toUint8Array();
  const gltf: GltfDocument = {
    asset: { version: '2.0', generator: 'ashfox vfx compiler' },
    extensionsUsed: [
      'KHR_materials_unlit',
      ...(writer.state.usesMeshQuantization ? (['KHR_mesh_quantization'] as const) : []),
    ],
    ...(writer.state.usesMeshQuantization ? { extensionsRequired: ['KHR_mesh_quantization'] } : {}),
    scene: 0,
    scenes: [{ name: compiled.name, nodes: state.rootNodes }],
    nodes: state.nodes,
    ...(binary.byteLength > 0
      ? {
          buffers: [{ byteLength: binary.byteLength }],
          bufferViews: writer.state.bufferViews,
          accessors: writer.state.accessors,
        }
      : {}),
    ...(state.meshes.length > 0 ? { meshes: state.meshes } : {}),
    ...(state.images.length > 0
      ? {
          images: state.images,
          samplers: state.samplers,
          textures: state.images.map((img, idx) => ({ sampler: idx, source: idx, name: img.name })),
        }
      : {}),
    ...(state.materials.length > 0 ? { materials: state.materials } : {}),
    ...(state.skins.length > 0 ? { skins: state.skins } : {}),
    ...(state.animations.length > 0 ? { animations: state.animations } : {}),
  };
  const compressed = compressGltfWithMeshoptSync(
    quantizeGltfDocument({ document: gltf, binary, textureFiles: [] }),
  );
  return buildGlb(compressed.document, compressed.binary);
};
