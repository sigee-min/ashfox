import * as THREE from 'three';
import { threeAdapter } from './adapter';
import { bindGbufferProgram } from './postGbuffer';
import { clusterIds, regionalPoses, RegionalPoses } from './post/motion';
import { markPointCasterMotion } from './shadowCasters';
import { caster } from './regionalClusters';
import type { PlacementLeaves } from './spatial/regional';

export const leafPalettes = new WeakMap<THREE.InstancedMesh, ReturnType<typeof bindLeafPalette>>();
const leafTextures = new WeakMap<THREE.Material, { value: THREE.DataTexture }>();
type LeafShader = Pick<THREE.WebGLProgramParametersWithUniforms, 'vertexShader' | 'uniforms'>;

// Joint zero keeps the native instance matrix. The remaining rigid joints share
// its quantization transform and need one extra matrix each, with no index split.
function patchLeafVertex(shader: LeafShader, texture: { value: THREE.DataTexture }, count: number) {
  if (shader.uniforms.ashfoxLeafMatrices) {
    shader.uniforms.ashfoxLeafMatrices = texture;
    return;
  }
  shader.uniforms.ashfoxLeafMatrices = texture;
  shader.vertexShader =
    `
 attribute vec4 skinIndex;
 uniform highp sampler2D ashfoxLeafMatrices;
 mat4 leafMatrix(int slot,mat4 rest){
   rest[0].w=0.0;
   if(slot<0)return rest;
   ivec2 p=ivec2(0,slot);
   return mat4(texelFetch(ashfoxLeafMatrices,p,0),texelFetch(ashfoxLeafMatrices,p+ivec2(1,0),0),
    texelFetch(ashfoxLeafMatrices,p+ivec2(2,0),0),texelFetch(ashfoxLeafMatrices,p+ivec2(3,0),0));
 }
 ` +
    shader.vertexShader
      .replace(
        /void main\s*\(\s*\)\s*\{/,
        (m) =>
          m +
          `
 int leafRow=instanceMatrix[0].w>0.0?int(instanceMatrix[0].w)-1:gl_InstanceID;
 int leafSlot=int(skinIndex.x)==0?-1:leafRow*${count}+int(skinIndex.x)-1;
 mat4 leafInstance=leafMatrix(leafSlot,instanceMatrix);
 #define instanceMatrix leafInstance
 `,
      )
      .replace('int jointSlot = gl_InstanceID;', 'int jointSlot = leafSlot;');
}

export function bindLeafPalette(
  mesh: THREE.InstancedMesh,
  ids: readonly string[],
  spots: WeakMap<THREE.Matrix4, string>,
  quantization: THREE.Matrix4,
) {
  const count = ids.length - 1;
  const rows = mesh.instanceMatrix.count * count;
  const data = new Float32Array(rows * 16);
  const texture = new THREE.DataTexture(data, 4, rows, THREE.RGBAFormat, THREE.FloatType);
  texture.needsUpdate = true;
  const history = new RegionalPoses(data, true);
  regionalPoses.set(mesh, history);
  const slots = new Map<string, number>();
  // A balanced union keeps culling current even when a long slide retracts.
  const capacity = mesh.instanceMatrix.count;
  const bounds = Array.from({ length: capacity * 2 }, () => new THREE.Box3());
  if (!mesh.geometry.boundingBox) mesh.geometry.computeBoundingBox();
  const matrix = new THREE.Matrix4();
  const surface = mesh.material as THREE.Material;
  const uniform = leafTextures.get(surface) ?? { value: texture };
  uniform.value = texture;
  const depth = (mesh.customDepthMaterial =
    caster(mesh.customDepthMaterial) ??
    new THREE.MeshDepthMaterial({ depthPacking: THREE.RGBADepthPacking }));
  const distance = (mesh.customDistanceMaterial =
    caster(mesh.customDistanceMaterial) ?? new THREE.MeshDistanceMaterial());
  const hooks = threeAdapter().materialHooks;
  for (const material of [surface, depth, distance]) {
    if (leafTextures.has(material)) continue;
    const previous = hooks.read(material);
    hooks.install(material, {
      cacheKey: () => previous.cacheKey?.call(material) + '|leaves' + count,
      compile(shader, renderer) {
        previous.compile?.call(material, shader, renderer);
        patchLeafVertex(shader, uniform, count);
      },
    });
  }
  const bind = (proxy: THREE.ShaderMaterial) => {
    patchLeafVertex(proxy, uniform, count);
    const key = proxy.customProgramCacheKey();
    proxy.customProgramCacheKey = () => key + '|leaves' + count;
  };
  leafTextures.set(surface, uniform);
  bindGbufferProgram(surface, bind);
  clusterIds.set(mesh, { span: mesh.instanceMatrix.count, bind });
  mesh.addEventListener('dispose', () => {
    texture.dispose();
    depth.dispose();
    distance.dispose();
  });
  let list: readonly THREE.Matrix4[] = [];
  const write = (i: number, state?: PlacementLeaves) => {
    const spot = list[i]!;
    const box = bounds[capacity + i]!.copy(mesh.geometry.boundingBox!).applyMatrix4(
      matrix.multiplyMatrices(spot, quantization),
    );
    for (let j = 0; j < count; j++) {
      const pose = state?.poses.get(ids[j + 1]!);
      const offset = 16 * (i * count + j);
      if (pose) {
        matrix.multiplyMatrices(spot, pose.matrix).multiply(quantization).toArray(data, offset);
        box.union(pose.bounds.clone().applyMatrix4(spot));
      } else matrix.multiplyMatrices(spot, quantization).toArray(data, offset);
      history.changed(i * count + j);
      texture.addUpdateRange(offset, 16);
    }
    texture.needsUpdate = true;
    for (let at = (capacity + i) >> 1; at; at >>= 1)
      bounds[at]!.copy(bounds[2 * at]!).union(bounds[2 * at + 1]!);
    mesh.boundingBox = bounds[1]!;
    mesh.boundingBox.getBoundingSphere(mesh.boundingSphere!);
  };
  const palette = {
    bounds: (slot: number) => bounds[capacity + slot]!,
    fill(next: readonly THREE.Matrix4[], lookup: (id: string) => PlacementLeaves | undefined) {
      slots.clear();
      for (const box of bounds) box.makeEmpty();
      list = next;
      next.forEach((spot, i) => {
        const id = spots.get(spot)!;
        slots.set(id, i);
        write(i, lookup(id));
      });
    },
    move(id: string, state: PlacementLeaves) {
      const i = slots.get(id);
      if (i === undefined) return;
      write(i, state);
      markPointCasterMotion(mesh);
    },
  };
  leafPalettes.set(mesh, palette);
  return palette;
}
