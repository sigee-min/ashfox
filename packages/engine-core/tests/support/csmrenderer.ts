import assert from 'node:assert/strict';
import * as THREE from 'three';
import { WebGLShadowMap } from 'three/src/renderers/webgl/WebGLShadowMap.js';

function mockRenderbufferSamples(
  colorSamples: readonly number[] = [],
  depthSamples: readonly number[] = [],
) {
  const RENDERBUFFER = 0x8d41;
  const RGBA16F = 0x881a;
  const DEPTH_COMPONENT24 = 0x81a6;
  const SAMPLES = 0x80a9;
  return {
    RENDERBUFFER,
    RGBA16F,
    DEPTH_COMPONENT24,
    SAMPLES,
    getInternalformatParameter: (target: number, format: number, pname: number) => {
      assert.equal(target, RENDERBUFFER);
      assert.equal(pname, SAMPLES);
      assert.ok(format === RGBA16F || format === DEPTH_COMPONENT24);
      return Int32Array.from(format === RGBA16F ? colorSamples : depthSamples);
    },
  };
}

export const mockFramebufferBlit = (blitFramebuffer: (...args: number[]) => void) => ({
  ...mockRenderbufferSamples(),
  READ_FRAMEBUFFER_BINDING: 0x8caa,
  DRAW_FRAMEBUFFER_BINDING: 0x8ca6,
  READ_FRAMEBUFFER: 0x8ca8,
  DRAW_FRAMEBUFFER: 0x8ca9,
  COLOR_BUFFER_BIT: 0x4000,
  DEPTH_BUFFER_BIT: 0x0100,
  NEAREST: 0x2600,
  SCISSOR_TEST: 0x0c11,
  getParameter: (_pname: number) => null,
  isEnabled: () => false,
  disable: () => undefined,
  enable: () => undefined,
  bindFramebuffer: () => undefined,
  blitFramebuffer,
});

export function mockRenderer(
  scene: THREE.Scene,
  width = 1920,
  height = 1080,
  samples: readonly [color: readonly number[], depth: readonly number[]] = [
    [4, 2],
    [4, 2],
  ],
) {
  let target: THREE.WebGLRenderTarget | null = null;
  let cubeFace = 0;
  let mipLevel = 0;
  const cubeClears: { target: THREE.WebGLCubeRenderTarget; face: number }[] = [];
  const depthBlits: {
    src: THREE.WebGLCubeRenderTarget;
    dst: THREE.WebGLCubeRenderTarget;
    face: number;
  }[] = [];
  const pointDrawLog: {
    target: THREE.WebGLCubeRenderTarget;
    face: number;
    mesh: THREE.Mesh;
  }[] = [];
  let pointDraws = 0;
  const targets = new Set<THREE.WebGLRenderTarget>();
  const exposures: number[] = [];
  const properties = new WeakMap<object, Record<string, unknown>>();
  let readFbo: unknown = null;
  let drawFbo: unknown = null;
  let draws = 0;
  const noop = () => undefined;
  const renderer = {
    coordinateSystem: THREE.WebGLCoordinateSystem,
    capabilities: { maxSamples: 4, maxTextureSize: 16384 },
    toneMapping: THREE.NoToneMapping,
    toneMappingExposure: 1,
    shadowMap: {
      enabled: true,
      autoUpdate: true,
      needsUpdate: false,
      type: THREE.PCFShadowMap,
    },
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
      ...mockRenderbufferSamples(...samples),
      COLOR_BUFFER_BIT: 0x4000,
      READ_FRAMEBUFFER: 0x8ca8,
      DRAW_FRAMEBUFFER: 0x8ca9,
      READ_FRAMEBUFFER_BINDING: 0x8caa,
      DRAW_FRAMEBUFFER_BINDING: 0x8ca6,
      SCISSOR_TEST: 0x0c11,
      DEPTH_BUFFER_BIT: 0x0100,
      NEAREST: 0x2600,
      getParameter: (pname: number) =>
        pname === 0x8caa ? readFbo : pname === 0x8ca6 ? drawFbo : null,
      isEnabled: () => false,
      disable: noop,
      enable: noop,
      bindFramebuffer: (binding: number, fbo: unknown) => {
        if (binding === 0x8ca8) readFbo = fbo;
        if (binding === 0x8ca9) drawFbo = fbo;
      },
      blitFramebuffer: (
        _sx0: number,
        _sy0: number,
        _sx1: number,
        _sy1: number,
        _dx0: number,
        _dy0: number,
        _dx1: number,
        _dy1: number,
        mask: number,
      ) => {
        if (mask & 0x0100) {
          const src = readFbo as { target?: THREE.WebGLCubeRenderTarget; face?: number } | null;
          const dst = drawFbo as { target?: THREE.WebGLCubeRenderTarget; face?: number } | null;
          if (src?.target && dst?.target && src.face !== undefined) {
            depthBlits.push({ src: src.target, dst: dst.target, face: src.face });
          }
        }
      },
    }),
    getRenderTarget: () => target,
    getActiveCubeFace: () => cubeFace,
    getActiveMipmapLevel: () => mipLevel,
    setRenderTarget: (rt: THREE.WebGLRenderTarget | null, face = 0, mip = 0) => {
      target = rt;
      cubeFace = face;
      mipLevel = mip;
      if (rt) {
        if (!targets.has(rt)) {
          targets.add(rt);
          rt.addEventListener('dispose', () => targets.delete(rt));
        }
        const props = renderer.properties.get(rt);
        if (!props.__webglFramebuffer) {
          props.__webglFramebuffer =
            rt instanceof THREE.WebGLCubeRenderTarget
              ? Array.from({ length: 6 }, (_, i) => ({ target: rt, face: i }))
              : {};
        }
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
          if (
            target instanceof THREE.WebGLCubeRenderTarget &&
            target.depthTexture instanceof THREE.CubeDepthTexture
          ) {
            pointDraws++;
            pointDrawLog.push({ target, face: cubeFace, mesh: obj });
          }
        }
      });
      if (s !== scene && target === null) {
        assert.equal(target, null);
        const mesh = s.children[0] as THREE.Mesh<THREE.BufferGeometry, THREE.ShaderMaterial>;
        exposures.push(2 ** Number(mesh.material.uniforms.uExposureBias!.value));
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
    depthBlits,
    pointDrawLog,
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
  if (scene.matrixWorldAutoUpdate) scene.updateMatrixWorld();
  Reflect.apply(scene.onBeforeRender, scene, [renderer, scene, camera, null]);
  shadows.enabled = renderer.shadowMap.enabled;
  shadows.autoUpdate = renderer.shadowMap.autoUpdate;
  shadows.needsUpdate = renderer.shadowMap.needsUpdate;
  const lights: (THREE.PointLight | THREE.DirectionalLight)[] = [];
  scene.traverseVisible((obj) => {
    if (
      obj.castShadow &&
      ((obj as THREE.PointLight).isPointLight || (obj as THREE.DirectionalLight).isDirectionalLight)
    )
      lights.push(obj as THREE.PointLight | THREE.DirectionalLight);
  });
  shadows.render(lights, scene, camera);
  renderer.shadowMap.needsUpdate = shadows.needsUpdate;
  return lights;
}

export function targetBytes(target: THREE.WebGLRenderTarget): number {
  const color = target.textures.reduce((bytes, texture) => {
    const channels =
      texture.format === THREE.RedFormat ? 1 : texture.format === THREE.RGFormat ? 2 : 4;
    if (channels === 4) assert.equal(texture.format, THREE.RGBAFormat);
    const perChannel =
      texture.type === THREE.FloatType ? 4 : texture.type === THREE.HalfFloatType ? 2 : 1;
    if (perChannel === 1) assert.equal(texture.type, THREE.UnsignedByteType);
    return bytes + channels * perChannel;
  }, 0);
  const depth = target.depthBuffer ? 4 : 0;
  const faces = (target.texture as THREE.CubeTexture).isCubeTexture ? 6 : 1;
  return target.width * target.height * (color + depth) * faces * (1 + target.samples);
}
