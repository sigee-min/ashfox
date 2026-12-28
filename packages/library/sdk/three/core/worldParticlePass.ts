import * as THREE from 'three';
import { bindWaterMedium, createWaterMedium, sceneWaterMedium } from './worldUnderwater';
import { ASHFOX_VFX_BLENDING } from './glbPrepare';

export function particleQuad(): THREE.InstancedBufferGeometry {
  const quad = new THREE.PlaneGeometry(2, 2);
  const geometry = new THREE.InstancedBufferGeometry();
  geometry.setIndex(quad.index);
  geometry.setAttribute('position', quad.attributes.position!);
  quad.dispose();
  geometry.instanceCount = 0;
  return geometry;
}

const PARTICLE_VIEWPORT_TMP = new THREE.Vector4();

function activeViewportHeight(renderer: THREE.WebGLRenderer): number {
  renderer.getCurrentViewport(PARTICLE_VIEWPORT_TMP);
  if (PARTICLE_VIEWPORT_TMP.w > 0 || renderer.getRenderTarget() !== null) {
    return PARTICLE_VIEWPORT_TMP.w;
  }
  renderer.getViewport(PARTICLE_VIEWPORT_TMP);
  return PARTICLE_VIEWPORT_TMP.w * renderer.getPixelRatio();
}

export function particleMesh(
  geometry: THREE.InstancedBufferGeometry,
  name: string,
  order: number,
  additive: boolean,
  params: THREE.ShaderMaterialParameters,
  material = new THREE.ShaderMaterial(),
) {
  const viewportHeight = { value: 0 };
  material.setValues({
    ...params,
    uniforms: Object.assign(
      material.uniforms,
      {
        ...createWaterMedium(),
        uIsAdditive: { value: additive ? 1 : 0 },
        uHasSceneDepth: { value: 0 },
        uSceneDepthTex: { value: null },
        uSceneProjectionInverse: { value: new THREE.Matrix4() },
        uResolution: { value: new THREE.Vector2(1, 1) },
        uViewportHeight: viewportHeight,
        uReversedDepth: { value: 0 },
      },
      params.uniforms,
    ),
    fog: true,
    transparent: true,
    depthWrite: false,
    ...ASHFOX_VFX_BLENDING[additive ? 'additive' : 'blend'],
  });
  material.onBeforeRender = (_, scene) => {
    bindWaterMedium(material.uniforms, sceneWaterMedium(scene));
  };
  const mesh = new THREE.Mesh(geometry, material);
  mesh.name = name;
  mesh.frustumCulled = mesh.visible = mesh.userData.ashfoxCastShadow = false;
  mesh.renderOrder = order;
  mesh.raycast = () => {};
  mesh.onBeforeRender = (renderer) => {
    viewportHeight.value = activeViewportHeight(renderer);
  };
  return mesh;
}
