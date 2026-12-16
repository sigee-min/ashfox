import { elementEffect, burstEffect } from '../../../../vfx/specEmit';
import { mulQuat, quatFromAxisAngle, quatFromEulerXyzDeg } from '../../../../animation/quat';
import { srgbFromHex, toLinear } from '../../../../textures/colorSpace';
import type { CompiledVfx, CompiledVfxElement, VfxBakedBurst } from '../../../../vfx/contract';
import { particleSprite, SPRITE_SIZE } from '../../../../../../library/sdk/spec/vfx';
import { scaleStopsToTrack } from '../../../../vfx/particleCurves';
import {
  VFX_BURST_MATERIAL_PREFIX,
  VFX_ELEMENT_MATERIAL_PREFIX,
} from '../../../../vfx/blendRuntime';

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
  addAnimatedChannel(state, anim, nodeIndex, 'rotation', times, quats, 4);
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

const emitElement = (
  state: VfxGlbState,
  anim: GltfAnimation,
  el: CompiledVfxElement,
  duration: number,
): void => {
  const atlas = el.dissolveAtlas;
  const name = VFX_ELEMENT_MATERIAL_PREFIX + el.id;
  const image = uploadTextureImage(
    state,
    name,
    atlas?.atlasWidth ?? el.texture.width,
    atlas?.atlasHeight ?? el.texture.height,
    atlas?.rgba ?? el.texture.rgba,
  );
  const [r, g, b] = toLinear(srgbFromHex(el.colorHex));
  const tint = toLinear(srgbFromHex(el.tintHex ?? '#ffffff'));
  const material = addUnlitMaterial(state, name, image, el.blendMode, true, [
    r * tint[0],
    g * tint[1],
    b * tint[2],
    el.alphaCurve[0]?.value ?? 1,
  ]);
  state.materials[material]!.extras = {
    ashfoxBlendMode: el.blendMode,
    ashfoxEffect: elementEffect(el),
  };
  const baseQuat = el.rotationDeg ? quatFromEulerXyzDeg(el.rotationDeg) : ([0, 0, 0, 1] as const);
  const nodeIndex = state.nodes.length;
  const node = buildElementRootNode(el, baseQuat);
  const attrs = state.writer.addInterleavedVertexAccessors(
    el.mesh.positions.map((x) => x * UNIT_SCALE),
    el.mesh.normals,
    el.mesh.uvs,
  );
  const mesh = addStaticElementMesh(
    state,
    name,
    attrs.position,
    attrs.normal,
    attrs.uv,
    state.writer.addIndexAccessor(el.mesh.indices),
    material,
  );
  node.children = [nodeIndex + 1];
  state.nodes.push(node, { mesh, name });
  state.rootNodes.push(nodeIndex);
  emitSpinTrack(state, anim, nodeIndex, el, baseQuat);
  const scaleTrack = scaleStopsToTrack(el, duration);
  if (scaleTrack.times.length >= 2) {
    addAnimatedChannel(state, anim, nodeIndex, 'scale', scaleTrack.times, scaleTrack.values, 3);
  }
};

const emitParticleBurst = (state: VfxGlbState, burst: VfxBakedBurst, clip: CompiledVfx): void => {
  const name = VFX_BURST_MATERIAL_PREFIX + burst.id;
  const image = uploadTextureImage(
    state,
    name,
    SPRITE_SIZE,
    SPRITE_SIZE,
    particleSprite(burst.particleShape),
  );
  const material = addUnlitMaterial(state, name, image, burst.blendMode, true);
  state.materials[material]!.extras = {
    ashfoxBlendMode: burst.blendMode,
    ashfoxEffect: burstEffect(burst, clip),
  };
  const quad = state.writer.addInterleavedVertexAccessors(
    [-1, -1, 0, 1, -1, 0, 1, 1, 0, -1, 1, 0],
    [0, 0, 1, 0, 0, 1, 0, 0, 1, 0, 0, 1],
    [0, 1, 1, 1, 1, 0, 0, 0],
  );
  const mesh = addStaticElementMesh(
    state,
    name,
    quad.position,
    quad.normal,
    quad.uv,
    state.writer.addIndexAccessor([0, 1, 2, 0, 2, 3]),
    material,
  );
  state.rootNodes.push(state.nodes.length);
  state.nodes.push({ name, mesh, extras: { ashfoxKind: 'vfx_burst', ashfoxId: burst.id } });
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
  for (const burst of compiled.particleBursts) emitParticleBurst(state, burst, compiled);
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

    ...(state.animations.length > 0 ? { animations: state.animations } : {}),
  };
  const compressed = compressGltfWithMeshoptSync(quantizeGltfDocument({ document: gltf, binary }));
  return buildGlb(compressed.document, compressed.binary);
};
