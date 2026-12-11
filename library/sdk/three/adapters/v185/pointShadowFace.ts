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

function allocatePointCube(
  renderer: THREE.WebGLRenderer,
  light: THREE.PointLight,
): THREE.WebGLCubeRenderTarget {
  if (renderer.shadowMap.type === THREE.VSMShadowMap)
    throw new Error('Ashfox point shadows require PCF or Basic shadow maps');
  const size = light.shadow.mapSize.x;
  const cube = new THREE.WebGLCubeRenderTarget(size);
  const depth = new THREE.CubeDepthTexture(size, THREE.UnsignedIntType);
  depth.name = light.name + '.shadowMap';
  depth.format = THREE.DepthFormat;
  const compare =
    renderer.shadowMap.type === THREE.PCFShadowMap ||
    renderer.shadowMap.type === THREE.PCFSoftShadowMap;
  depth.compareFunction = compare
    ? renderer.state.buffers.depth.getReversed()
      ? THREE.GreaterEqualCompare
      : THREE.LessEqualCompare
    : null;
  depth.minFilter = depth.magFilter = compare ? THREE.LinearFilter : THREE.NearestFilter;
  // r185 supports CubeDepthTexture here; the declaration still narrows to a 2D depth image.
  Object.assign(cube, { depthTexture: depth });
  // All untouched faces start at far depth, never sampling a previous light's cube.
  try {
    for (let face = 0; face < POINT_SHADOW_FACE_COUNT; face++) {
      renderer.setRenderTarget(cube, face);
      renderer.state.buffers.depth.setMask(true);
      renderer.clear(false, true, false);
    }
  } catch (err) {
    cube.dispose();
    throw err;
  }
  light.shadow.map = cube;
  return cube;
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

  return {
    prepareCube(renderer, light) {
      const target = renderer.getRenderTarget();
      const face = renderer.getActiveCubeFace();
      const mip = renderer.getActiveMipmapLevel();
      try {
        allocatePointCube(renderer, light);
      } finally {
        renderer.setRenderTarget(target, face, mip);
      }
    },
    renderFace(renderer, light, face, casters, view) {
      const target = renderer.getRenderTarget();
      const previousFace = renderer.getActiveCubeFace();
      const mip = renderer.getActiveMipmapLevel();
      const auto = renderer.autoClear;
      const shadowAuto = renderer.shadowMap.autoUpdate;
      const shadowDirty = renderer.shadowMap.needsUpdate;
      const restore: (() => void)[] = [];
      try {
        const map = light.shadow.map;
        if (!(map instanceof THREE.WebGLCubeRenderTarget))
          throw new Error('Expected point shadow cube');
        const camera = configurePointFaceCamera(renderer, light, face, view);
        for (const mesh of casters) restore.push(bindCaster(mesh, renderer, light, view));
        pass.children = [...casters];
        renderer.autoClear = false;
        renderer.setRenderTarget(map, face);
        renderer.state.buffers.depth.setMask(true);
        renderer.clear(false, true, false);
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
    },
    dispose() {
      for (const entry of variants.values()) entry.dispose();
      depth.dispose();
      hidden.dispose();
    },
  };
}
