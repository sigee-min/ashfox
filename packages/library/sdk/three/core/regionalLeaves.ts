import * as THREE from 'three';
import { threeAdapter } from './adapter';
import { bindGbufferProgram } from './postGbuffer';
import { clusterIds, regionalPoses, RegionalPoses } from './post/motion';
import { markPointCasterMotion } from './shadowCasters';
import { caster } from './regionalClusters';
import type { PlacementLeaves } from './spatial/regional';

export const leafPalettes = new WeakMap<THREE.InstancedMesh, ReturnType<typeof bindLeafPalette>>();
const leafTextures = new WeakMap<THREE.Material, { value: THREE.DataTexture | null }>();
type LeafShader = Pick<THREE.WebGLProgramParametersWithUniforms, 'vertexShader' | 'uniforms'>;

// Fixed geometry keeps the native instance matrix. The rigid joints share
// its quantization transform and need one extra matrix each, with no index split.
function patchLeafVertex(
  shader: LeafShader,
  texture: { value: THREE.DataTexture | null },
  layout: THREE.Vector2,
) {
  shader.uniforms.ashfoxLeafLayout = { value: layout };
  if (shader.uniforms.ashfoxLeafMatrices) {
    shader.uniforms.ashfoxLeafMatrices = texture;
    return;
  }
  shader.uniforms.ashfoxLeafMatrices = texture;
  shader.vertexShader =
    `
 attribute vec4 skinIndex;
 uniform highp sampler2D ashfoxLeafMatrices;
 uniform ivec2 ashfoxLeafLayout;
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
 int joint=int(skinIndex.x);
 int fixedJoint=ashfoxLeafLayout.y;
 int leafSlot=ashfoxLeafLayout.x==0 || joint==fixedJoint? -1 : leafRow*ashfoxLeafLayout.x+joint-(joint>fixedJoint?1:0);
 mat4 leafInstance=leafMatrix(leafSlot,instanceMatrix);
 #define instanceMatrix leafInstance
 `,
      )
      .replace('int jointSlot = gl_InstanceID;', 'int jointSlot = leafSlot;');
}

// Fixed and jointed array instances share a vertex program in every pass.
// A zero joint count uses the native matrix without fetching a palette.
export function bindInstanceProgram(
  mesh: THREE.InstancedMesh,
  layout = new THREE.Vector2(),
  texture: THREE.DataTexture | null = null,
) {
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
      cacheKey: () => previous.cacheKey?.call(material) + '|leaves',
      compile(shader, renderer) {
        previous.compile?.call(material, shader, renderer);
        patchLeafVertex(shader, uniform, layout);
      },
    });
  }
  const bind = (proxy: THREE.ShaderMaterial) => {
    patchLeafVertex(proxy, uniform, layout);
    const key = proxy.customProgramCacheKey();
    proxy.customProgramCacheKey = () => key + '|leaves';
  };
  leafTextures.set(surface, uniform);
  bindGbufferProgram(surface, bind);
  clusterIds.set(mesh, { span: mesh.instanceMatrix.count, bind });
  mesh.addEventListener('dispose', () => {
    texture?.dispose();
    depth.dispose();
    distance.dispose();
  });
}

export function bindLeafPalette(
  mesh: THREE.InstancedMesh,
  ids: readonly string[],
  spots: WeakMap<THREE.Matrix4, string>,
  quantization: THREE.Matrix4,
) {
  const fixed = [...ids, ''].indexOf('');
  const moving = ids.filter(Boolean);
  const count = moving.length;
  const layout = new THREE.Vector2(count, fixed);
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
  bindInstanceProgram(mesh, layout, texture);
  let list: readonly THREE.Matrix4[] = [];
  const write = (i: number, state?: PlacementLeaves) => {
    const spot = list[i]!;
    const box = bounds[capacity + i]!.copy(mesh.geometry.boundingBox!).applyMatrix4(
      matrix.multiplyMatrices(spot, quantization),
    );
    for (let j = 0; j < count; j++) {
      const pose = state?.poses.get(moving[j]!);
      const offset = 16 * (i * count + j);
      if (pose) {
        matrix.multiplyMatrices(spot, pose.matrix).multiply(quantization).toArray(data, offset);
        box.union(
          pose.boxes.length
            ? pose.bounds.clone().applyMatrix4(spot)
            : mesh.geometry.boundingBox!.clone().applyMatrix4(matrix),
        );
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
