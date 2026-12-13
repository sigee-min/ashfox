import * as THREE from 'three';
import { computeRenderedSceneBounds } from '../../../packages/library/sdk/three/adapters/v185/index.ts';
import { computePlayableWorldBounds } from '../../../packages/library/sdk/three/adapters/v185/index.ts';
import { createAshfoxWorldPost } from '../../../packages/library/sdk/three/adapters/v185/index.ts';
import { disposeGlbTree as disposeObjectResources } from '../../../packages/render-core/src/glbLoad.ts';
import {
  createStudioEnvironment,
  createViewportAtmosphere,
  fitDirectionalShadowBounds,
} from '../../../packages/render-core/src/viewportEnvironment.ts';

export { disposeObjectResources };

const BACKDROP_CONFIG = Object.freeze({
  obsidian: {
    background: null,
    gridMain: 0x3b4352,
    gridSub: 0x252b36,
  },
  slate: {
    background: '#1e2531',
    gridMain: 0x4c586b,
    gridSub: 0x2f3847,
  },
  light: {
    background: '#e3e8f0',
    gridMain: 0x8e99aa,
    gridSub: 0xc2cbd8,
  },
});

const createRadialContactTexture = () => {
  const canvas = document.createElement('canvas');
  canvas.width = 128;
  canvas.height = 128;
  const ctx = canvas.getContext('2d');
  if (!ctx) return null;
  const grad = ctx.createRadialGradient(64, 64, 0, 64, 64, 64);
  grad.addColorStop(0, 'rgba(6, 9, 14, 0.28)');
  grad.addColorStop(0.55, 'rgba(6, 9, 14, 0.11)');
  grad.addColorStop(1, 'rgba(6, 9, 14, 0)');
  ctx.fillStyle = grad;
  ctx.fillRect(0, 0, 128, 128);
  const tex = new THREE.CanvasTexture(canvas);
  tex.colorSpace = THREE.SRGBColorSpace;
  tex.generateMipmaps = false;
  tex.minFilter = THREE.LinearFilter;
  tex.magFilter = THREE.LinearFilter;
  return tex;
};

export const createStudioStage = (scene, renderer, host) => {
  let studio = null;
  let atmosphere = null;
  let worldBackdrop = null;
  let post = null;
  let groundGroup = null;
  let gridHelper = null;
  let activeBounds = null;
  let activeDomain = 'model';
  let activeBackdrop = 'obsidian';
  let gridVisible = false;
  let wireframeEnabled = false;
  let activeModelRoot = null;
  const originalWireframes = new WeakMap();

  const applyBackdrop = (preset) => {
    const next = BACKDROP_CONFIG[preset] ? preset : 'obsidian';
    activeBackdrop = next;
    const cfg = BACKDROP_CONFIG[next];
    host.dataset.viewerBackdrop = next;

    const setBackdrop = studio?.setBackdrop ?? worldBackdrop;
    setBackdrop?.(
      cfg.background === null ? 'sky' : 'neutral',
      cfg.background ? new THREE.Color(cfg.background) : undefined,
    );
    rebuildGrid();
    return activeBackdrop;
  };

  const resolveGroundY = (bounds) =>
    bounds.min.y >= -0.08 && bounds.min.y <= 0.08 ? -0.002 : bounds.min.y - 0.002;

  const rebuildGround = (bounds) => {
    if (groundGroup) {
      scene.remove(groundGroup);
      disposeObjectResources(groundGroup);
      groundGroup = null;
    }
    if (!bounds || bounds.isEmpty()) return;

    const center = bounds.getCenter(new THREE.Vector3());
    const size = bounds.getSize(new THREE.Vector3());
    const footprint = Math.max(size.x, size.z, 1.4);
    const y = resolveGroundY(bounds);

    const group = new THREE.Group();
    group.name = 'ashfoxStudioGround';
    group.visible = activeDomain !== 'vfx' && activeDomain !== 'world';

    const contactTex = createRadialContactTexture();
    if (contactTex) {
      const discGeo = new THREE.CircleGeometry(footprint * 0.75, 48);
      const discMat = new THREE.MeshBasicMaterial({
        map: contactTex,
        transparent: true,
        depthWrite: false,
        toneMapped: false,
      });
      const disc = new THREE.Mesh(discGeo, discMat);
      disc.rotation.x = -Math.PI / 2;
      disc.position.set(center.x, y - 0.001, center.z);
      group.add(disc);
    }

    const catcherGeo = new THREE.PlaneGeometry(footprint * 3.4, footprint * 3.4);
    const catcherMat = new THREE.ShadowMaterial({
      color: 0x05080d,
      opacity: 0.32,
      depthWrite: false,
    });
    const catcher = new THREE.Mesh(catcherGeo, catcherMat);
    catcher.rotation.x = -Math.PI / 2;
    catcher.position.set(center.x, y, center.z);
    catcher.receiveShadow = true;
    group.add(catcher);

    groundGroup = group;
    scene.add(groundGroup);
  };

  const rebuildGrid = () => {
    if (gridHelper) {
      scene.remove(gridHelper);
      disposeObjectResources(gridHelper);
      gridHelper = null;
    }
    if (!activeBounds || activeBounds.isEmpty()) return;

    const center = activeBounds.getCenter(new THREE.Vector3());
    const size = activeBounds.getSize(new THREE.Vector3());
    const footprint = Math.max(size.x, size.z, 1);
    const gridSize = Math.max(2, Math.ceil(footprint * 2.4));
    const divisions = Math.min(24, Math.max(8, Math.round(gridSize * 2)));
    const cfg = BACKDROP_CONFIG[activeBackdrop];
    const grid = new THREE.GridHelper(gridSize, divisions, cfg.gridMain, cfg.gridSub);
    grid.position.set(center.x, resolveGroundY(activeBounds) + 0.001, center.z);
    grid.visible = gridVisible;
    const mats = Array.isArray(grid.material) ? grid.material : [grid.material];
    for (const mat of mats) {
      mat.transparent = true;
      mat.opacity = activeBackdrop === 'light' ? 0.5 : 0.65;
    }
    gridHelper = grid;
    scene.add(gridHelper);
  };

  const applyWireframe = (enabled) => {
    wireframeEnabled = Boolean(enabled);
    if (!activeModelRoot) return wireframeEnabled;
    activeModelRoot.traverse((obj) => {
      if (!obj.isMesh || !obj.material) return;
      const mats = Array.isArray(obj.material) ? obj.material : [obj.material];
      for (const mat of mats) {
        if (!originalWireframes.has(mat)) {
          originalWireframes.set(mat, Boolean(mat.wireframe));
        }
        mat.wireframe = wireframeEnabled ? true : originalWireframes.get(mat);
      }
    });
    return wireframeEnabled;
  };

  const computeBounds = (modelRoot, domain = 'model') => {
    modelRoot.updateMatrixWorld(true);
    const bounds =
      domain === 'world'
        ? computePlayableWorldBounds(modelRoot)
        : computeRenderedSceneBounds(modelRoot);
    return bounds.isEmpty()
      ? new THREE.Box3(new THREE.Vector3(-0.5, 0, -0.5), new THREE.Vector3(0.5, 1, 0.5))
      : bounds;
  };

  const attachModel = (
    modelRoot,
    domain = 'model',
    camera = undefined,
    precomputedBounds,
    look,
  ) => {
    activeModelRoot = modelRoot;
    activeDomain = domain || 'model';
    const isWorld = activeDomain === 'world';

    modelRoot.updateMatrixWorld(true);
    activeBounds = precomputedBounds ?? computeBounds(modelRoot, activeDomain);

    if (isWorld) {
      const sky = createViewportAtmosphere(scene, renderer, 'balanced');
      atmosphere = sky.atmosphere;
      worldBackdrop = sky.setBackdrop;
      post = createAshfoxWorldPost(renderer, scene);
      atmosphere.attach(modelRoot, camera);
      atmosphere.setEnabled(true);
    } else {
      studio = createStudioEnvironment(renderer, scene, camera, {
        look,
        quality: 'balanced',
        backdrop: 'sky',
      });
      studio.prepare(modelRoot);
      fitDirectionalShadowBounds(scene, activeBounds);
    }
    rebuildGround(activeBounds);
    applyBackdrop(activeBackdrop);
    applyWireframe(wireframeEnabled);
    return activeBounds;
  };

  const setGrid = (visible) => {
    gridVisible = Boolean(visible);
    if (gridHelper) gridHelper.visible = gridVisible;
    return gridVisible;
  };

  const disposeModel = (root) => {
    if (root === activeModelRoot) {
      activeModelRoot = null;
      atmosphere?.dispose();
      atmosphere = null;
      worldBackdrop = null;
      post?.dispose();
      post = null;
      studio?.dispose();
      studio = null;
    }
    disposeObjectResources(root);
  };

  applyBackdrop('obsidian');

  return {
    computeBounds,
    attachModel,
    disposeModel,
    setBackdrop: applyBackdrop,
    setGrid,
    setWireframe: applyWireframe,
    update: (camera, delta) => atmosphere?.update(camera, delta),
    rebakeAtmosphere: () => (studio ? studio.rebake() : atmosphere?.rebake()),
    /** Draw studio assets and outdoor worlds through the SDK post chain. */
    render: (camera) => {
      if (studio) {
        studio.render(camera);
        return true;
      }
      if (!post) return false;
      post.setEnabled(atmosphere.isActive() && !wireframeEnabled);
      return post.render(camera);
    },
    getWaterEnv: () => atmosphere?.getWaterEnv(),
    resize: (w, h) => post?.setSize(w, h),
    getState: () => ({
      backdrop: activeBackdrop,
      grid: gridVisible,
      wireframe: wireframeEnabled,
    }),
    dispose: () => {
      if (groundGroup) {
        scene.remove(groundGroup);
        disposeObjectResources(groundGroup);
        groundGroup = null;
      }
      if (gridHelper) {
        scene.remove(gridHelper);
        disposeObjectResources(gridHelper);
        gridHelper = null;
      }
      studio?.dispose();
      studio = null;
      atmosphere?.dispose();
      post?.dispose();
      activeModelRoot = null;
      activeBounds = null;
    },
  };
};
