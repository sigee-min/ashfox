import * as THREE from 'three';
import { threeAdapter } from './adapter';

export type DrawWorldPost = (
  material: THREE.ShaderMaterial,
  target: THREE.WebGLRenderTarget | null,
) => void;

export function createPostMaterial(
  name: string,
  fragmentShader: string,
  uniforms: Record<string, THREE.IUniform>,
  defines: Record<string, number | string> = {},
): THREE.ShaderMaterial {
  return new THREE.ShaderMaterial({
    name,
    vertexShader: threeAdapter().shaders.worldGradeVert,
    fragmentShader,
    uniforms,
    defines,
    depthTest: false,
    depthWrite: false,
    toneMapped: false,
  });
}

export function postTarget(
  width: number,
  height: number,
  scale: number,
  count = 1,
  format: THREE.PixelFormat = THREE.RGBAFormat,
  filter: THREE.MagnificationTextureFilter = THREE.LinearFilter,
): THREE.WebGLRenderTarget {
  const target = new THREE.WebGLRenderTarget(
    Math.max(1, Math.floor(width * scale)),
    Math.max(1, Math.floor(height * scale)),
    {
      type: threeAdapter().renderer.halfFloatType,
      depthBuffer: false,
      count,
      format,
      minFilter: filter,
      magFilter: filter,
    },
  );
  return target;
}

export function setPostDefine(material: THREE.ShaderMaterial, key: string, enabled: boolean): void {
  if (Boolean(material.defines[key]) === enabled) return;
  if (enabled) material.defines[key] = 1;
  else delete material.defines[key];
  material.needsUpdate = true;
}

export const POST_HDR_BYTES_PER_PIXEL = 8;
