import * as THREE from 'three';
import { disposeGlbTree, groundContactY } from '@ashfox/render-core';

const BACKDROP_CONFIG = Object.freeze({
  obsidian: { background: null, gridMain: 0x3b4352, gridSub: 0x252b36 },
  slate: { background: '#1e2531', gridMain: 0x4c586b, gridSub: 0x2f3847 },
  light: { background: '#e3e8f0', gridMain: 0x8e99aa, gridSub: 0xc2cbd8 },
});

export const createStudioStage = (viewer, host) => {
  const scene = viewer.scene;
  let gridHelper = null;
  let activeBounds = null;
  let activeBackdrop = 'obsidian';
  let gridVisible = false;
  let wireframeEnabled = false;
  let activeModelRoot = null;
  const originalWireframes = new WeakMap();

  const disposeGrid = () => {
    if (!gridHelper) return;
    scene.remove(gridHelper);
    disposeGlbTree(gridHelper);
    gridHelper = null;
  };
  const applyBackdrop = (preset) => {
    activeBackdrop = BACKDROP_CONFIG[preset] ? preset : 'obsidian';
    const cfg = BACKDROP_CONFIG[activeBackdrop];
    host.dataset.viewerBackdrop = activeBackdrop;
    viewer.setBackdrop(cfg.background ? new THREE.Color(cfg.background) : undefined);
    disposeGrid();
    if (activeBounds && !activeBounds.isEmpty()) {
      const center = activeBounds.getCenter(new THREE.Vector3());
      const size = activeBounds.getSize(new THREE.Vector3());
      const gridSize = Math.max(2, Math.ceil(Math.max(size.x, size.z, 1) * 2.4));
      const grid = new THREE.GridHelper(
        gridSize,
        Math.min(24, Math.max(8, Math.round(gridSize * 2))),
        cfg.gridMain,
        cfg.gridSub,
      );
      grid.position.set(center.x, groundContactY(activeBounds) + 0.001, center.z);
      grid.visible = gridVisible;
      for (const mat of Array.isArray(grid.material) ? grid.material : [grid.material]) {
        mat.transparent = true;
        mat.opacity = activeBackdrop === 'light' ? 0.5 : 0.65;
      }
      gridHelper = grid;
      scene.add(grid);
    }
    return activeBackdrop;
  };
  const applyWireframe = (enabled) => {
    wireframeEnabled = Boolean(enabled);
    activeModelRoot?.traverse((obj) => {
      if (!obj.isMesh || !obj.material) return;
      for (const mat of Array.isArray(obj.material) ? obj.material : [obj.material]) {
        if (!originalWireframes.has(mat)) originalWireframes.set(mat, Boolean(mat.wireframe));
        mat.wireframe = wireframeEnabled ? true : originalWireframes.get(mat);
      }
    });
    return wireframeEnabled;
  };
  const clear = () => {
    activeBounds = activeModelRoot = null;
    disposeGrid();
  };
  applyBackdrop('obsidian');
  return {
    attachModel: (root, bounds) => {
      activeModelRoot = root;
      activeBounds = bounds;
      applyBackdrop(activeBackdrop);
      applyWireframe(wireframeEnabled);
    },
    clear,
    setBackdrop: applyBackdrop,
    setGrid: (visible) => {
      gridVisible = Boolean(visible);
      if (gridHelper) gridHelper.visible = gridVisible;
      return gridVisible;
    },
    setWireframe: applyWireframe,
    getState: () => ({ backdrop: activeBackdrop, grid: gridVisible, wireframe: wireframeEnabled }),
    dispose: clear,
  };
};
