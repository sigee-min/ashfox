import assert from 'node:assert/strict';
import * as THREE from 'three';
import { WebGLShadowMap } from 'three/src/renderers/webgl/WebGLShadowMap.js';

export function mockRenderer(scene: THREE.Scene, width = 1920, height = 1080) {
  let target: THREE.WebGLRenderTarget | null = null;
  let cubeFace = 0;
  const cubeClears: { target: THREE.WebGLCubeRenderTarget; face: number }[] = [];
  let pointDraws = 0;
  const targets = new Set<THREE.WebGLRenderTarget>();
  const exposures: number[] = [];
  const properties = new WeakMap<object, Record<string, unknown>>();
  let draws = 0;
  const noop = () => undefined;
  const renderer = {
    coordinateSystem: THREE.WebGLCoordinateSystem,
    toneMapping: THREE.NoToneMapping,
    toneMappingExposure: 1,
    shadowMap: { enabled: true, autoUpdate: true, type: THREE.PCFShadowMap },
    xr: { enabled: false },
    autoClear: true,
    localClippingEnabled: false,
    state: {
      setBlending: noop,
      setScissorTest: noop,
      viewport: noop,
      buffers: {
        depth: { getReversed: () => false, setTest: noop, setMask: noop },
        color: { setClear: noop },
      },
    },
    properties: {
      get: (object: object) => {
        let props = properties.get(object);
        if (!props) properties.set(object, (props = {}));
        return props;
      },
    },
    getContext: () => ({
      getParameter: () => null,
      isEnabled: () => false,
      disable: noop,
      enable: noop,
      bindFramebuffer: noop,
      blitFramebuffer: noop,
    }),
    getRenderTarget: () => target,
    getActiveCubeFace: () => cubeFace,
    getActiveMipmapLevel: () => 0,
    setRenderTarget: (rt: THREE.WebGLRenderTarget | null, face = 0) => {
      target = rt;
      cubeFace = face;
      if (rt) {
        if (!targets.has(rt)) {
          targets.add(rt);
          rt.addEventListener('dispose', () => targets.delete(rt));
        }
        renderer.properties.get(rt).__webglFramebuffer = {};
      }
    },
    getSize: (v: THREE.Vector2) => v.set(width, height),
    getPixelRatio: () => 1,
    setClearColor: noop,
    clear: (color = true, depth = true) => {
      if (!color && depth && target instanceof THREE.WebGLCubeRenderTarget) {
        cubeClears.push({ target, face: cubeFace });
      }
    },
    render: (s: THREE.Scene, c: THREE.Camera) => {
      s.traverseVisible((obj) => {
        if (obj instanceof THREE.Mesh && obj.layers.test(c.layers)) {
          draws++;
          if (target?.depthTexture instanceof THREE.CubeDepthTexture) pointDraws++;
        }
      });
      if (s !== scene && target === null) {
        assert.equal(target, null);
        const mesh = s.children[0] as THREE.Mesh<THREE.BufferGeometry, THREE.ShaderMaterial>;
        exposures.push(Number(mesh.material.uniforms.uExposure!.value));
        assert.equal(renderer.toneMappingExposure, exposures.at(-1));
      }
    },
    renderBufferDirect: () => {
      draws++;
    },
  };
  return {
    renderer: renderer as unknown as THREE.WebGLRenderer,
    exposures,
    targets,
    cubeClears,
    pointDraws: () => pointDraws,
    draws: () => draws,
  };
}

// The r185 shadow renderer allocates real render-target objects and emits one draw per
// visible caster/group/face. Stub only its GL submissions, not the shadow pass itself.
export function renderShadowDraws(
  renderer: THREE.WebGLRenderer,
  scene: THREE.Scene,
  camera: THREE.Camera,
) {
  const shadows = new WebGLShadowMap(
    renderer,
    { update: (obj: THREE.Mesh) => obj.geometry } as ConstructorParameters<
      typeof WebGLShadowMap
    >[1],
    { maxTextureSize: 8192 } as ConstructorParameters<typeof WebGLShadowMap>[2],
  );
  shadows.enabled = true;
  scene.updateMatrixWorld(true);
  Reflect.apply(scene.onBeforeRender, scene, [renderer, scene, camera, null]);
  const lights: (THREE.PointLight | THREE.DirectionalLight)[] = [];
  scene.traverseVisible((obj) => {
    if (
      obj.castShadow &&
      ((obj as THREE.PointLight).isPointLight || (obj as THREE.DirectionalLight).isDirectionalLight)
    )
      lights.push(obj as THREE.PointLight | THREE.DirectionalLight);
  });
  shadows.render(lights, scene, camera);
  return lights;
}

export function targetBytes(target: THREE.WebGLRenderTarget): number {
  assert.equal(target.texture.format, THREE.RGBAFormat);
  const color = target.texture.type === THREE.HalfFloatType ? 8 : 4;
  if (color === 4) assert.equal(target.texture.type, THREE.UnsignedByteType);
  const depth = target.depthBuffer ? 4 : 0;
  const faces = (target.texture as THREE.CubeTexture).isCubeTexture ? 6 : 1;
  return target.width * target.height * (color + depth) * faces;
}
