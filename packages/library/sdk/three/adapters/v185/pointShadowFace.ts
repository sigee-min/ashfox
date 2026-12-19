import * as THREE from 'three';
import { POINT_SHADOW_FACE_COUNT, POINT_SHADOW_NEAR_M } from '../../../spec/pointShadows';
import type { ThreePointShadowRenderer, ThreePointShadowCaster } from '../../core/adapter';

// r185 samples a hardware depth cubemap, in OpenGL cube-face order.
const POINT_FACE_DIRS = [
  new THREE.Vector3(1, 0, 0),
  new THREE.Vector3(-1, 0, 0),
  new THREE.Vector3(0, 1, 0),
  new THREE.Vector3(0, -1, 0),
  new THREE.Vector3(0, 0, 1),
  new THREE.Vector3(0, 0, -1),
];
const POINT_FACE_UPS = [
  new THREE.Vector3(0, -1, 0),
  new THREE.Vector3(0, -1, 0),
  new THREE.Vector3(0, 0, 1),
  new THREE.Vector3(0, 0, -1),
  new THREE.Vector3(0, -1, 0),
  new THREE.Vector3(0, -1, 0),
];

interface CubeFboProps {
  readonly get?: (target: object) => { __webglFramebuffer?: unknown } | undefined;
}

function cubeFaceFramebuffer(entry: unknown, face: number): WebGLFramebuffer | null {
  if (!Array.isArray(entry)) return null;
  const slot = entry[face];
  if (Array.isArray(slot)) return (slot[0] as WebGLFramebuffer | undefined) ?? null;
  return (slot as WebGLFramebuffer | undefined) ?? null;
}

function createPointCubeTarget(
  size: number,
  name: string,
  compare: boolean,
  reversed: boolean,
): THREE.WebGLCubeRenderTarget {
  // Color attachment is unused (colorWrite = false); R8 keeps each cube at 5 B/px (1B R8 + 4B D24)
  // while remaining color-renderable in WebGL2 so static + composite cubes fit tier RT budgets.
  const cube = new THREE.WebGLCubeRenderTarget(size, {
    format: THREE.RedFormat,
    type: THREE.UnsignedByteType,
    generateMipmaps: false,
    minFilter: THREE.NearestFilter,
    magFilter: THREE.NearestFilter,
    stencilBuffer: false,
  });
  const depth = new THREE.CubeDepthTexture(size, THREE.UnsignedIntType);
  depth.name = name;
  depth.format = THREE.DepthFormat;
  depth.compareFunction = compare
    ? reversed
      ? THREE.GreaterEqualCompare
      : THREE.LessEqualCompare
    : null;
  depth.minFilter = depth.magFilter = compare ? THREE.LinearFilter : THREE.NearestFilter;
  // r185 supports CubeDepthTexture here; the declaration still narrows to a 2D depth image.
  Object.assign(cube, { depthTexture: depth });
  return cube;
}

function allocatePointCubes(
  renderer: THREE.WebGLRenderer,
  light: THREE.PointLight,
): {
  readonly composite: THREE.WebGLCubeRenderTarget;
  readonly staticCube: THREE.WebGLCubeRenderTarget;
} {
  if (renderer.shadowMap.type === THREE.VSMShadowMap)
    throw new Error('Ashfox point shadows require PCF or Basic shadow maps');
  const size = light.shadow.mapSize.x;
  const compare =
    renderer.shadowMap.type === THREE.PCFShadowMap ||
    renderer.shadowMap.type === THREE.PCFSoftShadowMap;
  const reversed = renderer.state.buffers.depth.getReversed();
  const composite = createPointCubeTarget(size, light.name + '.shadowMap', compare, reversed);
  const staticCube = createPointCubeTarget(size, light.name + '.staticShadowMap', false, reversed);
  // All untouched composite faces start at far depth, never sampling a previous light's cube.
  // Binding staticCube face 0 allocates all six static FBOs up front for later depth-copy blits.
  try {
    for (let face = 0; face < POINT_SHADOW_FACE_COUNT; face++) {
      renderer.setRenderTarget(composite, face);
      renderer.state.buffers.depth.setMask(true);
      renderer.clear(false, true, false);
    }
    renderer.setRenderTarget(staticCube, 0);
  } catch (err) {
    composite.dispose();
    staticCube.dispose();
    throw err;
  }
  light.shadow.map = composite;
  return { composite, staticCube };
}

function configurePointFaceCamera(
  renderer: THREE.WebGLRenderer,
  light: THREE.PointLight,
  face: number,
  view: THREE.Camera,
): THREE.PerspectiveCamera {
  const camera = light.shadow.camera;
  Object.assign(camera, {
    _reversedDepth: renderer.state.buffers.depth.getReversed(),
  });
  camera.near = POINT_SHADOW_NEAR_M;
  camera.far = Math.max(2 * POINT_SHADOW_NEAR_M, light.distance);
  camera.updateProjectionMatrix();
  camera.position.setFromMatrixPosition(light.matrixWorld);
  camera.up.copy(POINT_FACE_UPS[face]!);
  camera.lookAt(camera.position.clone().add(POINT_FACE_DIRS[face]!));
  camera.updateMatrixWorld(true);
  camera.layers.mask = view.layers.mask;
  light.shadow.matrix.makeTranslation(-camera.position.x, -camera.position.y, -camera.position.z);
  return camera;
}

type PointSurface = THREE.Material &
  Partial<THREE.MeshDistanceMaterialProperties> & { wireframe?: boolean };

function syncPointDepthMaterial(
  target: PointSurface,
  source: PointSurface,
  renderer: THREE.WebGLRenderer,
  light: THREE.PointLight,
): void {
  target.side =
    source.shadowSide ??
    (source.side === THREE.FrontSide
      ? THREE.BackSide
      : source.side === THREE.BackSide
        ? THREE.FrontSide
        : THREE.DoubleSide);
  target.wireframe = source.wireframe;
  target.alphaTest = source.alphaToCoverage ? 0.5 : source.alphaTest;
  target.clippingPlanes = source.clipShadows ? source.clippingPlanes : null;
  target.clipIntersection = source.clipIntersection;
  target.colorWrite = false;
  if (target instanceof THREE.MeshDistanceMaterial) {
    target.alphaMap = source.alphaMap ?? null;
    target.map = source.map ?? null;
    target.displacementMap = source.displacementMap ?? null;
    target.displacementScale = source.displacementScale ?? 1;
    target.displacementBias = source.displacementBias ?? 0;
    (renderer.properties.get(target) as { light: THREE.PointLight }).light = light;
  }
}

/**
 * Render exactly one face. A flat transient scene references the existing caster objects, so Three
 * uploads even off-view geometry and preserves skinning/instancing and custom distance shaders.
 * Matrix and ownership stay on the canonical scene; nothing is cloned or reparented.
 */
export function createPointShadowRenderer(): ThreePointShadowRenderer {
  const pass = new THREE.Scene();
  pass.matrixWorldAutoUpdate = false;
  const depth = new THREE.MeshDistanceMaterial();
  const variants = new Map<
    THREE.Material,
    { material: THREE.MeshDistanceMaterial; dispose: () => void }
  >();
  const hidden = new THREE.MeshDistanceMaterial({ visible: false });
  const staticCubes = new Map<THREE.PointLight, THREE.WebGLCubeRenderTarget>();
  function depthFor(source: THREE.Material): THREE.MeshDistanceMaterial {
    let entry = variants.get(source);
    if (!entry) {
      const material = depth.clone();
      const dispose = () => {
        source.removeEventListener('dispose', dispose);
        material.dispose();
        variants.delete(source);
      };
      entry = { material, dispose };
      variants.set(source, entry);
      source.addEventListener('dispose', dispose);
    }
    return entry.material;
  }
  function bindCaster(
    mesh: ThreePointShadowCaster,
    renderer: THREE.WebGLRenderer,
    light: THREE.PointLight,
    view: THREE.Camera,
  ): () => void {
    const { material, children, frustumCulled, onBeforeRender, onAfterRender } = mesh;
    const sources = Array.isArray(material) ? material : [material];
    const depths = sources.map((m) => {
      if (!m.visible) return hidden;
      const target = mesh.customDistanceMaterial ?? depthFor(m);
      syncPointDepthMaterial(target, m, renderer, light);
      return target;
    });
    mesh.material = Array.isArray(material) ? depths : depths[0]!;
    mesh.children = [];
    mesh.frustumCulled = false;
    mesh.onBeforeRender = (r, _s, c, g, m, group) => {
      const index =
        group && 'materialIndex' in group && typeof group.materialIndex === 'number'
          ? group.materialIndex
          : 0;
      const source = sources[index]!;
      syncPointDepthMaterial(m, source, r, light);
      // r185 passes the caster object, despite the declaration naming this argument Scene.
      Reflect.apply(mesh.onBeforeShadow, mesh, [r, mesh, view, c, g, m, group]);
    };
    mesh.onAfterRender = (r, _s, c, g, m, group) => {
      Reflect.apply(mesh.onAfterShadow, mesh, [r, mesh, view, c, g, m, group]);
    };
    return () => {
      mesh.material = material;
      mesh.children = children;
      mesh.frustumCulled = frustumCulled;
      mesh.onBeforeRender = onBeforeRender;
      mesh.onAfterRender = onAfterRender;
    };
  }

  function renderIntoCube(
    renderer: THREE.WebGLRenderer,
    light: THREE.PointLight,
    cube: THREE.WebGLCubeRenderTarget,
    face: number,
    casters: readonly ThreePointShadowCaster[],
    view: THREE.Camera,
    clearFirst: boolean,
  ): void {
    const target = renderer.getRenderTarget();
    const previousFace = renderer.getActiveCubeFace();
    const mip = renderer.getActiveMipmapLevel();
    const auto = renderer.autoClear;
    const shadowAuto = renderer.shadowMap.autoUpdate;
    const shadowDirty = renderer.shadowMap.needsUpdate;
    const restore: (() => void)[] = [];
    try {
      const camera = configurePointFaceCamera(renderer, light, face, view);
      for (const mesh of casters) restore.push(bindCaster(mesh, renderer, light, view));
      pass.children = [...casters];
      renderer.autoClear = false;
      renderer.setRenderTarget(cube, face);
      renderer.state.buffers.depth.setMask(true);
      if (clearFirst) renderer.clear(false, true, false);
      // This is a depth-only submission, not another camera's shadow update.
      // Suppress even an explicitly requested native update until the main pass.
      renderer.shadowMap.autoUpdate = false;
      renderer.shadowMap.needsUpdate = false;
      if (casters.length) renderer.render(pass, camera);
    } finally {
      pass.children = [];
      for (const undo of restore) undo();
      renderer.autoClear = auto;
      renderer.shadowMap.autoUpdate = shadowAuto;
      renderer.shadowMap.needsUpdate = shadowDirty;
      renderer.setRenderTarget(target, previousFace, mip);
    }
  }

  function releaseCube(light: THREE.PointLight): void {
    const staticCube = staticCubes.get(light);
    if (staticCube) {
      staticCube.dispose();
      staticCubes.delete(light);
    }
    light.shadow.dispose();
    light.shadow.map = null;
    light.shadow.mapPass = null;
    light.shadow.intensity = 0;
  }

  return {
    prepareCube(renderer, light) {
      const target = renderer.getRenderTarget();
      const face = renderer.getActiveCubeFace();
      const mip = renderer.getActiveMipmapLevel();
      const priorStatic = staticCubes.get(light);
      if (priorStatic) {
        priorStatic.dispose();
        staticCubes.delete(light);
      }
      try {
        const { staticCube } = allocatePointCubes(renderer, light);
        staticCubes.set(light, staticCube);
      } finally {
        renderer.setRenderTarget(target, face, mip);
      }
    },
    releaseCube,
    renderStaticFace(renderer, light, face, casters, view) {
      const staticCube = staticCubes.get(light);
      if (!staticCube) throw new Error('Expected static point shadow cube');
      renderIntoCube(renderer, light, staticCube, face, casters, view, true);
    },
    copyStaticFace(renderer, light, face) {
      const staticCube = staticCubes.get(light);
      const map = light.shadow.map;
      if (!staticCube || !(map instanceof THREE.WebGLCubeRenderTarget)) return false;
      const gl =
        typeof renderer.getContext === 'function'
          ? (renderer.getContext() as WebGL2RenderingContext | null)
          : null;
      const props = (renderer as THREE.WebGLRenderer & { readonly properties?: CubeFboProps })
        .properties;
      if (!gl || typeof gl.blitFramebuffer !== 'function' || !props?.get) return false;
      const srcFbo = cubeFaceFramebuffer(
        (props.get(staticCube) as { __webglFramebuffer?: unknown } | undefined)?.__webglFramebuffer,
        face,
      );
      const dstFbo = cubeFaceFramebuffer(
        (props.get(map) as { __webglFramebuffer?: unknown } | undefined)?.__webglFramebuffer,
        face,
      );
      if (!srcFbo || !dstFbo) return false;
      const size = map.width;
      const prevRead = gl.getParameter(gl.READ_FRAMEBUFFER_BINDING) as WebGLFramebuffer | null;
      const prevDraw = gl.getParameter(gl.DRAW_FRAMEBUFFER_BINDING) as WebGLFramebuffer | null;
      const scissorWasOn = typeof gl.isEnabled === 'function' && gl.isEnabled(gl.SCISSOR_TEST);
      if (scissorWasOn) gl.disable(gl.SCISSOR_TEST);
      try {
        gl.bindFramebuffer(gl.READ_FRAMEBUFFER, srcFbo);
        gl.bindFramebuffer(gl.DRAW_FRAMEBUFFER, dstFbo);
        gl.blitFramebuffer(0, 0, size, size, 0, 0, size, size, gl.DEPTH_BUFFER_BIT, gl.NEAREST);
        return true;
      } finally {
        if (scissorWasOn) gl.enable(gl.SCISSOR_TEST);
        gl.bindFramebuffer(gl.READ_FRAMEBUFFER, prevRead);
        gl.bindFramebuffer(gl.DRAW_FRAMEBUFFER, prevDraw);
      }
    },
    renderDynamicFace(renderer, light, face, casters, view, clearFirst = false) {
      const map = light.shadow.map;
      if (!(map instanceof THREE.WebGLCubeRenderTarget))
        throw new Error('Expected point shadow cube');
      renderIntoCube(renderer, light, map, face, casters, view, clearFirst);
    },
    dispose() {
      for (const cube of staticCubes.values()) cube.dispose();
      staticCubes.clear();
      for (const entry of variants.values()) entry.dispose();
      depth.dispose();
      hidden.dispose();
    },
  };
}
