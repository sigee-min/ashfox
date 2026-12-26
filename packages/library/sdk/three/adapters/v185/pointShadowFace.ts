import * as THREE from 'three';
import { POINT_SHADOW_FACE_COUNT, POINT_SHADOW_NEAR_M } from '../../../spec/pointShadows';
import { type ThreePointShadowRenderer, type ThreePointShadowCaster } from '../../core/adapter';
import { withDepthBlitState, withRenderPassState } from '../../core/depthSurface/index';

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

const POINT_FACE_TARGET = new THREE.Vector3();

interface PooledCubePair {
  readonly owner: THREE.WebGLRenderer;
  readonly gen: number;
  readonly composite: THREE.WebGLCubeRenderTarget;
  readonly staticCube: THREE.WebGLCubeRenderTarget;
  readonly size: number;
  readonly compare: boolean;
  readonly reversed: boolean;
}

interface RendererContextSlot {
  readonly canvas: EventTarget | null;
  gen: number;
  readonly onLost: () => void;
  readonly onRestored: () => void;
}

const isGlContextLost = (renderer: THREE.WebGLRenderer): boolean => {
  const gl = typeof renderer.getContext === 'function' ? renderer.getContext() : null;
  return Boolean(gl && typeof gl.isContextLost === 'function' && gl.isContextLost());
};

const canvasOf = (renderer: THREE.WebGLRenderer): EventTarget | null => {
  const dom = (renderer as { domElement?: unknown }).domElement;
  return dom && typeof (dom as EventTarget).addEventListener === 'function'
    ? (dom as EventTarget)
    : null;
};

const detachAllRendererSlots = (contexts: Map<THREE.WebGLRenderer, RendererContextSlot>): void => {
  for (const slot of contexts.values()) detachRendererSlot(slot);
  contexts.clear();
};

const activeBlitGl = (renderer: THREE.WebGLRenderer): WebGL2RenderingContext | null => {
  const gl =
    typeof renderer.getContext === 'function'
      ? (renderer.getContext() as WebGL2RenderingContext | null)
      : null;
  if (!gl || gl.isContextLost?.() || typeof gl.blitFramebuffer !== 'function') return null;
  return gl;
};

const detachRendererSlot = (slot: RendererContextSlot): void => {
  slot.canvas?.removeEventListener('webglcontextlost', slot.onLost);
  slot.canvas?.removeEventListener('webglcontextrestored', slot.onRestored);
};

const releaseOwnerCubesFrom = (
  pool: Map<THREE.PointLight, PooledCubePair>,
  owner: THREE.WebGLRenderer,
  releaseCube: (light: THREE.PointLight) => void,
): void => {
  for (const [light, entry] of [...pool]) {
    if (entry.owner === owner) releaseCube(light);
  }
};

const trackRendererContext = (
  contexts: Map<THREE.WebGLRenderer, RendererContextSlot>,
  pool: Map<THREE.PointLight, PooledCubePair>,
  releaseCube: (light: THREE.PointLight) => void,
  renderer: THREE.WebGLRenderer,
): number => {
  const canvas = canvasOf(renderer);
  let slot = contexts.get(renderer);
  if (slot && slot.canvas !== canvas) {
    detachRendererSlot(slot);
    slot = undefined;
  }
  if (!slot) {
    const reset = (): void => {
      next.gen += 1;
      releaseOwnerCubesFrom(pool, renderer, releaseCube);
    };
    const next: RendererContextSlot = { canvas, gen: 0, onLost: reset, onRestored: reset };
    canvas?.addEventListener('webglcontextlost', next.onLost);
    canvas?.addEventListener('webglcontextrestored', next.onRestored);
    contexts.set(renderer, next);
    slot = next;
  }
  return slot.gen;
};

const isCubeReusable = (
  existing: PooledCubePair | undefined,
  renderer: THREE.WebGLRenderer,
  gen: number,
  cfg: { readonly size: number; readonly compare: boolean; readonly reversed: boolean },
): existing is PooledCubePair =>
  Boolean(
    existing &&
    existing.owner === renderer &&
    existing.gen === gen &&
    existing.size === cfg.size &&
    existing.compare === cfg.compare &&
    existing.reversed === cfg.reversed,
  );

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

function clearCompositeFaces(
  renderer: THREE.WebGLRenderer,
  composite: THREE.WebGLCubeRenderTarget,
): void {
  for (let face = 0; face < POINT_SHADOW_FACE_COUNT; face++) {
    renderer.setRenderTarget(composite, face);
    renderer.state.buffers.depth.setMask(true);
    renderer.clear(false, true, false);
  }
}

function resolveCubeConfig(renderer: THREE.WebGLRenderer, light: THREE.PointLight) {
  if (renderer.shadowMap.type === THREE.VSMShadowMap)
    throw new Error('Ashfox point shadows require PCF or Basic shadow maps');
  return {
    size: light.shadow.mapSize.x,
    compare:
      renderer.shadowMap.type === THREE.PCFShadowMap ||
      renderer.shadowMap.type === THREE.PCFSoftShadowMap,
    reversed: renderer.state.buffers.depth.getReversed(),
  };
}

function allocatePointCubes(
  renderer: THREE.WebGLRenderer,
  gen: number,
  light: THREE.PointLight,
  cfg: { readonly size: number; readonly compare: boolean; readonly reversed: boolean },
): PooledCubePair {
  const composite = createPointCubeTarget(
    cfg.size,
    light.name + '.shadowMap',
    cfg.compare,
    cfg.reversed,
  );
  const staticCube = createPointCubeTarget(
    cfg.size,
    light.name + '.staticShadowMap',
    false,
    cfg.reversed,
  );
  // All untouched composite faces start at far depth, never sampling a previous light's cube.
  // Binding staticCube face 0 allocates all six static FBOs up front for later depth-copy blits.
  try {
    clearCompositeFaces(renderer, composite);
    renderer.setRenderTarget(staticCube, 0);
  } catch (err) {
    composite.dispose();
    staticCube.dispose();
    throw err;
  }
  light.shadow.map = composite;
  return { owner: renderer, gen, composite, staticCube, ...cfg };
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
  POINT_FACE_TARGET.copy(camera.position).add(POINT_FACE_DIRS[face]!);
  camera.lookAt(POINT_FACE_TARGET);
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

function submitPointFace(
  renderer: THREE.WebGLRenderer,
  cube: THREE.WebGLCubeRenderTarget,
  face: number,
  pass: THREE.Scene,
  camera: THREE.Camera,
  clearFirst: boolean,
  hasCasters: boolean,
): void {
  renderer.autoClear = false;
  renderer.setRenderTarget(cube, face);
  renderer.state.buffers.depth.setMask(true);
  if (clearFirst) renderer.clear(false, true, false);
  // This is a depth-only submission, not another camera's shadow update.
  // Suppress even an explicitly requested native update until the main pass.
  renderer.shadowMap.autoUpdate = false;
  renderer.shadowMap.needsUpdate = false;
  if (hasCasters) renderer.render(pass, camera);
}

/**
 * A flat transient scene that references the existing caster objects, so Three uploads even off-view
 * geometry and preserves skinning/instancing and custom distance shaders. Matrix and ownership stay
 * on the canonical scene; nothing is cloned or reparented.
 */
function createCasterPass() {
  const pass = new THREE.Scene();
  pass.matrixWorldAutoUpdate = false;
  const depth = new THREE.MeshDistanceMaterial();
  const variants = new Map<
    THREE.Material,
    { material: THREE.MeshDistanceMaterial; dispose: () => void }
  >();
  const hidden = new THREE.MeshDistanceMaterial({ visible: false });
  const restoreScratch: (() => void)[] = [];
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
    const original = mesh.geometry.drawRange;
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
      g.drawRange = original;
      Reflect.apply(mesh.onAfterShadow, mesh, [r, mesh, view, c, g, m, group]);
    };
    return () => {
      mesh.geometry.drawRange = original;
      mesh.material = material;
      mesh.children = children;
      mesh.frustumCulled = frustumCulled;
      mesh.onBeforeRender = onBeforeRender;
      mesh.onAfterRender = onAfterRender;
    };
  }

  return {
    /** Runs a face pass over the casters while they wear their distance materials. */
    run(
      renderer: THREE.WebGLRenderer,
      light: THREE.PointLight,
      face: number,
      casters: readonly ThreePointShadowCaster[],
      view: THREE.Camera,
      submit: (scene: THREE.Scene, camera: THREE.Camera) => void,
    ): void {
      const shadowAuto = renderer.shadowMap.autoUpdate;
      const shadowDirty = renderer.shadowMap.needsUpdate;
      restoreScratch.length = 0;
      try {
        const camera = configurePointFaceCamera(renderer, light, face, view);
        pass.children.length = 0;
        for (let i = 0; i < casters.length; i++) {
          const mesh = casters[i]!;
          restoreScratch.push(bindCaster(mesh, renderer, light, view));
          pass.children.push(mesh);
        }
        withRenderPassState(renderer, () => submit(pass, camera));
      } finally {
        pass.children.length = 0;
        for (let i = 0; i < restoreScratch.length; i++) restoreScratch[i]!();
        restoreScratch.length = 0;
        renderer.shadowMap.autoUpdate = shadowAuto;
        renderer.shadowMap.needsUpdate = shadowDirty;
      }
    },
    dispose(): void {
      restoreScratch.length = 0;
      for (const entry of variants.values()) entry.dispose();
      depth.dispose();
      hidden.dispose();
    },
  };
}

/** Renders exactly one cube face at a time, from pooled static and composite cubes. */
export function createPointShadowRenderer(): ThreePointShadowRenderer {
  const casterPass = createCasterPass();
  const pool = new Map<THREE.PointLight, PooledCubePair>();
  const contexts = new Map<THREE.WebGLRenderer, RendererContextSlot>();

  function renderIntoCube(
    renderer: THREE.WebGLRenderer,
    light: THREE.PointLight,
    cube: THREE.WebGLCubeRenderTarget,
    face: number,
    casters: readonly ThreePointShadowCaster[],
    view: THREE.Camera,
    clearFirst: boolean,
  ): void {
    casterPass.run(renderer, light, face, casters, view, (scene, camera) =>
      submitPointFace(renderer, cube, face, scene, camera, clearFirst, casters.length > 0),
    );
  }

  function releaseCube(light: THREE.PointLight): void {
    const entry = pool.get(light);
    if (entry) {
      entry.staticCube.dispose();
      entry.composite.dispose();
      pool.delete(light);
    }
    light.shadow.dispose();
    light.shadow.map = null;
    light.shadow.mapPass = null;
    light.shadow.intensity = 0;
  }

  return {
    prepareCube(renderer, light) {
      if (isGlContextLost(renderer)) return;
      const gen = trackRendererContext(contexts, pool, releaseCube, renderer);
      const cfg = resolveCubeConfig(renderer, light);
      const existing = pool.get(light);
      if (isCubeReusable(existing, renderer, gen, cfg)) {
        // Reuse pooled targets across reassignments; clear stale composite faces only.
        withRenderPassState(renderer, () => clearCompositeFaces(renderer, existing.composite));
        light.shadow.map = existing.composite;
        return;
      }
      if (existing) releaseCube(light);
      withRenderPassState(renderer, () =>
        pool.set(light, allocatePointCubes(renderer, gen, light, cfg)),
      );
    },
    releaseCube,
    compileCasters(renderer, light, casters, view) {
      const cube = pool.get(light)?.composite;
      if (!cube) return;
      let materials: Set<THREE.Material> | undefined;
      casterPass.run(renderer, light, 0, casters, view, (scene, camera) => {
        renderer.setRenderTarget(cube, 0);
        materials = renderer.compile(scene, camera);
      });
      return materials;
    },
    renderStaticFace(renderer, light, face, casters, view) {
      const entry = pool.get(light);
      if (!entry) throw new Error('Expected static point shadow cube');
      renderIntoCube(renderer, light, entry.staticCube, face, casters, view, true);
    },
    copyStaticFace(renderer, light, face) {
      const entry = pool.get(light);
      const map = light.shadow.map;
      if (!entry || !(map instanceof THREE.WebGLCubeRenderTarget)) return false;
      const staticCube = entry.staticCube;
      const gl = activeBlitGl(renderer);
      const props = (renderer as THREE.WebGLRenderer & { readonly properties?: CubeFboProps })
        .properties;
      if (!gl || !props?.get) return false;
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
      return withDepthBlitState(renderer, gl, srcFbo, dstFbo, () => {
        gl.blitFramebuffer(0, 0, size, size, 0, 0, size, size, gl.DEPTH_BUFFER_BIT, gl.NEAREST);
        return true;
      });
    },
    renderDynamicFace(renderer, light, face, casters, view, clearFirst = false) {
      const map = light.shadow.map;
      if (!(map instanceof THREE.WebGLCubeRenderTarget))
        throw new Error('Expected point shadow cube');
      renderIntoCube(renderer, light, map, face, casters, view, clearFirst);
    },
    dispose() {
      detachAllRendererSlots(contexts);
      for (const entry of pool.values()) {
        entry.staticCube.dispose();
        entry.composite.dispose();
      }
      pool.clear();
      casterPass.dispose();
    },
  };
}
