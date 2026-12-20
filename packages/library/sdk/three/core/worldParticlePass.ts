import * as THREE from 'three';

export function particleQuad(): THREE.InstancedBufferGeometry {
  const quad = new THREE.PlaneGeometry(2, 2);
  const geometry = new THREE.InstancedBufferGeometry();
  geometry.setIndex(quad.index);
  geometry.setAttribute('position', quad.attributes.position!);
  quad.dispose();
  geometry.instanceCount = 0;
  return geometry;
}

export function particleMesh(
  geometry: THREE.InstancedBufferGeometry,
  name: string,
  order: number,
  additive: boolean,
  params: THREE.ShaderMaterialParameters,
) {
  const material = new THREE.ShaderMaterial({
    ...params,
    uniforms: Object.assign(
      {
        uHasSceneDepth: { value: 0 },
        uSceneDepthTex: { value: null },
        uSceneProjectionInverse: { value: new THREE.Matrix4() },
        uResolution: { value: new THREE.Vector2(1, 1) },
        uReversedDepth: { value: 0 },
      },
      params.uniforms,
    ),
    fog: true,
    transparent: true,
    depthWrite: false,
    blending: additive ? THREE.AdditiveBlending : THREE.NormalBlending,
  });
  const mesh = new THREE.Mesh(geometry, material);
  mesh.name = name;
  mesh.frustumCulled = mesh.visible = mesh.userData.ashfoxCastShadow = false;
  mesh.renderOrder = order;
  mesh.raycast = () => {};
  return mesh;
}
