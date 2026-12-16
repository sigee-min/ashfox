import * as THREE from 'three';
import { computeAssetBounds } from '../../../packages/render-core/src/viewer/assetViewer.ts';
import { disposeGlbTree as disposeObjectResources } from '../../../packages/render-core/src/glbLoad.ts';
import {
  createStudioEnvironment,
  fitDirectionalShadowBounds,
  createGroundContactShadow,
  groundContactY,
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

export const createStudioStage = (scene, renderer, host) => {
  let studio = null;
  let activeWorld = null;
  let groundShadow = null;
  let groundStage = false;
  let gridHelper = null;
  let activeBounds = null;
  let activeDomain = 'model';
  let activeBackdrop = 'obsidian';
  let gridVisible = false;
  let wireframeEnabled = false;
  let activeModelRoot = null;
  const originalWireframes = new WeakMap();

  const applyWorldBackdrop = (mode, color) => {
    const sky = scene.getObjectByName('ashfoxWorldSky');
    if (sky) sky.visible = mode === 'sky';
    scene.background = mode === 'sky' ? null : (color ?? null);
    if (mode !== 'sky') renderer.setClearColor(0, 0);
  };

  const disposeGround = () => {
    if (!groundShadow) return;
    scene.remove(groundShadow.object);
    groundShadow.dispose();
    groundShadow = null;
  };

  const syncGround = () => {
    if (
      !activeBounds ||
      activeBounds.isEmpty() ||
      activeDomain === 'vfx' ||
      activeDomain === 'world'
    ) {
      disposeGround();
      return;
    }
    const studioStage = BACKDROP_CONFIG[activeBackdrop].background === null;
    if (!groundShadow || groundStage !== studioStage) {
      disposeGround();
      groundShadow = createGroundContactShadow(activeBounds, { studioStage });
      groundStage = studioStage;
      scene.add(groundShadow.object);
    } else {
      groundShadow.update(activeBounds);
    }
  };

  const applyBackdrop = (preset) => {
    const next = BACKDROP_CONFIG[preset] ? preset : 'obsidian';
    activeBackdrop = next;
    const cfg = BACKDROP_CONFIG[next];
    host.dataset.viewerBackdrop = next;

    const mode = cfg.background === null ? 'sky' : 'neutral';
    const color = cfg.background ? new THREE.Color(cfg.background) : undefined;
    if (studio) studio.setBackdrop(mode, color);
    else if (activeWorld) applyWorldBackdrop(mode, color);
    syncGround();
    rebuildGrid();
    return activeBackdrop;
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
    grid.position.set(center.x, groundContactY(activeBounds) + 0.001, center.z);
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

  const attachModel = (
    modelRoot,
    domain = 'model',
    camera = undefined,
    precomputedBounds,
    look,
    world = null,
  ) => {
    activeModelRoot = modelRoot;
    activeDomain = domain || 'model';
    const isWorld = activeDomain === 'world';

    modelRoot.updateMatrixWorld(true);
    activeBounds = precomputedBounds ?? computeAssetBounds(modelRoot, activeDomain);

    if (isWorld && world) {
      activeWorld = world;
      world.attachAtmosphere(renderer, camera);
    } else {
      studio = createStudioEnvironment(renderer, scene, camera, {
        look,
        quality: 'balanced',
        backdrop: 'sky',
      });
      studio.prepare(modelRoot);
      fitDirectionalShadowBounds(scene, activeBounds);
    }
    applyBackdrop(activeBackdrop);
    applyWireframe(wireframeEnabled);
    return activeBounds;
  };

  const setGrid = (visible) => {
    gridVisible = Boolean(visible);
    if (gridHelper) gridHelper.visible = gridVisible;
    return gridVisible;
  };

  const disposeModel = (root, isWorld = Boolean(activeWorld && root === activeModelRoot)) => {
    if (root === activeModelRoot) {
      activeModelRoot = null;
      activeWorld = null;
      activeBounds = null;
      if (groundShadow) groundShadow.object.visible = false;
      studio?.dispose();
      studio = null;
    }
    if (!isWorld) disposeObjectResources(root);
  };

  applyBackdrop('obsidian');

  return {
    attachModel,
    disposeModel,
    setBackdrop: applyBackdrop,
    setGrid,
    setWireframe: applyWireframe,
    update: (camera, delta) => activeWorld?.update(delta, camera),
    rebakeAtmosphere: () => (studio ? studio.rebake() : activeWorld?.atmosphere?.rebake()),
    /** Draw studio assets and outdoor worlds through the SDK post chain. */
    render: (camera) => {
      if (studio) {
        studio.render(camera);
        return true;
      }
      if (!activeWorld) return false;
      activeWorld.post?.setEnabled(
        Boolean(activeWorld.atmosphere?.isActive()) && !wireframeEnabled,
      );
      return activeWorld.render(camera);
    },
    resize: (w, h) => activeWorld?.post?.setSize(w, h),
    getState: () => ({
      backdrop: activeBackdrop,
      grid: gridVisible,
      wireframe: wireframeEnabled,
    }),
    dispose: () => {
      disposeGround();
      if (gridHelper) {
        scene.remove(gridHelper);
        disposeObjectResources(gridHelper);
        gridHelper = null;
      }
      studio?.dispose();
      studio = null;
      activeWorld = null;
      activeModelRoot = null;
      activeBounds = null;
    },
  };
};
