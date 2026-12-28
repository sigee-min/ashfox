/** Per-target state in the same instance order as the visible and bloom passes. */
import * as THREE from 'three';
import { getArrayCutout } from './arraySurface';
import { threeAdapter } from './adapter';
import { owners, type CasterCut } from './regionalCasters';
import type { WindowLighting } from './worldInteriorLighting';

export function resolveEmission(spots: readonly THREE.Matrix4[], lights?: WindowLighting) {
  if (!lights) return;
  for (const spot of spots) {
    const targets = owners.get(spot);
    if (!targets) continue;
    for (const source of targets.values())
      source.off = !!source.room && !lights.fixtures.has(source.id);
  }
}

export const powered = (spot: THREE.Matrix4, target: number | undefined) =>
  target === undefined || !owners.get(spot)?.get(target)?.off;

// Resolve element ranges before joint partitioning. When a vertex straddles
// two targets, split the shared corner without changing element order.
export function indexEmission(geometry: THREE.BufferGeometry, ranges?: readonly CasterCut[]) {
  const held = geometry.getAttribute('ashfoxEmitter');
  if (!ranges && !held) return;
  const index = geometry.index!;
  const count = Math.min(index.count, geometry.drawRange.count);
  const corners = new Float32Array(index.count);
  for (const { first, end, target } of ranges ?? []) corners.fill(target + 1, first, end);
  const ids = held?.array ?? new Float32Array(geometry.getAttribute('position').count);
  ids.fill(-1);
  for (let i = 0; i < count; i++) {
    // Removed triangles have three zero indices. They own no emitter.
    if (i % 3 === 0 && index.getX(i) === index.getX(i + 1)) {
      i += 2;
      continue;
    }
    const vertex = index.getX(i);
    if (ids[vertex] !== -1 && ids[vertex] !== corners[i]) {
      const flat = geometry.toNonIndexed();
      for (const [key, attr] of Object.entries(flat.attributes)) {
        if (key === 'ashfoxLayer' && attr instanceof THREE.BufferAttribute)
          attr.gpuType = THREE.IntType;
        geometry.setAttribute(key, attr);
      }
      geometry.setIndex(Array.from(corners.keys()));
      geometry.setAttribute('ashfoxEmitter', new THREE.BufferAttribute(corners, 1));
      return;
    }
    ids[vertex] = corners[i]!;
  }
  if (held) held.needsUpdate = true;
  else geometry.setAttribute('ashfoxEmitter', new THREE.BufferAttribute(ids, 1));
}

interface Binding {
  texture: THREE.DataTexture;
  spots: readonly THREE.Matrix4[];
}

const bindings = new WeakMap<THREE.Material, Binding | undefined>();

export function releaseEmission(material: THREE.Material) {
  bindings.get(material)?.texture.dispose();
}

export const bindEmission = (mesh: THREE.InstancedMesh, width: number) => {
  const material = mesh.material as THREE.Material;
  if (!mesh.geometry.hasAttribute('ashfoxEmitter')) {
    if (getArrayCutout(material) && !bindings.has(material)) {
      bindings.set(material, undefined);
      gateEmission(material);
    }
    return;
  }
  const prior = bindings.get(material);
  const height = mesh.instanceMatrix.count;
  if (prior && prior.texture.image.height === height) return;
  const texture = new THREE.DataTexture(
    new Uint8Array(width * height),
    width,
    height,
    THREE.RedFormat,
  );
  texture.needsUpdate = true;
  if (prior) {
    prior.texture.dispose();
    prior.texture = texture;
    return;
  }
  const binding: Binding = { texture, spots: [] };
  bindings.set(material, binding);
  material.addEventListener('dispose', () => releaseEmission(material));
  gateEmission(material, binding);
};

// The G-buffer reads emission separately for bloom. Both programs sample the
// same instance order and texture, including after a capacity change.
export function bindProxyEmission(source: THREE.Material, proxy: THREE.ShaderMaterial) {
  const only = source.userData.ashfoxEmissionOnly;
  if (only) {
    proxy.uniforms.ashfoxEmissionGain = { value: only.gain };
    proxy.fragmentShader =
      'uniform float ashfoxEmissionGain;\n' +
      proxy.fragmentShader.replace(
        'float emLuma =',
        `em *= ashfoxEmissionGain;
      float emLuma =`,
      );
  }
  if (bindings.has(source)) gateEmission(proxy, bindings.get(source), true);
}

function gateEmission(material: THREE.Material, binding?: Binding, proxy = false) {
  const hooks = threeAdapter().materialHooks;
  const base = hooks.read(material);
  hooks.install(material, {
    cacheKey: () => base.cacheKey?.call(material) + '|fixture',
    compile(shader, renderer) {
      base.compile?.call(material, shader, renderer);
      shader.uniforms.uAshfoxOff = {
        get value() {
          return binding?.texture ?? null;
        },
      };
      shader.uniforms.uAshfoxHasEmitters = { value: !!binding };
      shader.vertexShader =
        `attribute float ashfoxEmitter;
uniform bool uAshfoxHasEmitters;
uniform highp sampler2D uAshfoxOff;
flat out float vAshfoxOff;
` +
        shader.vertexShader.replace(
          'void main() {',
          `void main() {
vAshfoxOff = uAshfoxHasEmitters && ashfoxEmitter > 0.0 ? texelFetch(uAshfoxOff, ivec2(int(ashfoxEmitter)-1,gl_InstanceID),0).r : 0.0;`,
        );
      const before = proxy ? 'float emLuma =' : '#include <lights_physical_fragment>';
      const emission = proxy ? 'em' : 'totalEmissiveRadiance';
      shader.fragmentShader =
        'flat in float vAshfoxOff;\n' +
        shader.fragmentShader.replace(before, emission + ' *= 1.0 - vAshfoxOff;\n' + before);
    },
  });
}

export const updateEmission = (
  mesh: THREE.InstancedMesh,
  spots?: readonly THREE.Matrix4[],
  cells?: readonly number[],
) => {
  const binding = bindings.get(mesh.material as THREE.Material);
  if (!binding) return;
  if (spots) binding.spots = spots;
  const { texture } = binding;
  const { width, data } = texture.image;
  const count = cells ? cells.length / 4 : binding.spots.length;
  for (let i = 0; i < count; i++) {
    for (let j = 0; j < width; j++) {
      const on = cells ? !(cells[i * 4 + 3]! & 64) : powered(binding.spots[i]!, j);
      const value = on ? 0 : 255;
      const offset = i * width + j;
      if (data![offset] === value) continue;
      data![offset] = value;
      texture.needsUpdate = true;
    }
  }
};
