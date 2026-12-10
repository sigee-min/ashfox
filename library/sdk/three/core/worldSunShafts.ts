import * as THREE from 'three';
import type { AshfoxWorldSunShaft } from './worldTypes';

const shaftVertex = `
  attribute float fade;
  varying float vFade;
  void main() {
    vFade = fade;
    gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
  }
`;
const shaftFragment = `
  uniform vec3 shaftColor;
  uniform float opacity;
  varying float vFade;
  void main() {
    gl_FragColor = vec4(shaftColor, opacity * vFade * vFade);
    #include <tonemapping_fragment>
    #include <colorspace_fragment>
  }
`;

function createShaftSlice(descriptor: AshfoxWorldSunShaft) {
  const [a, b, c, d] = descriptor.corners.map((p) => new THREE.Vector3(...p));
  const entrance = a!.clone().lerp(b!, 0.5);
  const tail = d!.clone().lerp(c!, 0.5);
  const width = b!.distanceTo(a!) * 0.5;
  const length = entrance.distanceTo(tail);
  const geometry = new THREE.BufferGeometry();
  geometry.setIndex([0, 1, 2, 0, 2, 3]);
  geometry.setAttribute('position', new THREE.BufferAttribute(new Float32Array(12), 3));
  geometry.setAttribute('fade', new THREE.Float32BufferAttribute([1, 1, 0, 0], 1));
  const material = new THREE.ShaderMaterial({
    uniforms: {
      shaftColor: { value: new THREE.Color() },
      opacity: { value: 0 },
    },
    vertexShader: shaftVertex,
    fragmentShader: shaftFragment,
    transparent: true,
    depthWrite: false,
    blending: THREE.AdditiveBlending,
    side: THREE.DoubleSide,
  });
  const mesh = new THREE.Mesh(geometry, material);
  mesh.visible = false;
  mesh.frustumCulled = false;
  return {
    mesh,
    entrance,
    length,
    width,
    axis: b!.clone().sub(a!).normalize(),
    inward: new THREE.Vector3(...descriptor.inward),
    min: new THREE.Vector3(...descriptor.roomMin),
    max: new THREE.Vector3(...descriptor.roomMax),
    intensity: descriptor.alpha,
  };
}

export function createWorldSunShafts(
  root: THREE.Object3D,
  descriptors: readonly AshfoxWorldSunShaft[],
) {
  const group = new THREE.Group();
  group.name = 'ashfoxWorldSunShafts';
  const slices = descriptors.map(createShaftSlice);
  for (const slice of slices) group.add(slice.mesh);
  root.add(group);
  const direction = new THREE.Vector3();
  const inverse = new THREE.Matrix4();
  const tail = new THREE.Vector3();
  const at = new THREE.Vector3();
  const localCamera = new THREE.Vector3();
  return {
    update(
      camera: THREE.Camera | undefined,
      sun: THREE.Vector3,
      color: THREE.Color,
      weather: number,
    ) {
      if (camera) root.worldToLocal(camera.getWorldPosition(localCamera));
      direction.copy(sun).negate().transformDirection(inverse.copy(root.matrixWorld).invert());
      for (const s of slices) {
        const incident = Math.max(0, direction.dot(s.inward));
        const opacity =
          s.intensity *
          Math.min(1, incident * 2) *
          Math.min(1, Math.max(0, sun.y) * 4) *
          weather *
          0.36;
        s.mesh.visible =
          opacity > 0.001 && (!camera || s.entrance.distanceToSquared(localCamera) < 2304);
        if (!s.mesh.visible) continue;
        let length = s.length;
        for (const axis of ['x', 'y', 'z'] as const) {
          const component = direction[axis];
          if (Math.abs(component) < 1e-5) continue;
          const edge = component > 0 ? s.max[axis] : s.min[axis];
          length = Math.min(length, Math.max(0, (edge - s.entrance[axis]) / component));
        }
        tail.copy(s.entrance).addScaledVector(direction, length);
        const positions = s.mesh.geometry.getAttribute('position');
        for (let i = 0; i < 4; i += 1) {
          const spread = i < 2 ? s.width : s.width * 1.28;
          const side = i === 0 || i === 3 ? -1 : 1;
          at.copy(i < 2 ? s.entrance : tail).addScaledVector(s.axis, side * spread);
          if (i >= 2) at.clamp(s.min, s.max);
          positions.setXYZ(i, at.x, at.y, at.z);
        }
        positions.needsUpdate = true;
        s.mesh.material.uniforms.opacity!.value = opacity;
        s.mesh.material.uniforms.shaftColor!.value.copy(color);
      }
    },
    dispose() {
      for (const { mesh } of slices) {
        mesh.geometry.dispose();
        mesh.material.dispose();
      }
      group.removeFromParent();
    },
  };
}
