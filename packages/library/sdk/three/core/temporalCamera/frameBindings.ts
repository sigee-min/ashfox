/**
 * Shared Phase 2 producer lifecycle, indirect/direct/refraction binding,
 * invalidation, and disposal coordinator owned by Track D (#3066).
 */
import * as THREE from 'three';
import type { LookQualityTier } from '../../../spec/look';
import { threeAdapter, type ThreeCsm, type ThreeProgramHook } from '../adapter';
import {
  GI_DIRTY_BRICKS_PER_FRAME,
  GI_MAX_BRICKS,
  VOXEL_GI_DEFAULT_ATLAS_LAYOUT,
  resolveVoxelGiAtlasTexel,
  type Phase2GiUniforms,
  type Phase2ProducerBundle,
  type Phase2ProducerFactoryContext,
  type Phase2SunUniforms,
  type Phase2VoxelGiChunkInput,
  type Phase2VoxelGiProducer,
} from './frame/contracts';
import {
  GiAtlasPacker,
  bindGiSceneMaterials,
  syncUniformMap,
  type GiHookState,
} from './frame/giAtlasPack';
import { GiResidencyStore } from './frame/giResidency';
import { createPhase2Producers } from './producers';

export type {
  Phase2DepthSurfaceProducer,
  Phase2ProducerBundle,
  Phase2ProducerFactoryContext,
  Phase2ProducerRuntime,
  Phase2SunCloudInput,
  Phase2SunUniforms,
  Phase2SunVisibilityProducer,
  Phase2VoxelGiAtlasLayout,
  Phase2VoxelGiBrick,
  Phase2VoxelGiChunkBricks,
  Phase2VoxelGiChunkDecoder,
  Phase2VoxelGiChunkInput,
  Phase2VoxelGiChunkMetaView,
  Phase2VoxelGiProducer,
  Phase2WaterSsrHandoff,
} from './frame/contracts';

const WORLD_VOXEL_GI_PASSES = new WeakMap<THREE.Object3D, Phase2VoxelGiProducer>();

const registerWorldVoxelGiPass = (root: THREE.Object3D, pass: Phase2VoxelGiProducer): void => {
  WORLD_VOXEL_GI_PASSES.set(root, pass);
};

const clearWorldVoxelGiPass = (root: THREE.Object3D, pass?: Phase2VoxelGiProducer): void => {
  if (!pass || WORLD_VOXEL_GI_PASSES.get(root) === pass) {
    WORLD_VOXEL_GI_PASSES.delete(root);
  }
};

const sameMatrix4 = (a: THREE.Matrix4, b: THREE.Matrix4): boolean => {
  const ae = a.elements;
  const be = b.elements;
  for (let i = 0; i < 16; i += 1) {
    if (ae[i] !== be[i]) return false;
  }
  return true;
};

const createGiUniforms = (voxelGi?: Phase2VoxelGiProducer): Phase2GiUniforms => ({
  uAshfoxGiPacked: { value: null },
  uAshfoxGiAtlasSize: {
    value: new THREE.Vector2(voxelGi?.atlasWidth ?? 1, voxelGi?.atlasHeight ?? 1),
  },
  uAshfoxGiReady: { value: 0 },
  uAshfoxGiRadianceDecode: { value: 1 },
  uAshfoxGiGrid: {
    value: new THREE.Vector4(
      VOXEL_GI_DEFAULT_ATLAS_LAYOUT.brickCore,
      VOXEL_GI_DEFAULT_ATLAS_LAYOUT.brickHalo,
      VOXEL_GI_DEFAULT_ATLAS_LAYOUT.cellScaleM,
      VOXEL_GI_DEFAULT_ATLAS_LAYOUT.atlasCols,
    ),
  },
  uAshfoxGiOrigin: { value: new THREE.Vector4(0, 0, 0, 0) },
  uAshfoxGiInvWorld: { value: new THREE.Matrix4() },
  uAshfoxGiBrickKeys: {
    value: Array.from({ length: GI_MAX_BRICKS }, () => new THREE.Vector4(0, 0, 0, -1)),
  },
});

const packGiOutput = (
  gi: Phase2VoxelGiProducer,
  packer: GiAtlasPacker,
  renderer: THREE.WebGLRenderer,
  giUniforms: Phase2GiUniforms,
): void => {
  const directPacked = gi.getPackedTexture?.();
  if (directPacked) {
    giUniforms.uAshfoxGiPacked.value = directPacked;
    giUniforms.uAshfoxGiAtlasSize.value.set(gi.atlasWidth, gi.atlasHeight);
    const decode = gi.getPackedRadianceDecode?.() ?? 1;
    giUniforms.uAshfoxGiRadianceDecode.value = Number.isFinite(decode) && decode > 0 ? decode : 1;
  } else {
    const packed = packer.pack(gi, renderer);
    giUniforms.uAshfoxGiPacked.value = packed.texture;
    giUniforms.uAshfoxGiAtlasSize.value.set(packed.width, packed.height);
    giUniforms.uAshfoxGiRadianceDecode.value = 1;
  }
  giUniforms.uAshfoxGiReady.value = 1;
};

const restoreHookedGiMaterials = (
  hooked: Map<THREE.MeshStandardMaterial, ThreeProgramHook>,
): void => {
  if (hooked.size === 0) return;
  const hooks = threeAdapter().materialHooks;
  for (const [mat, prior] of hooked) {
    hooks.install(mat, prior);
    delete (mat.userData as GiHookState).__ashfoxGiBound;
    mat.needsUpdate = true;
  }
  hooked.clear();
};

const isGlLost = (renderer?: THREE.WebGLRenderer): boolean => {
  const gl = renderer && typeof renderer.getContext === 'function' ? renderer.getContext() : null;
  return Boolean(gl && typeof gl.isContextLost === 'function' && gl.isContextLost());
};

const createGlContextGate = (renderer: THREE.WebGLRenderer | undefined, onReset: () => void) => {
  let lost = false;
  const dom = (renderer as { domElement?: unknown } | undefined)?.domElement;
  const target =
    dom && typeof (dom as EventTarget).addEventListener === 'function'
      ? (dom as EventTarget)
      : null;
  const onLost = (): void => {
    lost = true;
    onReset();
  };
  const onRestored = (): void => {
    lost = false;
    onReset();
  };
  target?.addEventListener('webglcontextlost', onLost);
  target?.addEventListener('webglcontextrestored', onRestored);
  return {
    readyRenderer: (): THREE.WebGLRenderer | null =>
      lost || !renderer || isGlLost(renderer) ? null : renderer,
    dispose: (): void => {
      target?.removeEventListener('webglcontextlost', onLost);
      target?.removeEventListener('webglcontextrestored', onRestored);
    },
  };
};

const syncGiInvWorld = (
  hasMatrix: boolean,
  last: THREE.Matrix4,
  world: THREE.Matrix4,
  invUniform: THREE.IUniform<THREE.Matrix4>,
): boolean => {
  if (hasMatrix && sameMatrix4(last, world)) return true;
  last.copy(world);
  invUniform.value.copy(last).invert();
  return true;
};

const propagateGiFrame = (
  gi: Phase2VoxelGiProducer,
  residency: GiResidencyStore,
  packer: GiAtlasPacker,
  renderer: THREE.WebGLRenderer,
  uniforms: Phase2GiUniforms,
): boolean => {
  residency.writeLayout(gi, uniforms);
  gi.propagate();
  packGiOutput(gi, packer, renderer, uniforms);
  return residency.hasPending();
};

const bindSunSceneMaterials = (
  scene: THREE.Scene,
  hookObject: THREE.Object3D,
  uniforms: Phase2SunUniforms,
  bound: Set<THREE.ShaderMaterial>,
): void => {
  scene.traverse((obj) => {
    if (!(obj instanceof THREE.Mesh) || obj === hookObject) return;
    for (const mat of Array.isArray(obj.material) ? obj.material : [obj.material]) {
      if (mat instanceof THREE.ShaderMaterial) {
        bound.add(mat);
        syncUniformMap(mat.uniforms, uniforms);
      }
    }
  });
};

/** Creates the single world-owned Phase 2 producer lifecycle controller. */
export function createPhase2FrameController(
  ctx: Phase2ProducerFactoryContext,
): Phase2ProducerBundle {
  const runtime = createPhase2Producers({
    ...ctx,
    registerVoxelGi: (pass) => {
      ctx.registerVoxelGi?.(pass);
      registerWorldVoxelGiPass(ctx.root, pass);
    },
    clearVoxelGi: (pass) => {
      ctx.clearVoxelGi?.(pass);
      clearWorldVoxelGiPass(ctx.root, pass);
    },
  });
  const residency = new GiResidencyStore();
  const packer = new GiAtlasPacker();
  const boundWaterMats = new Set<THREE.ShaderMaterial>();
  const hookedGiMats = new Map<THREE.MeshStandardMaterial, ThreeProgramHook>();
  const boundGiShaderMats = new Set<THREE.ShaderMaterial>();
  const boundSunShaderMats = new Set<THREE.ShaderMaterial>();
  const lastRootMatrix = new THREE.Matrix4();
  const giUniforms = createGiUniforms(runtime.voxelGi);
  let [hasRootMatrix, giDirty, giNeedsBind, giWasActive, disposed] = [
    false,
    false,
    false,
    false,
    false,
  ];
  let [lastBrickCount, lastSsrWeight] = [0, 0];
  let currentTier: LookQualityTier = ctx.tier;
  let lastSsrTex: THREE.Texture | null = null;
  const glGate = createGlContextGate(ctx.renderer, () => {
    giDirty = true;
    onInvalidate();
  });

  const resolveActiveGi = (): Phase2VoxelGiProducer | undefined =>
    disposed || currentTier === 'mobile'
      ? undefined
      : (WORLD_VOXEL_GI_PASSES.get(ctx.root) ?? runtime.voxelGi);
  const markGiDirty = (): void => {
    giDirty = true;
  };
  const deactivateGi = (disposePacker: boolean): void => {
    [giUniforms.uAshfoxGiReady.value, giUniforms.uAshfoxGiRadianceDecode.value] = [0, 1];
    giUniforms.uAshfoxGiPacked.value = null;
    giUniforms.uAshfoxGiOrigin.value.w = 0;
    for (const mat of boundGiShaderMats) syncUniformMap(mat.uniforms, giUniforms);
    if (disposePacker) packer.dispose();
    giWasActive = giDirty = giNeedsBind = false;
    lastBrickCount = 0;
  };
  const resetGiTracking = (nextReplayed?: Phase2VoxelGiProducer): void => {
    [hasRootMatrix, lastBrickCount] = [false, 0];
    giUniforms.uAshfoxGiOrigin.value.w = 0;
    residency.reset(nextReplayed);
  };
  const onChunkUnload = (key: string): void => {
    const gi = resolveActiveGi();
    if (!residency.unload(key, gi, resolveActiveGi, markGiDirty)) return;
    giDirty = true;
    if ((!gi || gi.activeBrickCount() === 0) && giWasActive) deactivateGi(false);
  };
  const onChunkCommit = (chunk: Phase2VoxelGiChunkInput): void => {
    const gi = resolveActiveGi();
    if (residency.commit(chunk, gi, resolveActiveGi, markGiDirty)) giDirty = true;
    if (gi && giWasActive) giNeedsBind = true;
  };
  const replayGi = (gi: Phase2VoxelGiProducer): void => {
    residency.replayedGi = gi;
    giDirty = giNeedsBind = true;
    residency.replay(ctx.getResidentChunks?.(), onChunkCommit);
  };
  const syncActiveGiChange = (gi: Phase2VoxelGiProducer): void => {
    if (residency.replayedGi === gi) return;
    resetGiTracking(gi);
    replayGi(gi);
  };
  if (runtime.voxelGi && currentTier !== 'mobile') replayGi(runtime.voxelGi);

  const syncGi = (scene: THREE.Scene): void => {
    const gi = resolveActiveGi();
    if (!gi) {
      if (giWasActive || residency.replayedGi) {
        resetGiTracking();
        deactivateGi(true);
      }
      return;
    }
    syncActiveGiChange(gi);
    if (currentTier !== 'mobile' && residency.flush(gi, GI_DIRTY_BRICKS_PER_FRAME[currentTier])) {
      giDirty = true;
    }
    const count = gi.activeBrickCount();
    if (count !== lastBrickCount) {
      lastBrickCount = count;
      giDirty = true;
    }
    const renderer = count === 0 ? null : glGate.readyRenderer();
    if (!renderer) {
      if (count === 0 && giWasActive) deactivateGi(false);
      return;
    }
    hasRootMatrix = syncGiInvWorld(
      hasRootMatrix,
      lastRootMatrix,
      ctx.root.matrixWorld,
      giUniforms.uAshfoxGiInvWorld,
    );
    if (!giDirty && !giNeedsBind && giWasActive) return;
    if (giDirty) {
      giDirty = propagateGiFrame(gi, residency, packer, renderer, giUniforms);
      giWasActive = true;
    }
    giNeedsBind = false;
    bindGiSceneMaterials(scene, giUniforms, boundGiShaderMats, hookedGiMats);
  };
  const whenGiSettled = async (scene: THREE.Scene): Promise<void> => {
    while (true) {
      const gi = resolveActiveGi();
      if (!gi) return syncGi(scene);
      syncActiveGiChange(gi);
      if (residency.hasInFlight(gi)) {
        await residency.wait();
        continue;
      }
      residency.throwIfFailed(gi);
      if (ctx.renderer && residency.drainAll(gi)) giDirty = true;
      return syncGi(scene);
    }
  };
  const syncSun = (renderer: THREE.WebGLRenderer, scene: THREE.Scene, csm: ThreeCsm | null) => {
    const sun = runtime.sunVisibility;
    if (!sun || disposed) return;
    if (csm && sun.active) sun.syncCascadeDepth(renderer, csm);
    bindSunSceneMaterials(scene, sun.hookObject, sun.uniforms, boundSunShaderMats);
  };
  const onInvalidate = (): void => {
    lastSsrTex = null;
    lastSsrWeight = 0;
  };
  const setTier = (tier: LookQualityTier): void => {
    if (disposed) return;
    const prevTier = currentTier;
    currentTier = tier;
    onInvalidate();
    if (tier === 'mobile') {
      resetGiTracking();
      runtime.replaceVoxelGi?.('mobile');
      deactivateGi(true);
    } else if (!runtime.voxelGi && runtime.replaceVoxelGi) {
      resetGiTracking();
      const created = runtime.replaceVoxelGi(tier);
      if (created) replayGi(created);
      else giDirty = giNeedsBind = true;
    } else {
      const gi = resolveActiveGi();
      if (gi && prevTier !== tier) {
        gi.setTier(tier);
        if (prevTier === 'mobile') replayGi(gi);
        else giDirty = giNeedsBind = true;
      }
    }
    runtime.replaceSunVisibility?.(tier);
    residency.wake();
  };
  const dispose = (): void => {
    if (disposed) return;
    disposed = true;
    glGate.dispose();
    resetGiTracking();
    onInvalidate();
    deactivateGi(true);
    boundGiShaderMats.clear();
    restoreHookedGiMaterials(hookedGiMats);
    for (const mat of boundSunShaderMats) {
      if (mat.uniforms.uAshfoxSunDepthAtlas) mat.uniforms.uAshfoxSunDepthAtlas.value = null;
      if (mat.uniforms.uAshfoxSunVisReady) mat.uniforms.uAshfoxSunVisReady.value = 0;
    }
    boundSunShaderMats.clear();
    if (runtime.depthSurface && boundWaterMats.size > 0) {
      runtime.depthSurface.unbindMaterials([...boundWaterMats]);
    }
    boundWaterMats.clear();
    runtime.dispose();
  };

  return {
    ids: runtime.ids,
    get voxelGi() {
      return resolveActiveGi();
    },
    get sunVisibility() {
      return runtime.sunVisibility;
    },
    get depthSurface() {
      return runtime.depthSurface;
    },
    giUniforms,
    isDisposed: () => disposed,
    setTier,
    onInvalidate,
    onChunkCommit,
    onChunkUnload,
    registerVoxelGi(pass) {
      if (pass) registerWorldVoxelGiPass(ctx.root, pass);
      else clearWorldVoxelGiPass(ctx.root);
      const gi = resolveActiveGi();
      if (gi) syncActiveGiChange(gi);
      else if (residency.replayedGi) {
        resetGiTracking();
        if (giWasActive) deactivateGi(true);
      }
      residency.wake();
    },
    resolveGiAtlasTexel(slot, px, py, pz) {
      const g = giUniforms.uAshfoxGiGrid.value;
      return resolveVoxelGiAtlasTexel(slot, px, py, pz, {
        brickStride: g.x + g.y * 2,
        atlasCols: g.w,
      });
    },
    updateAtmosphere(csm, sunDir, sunColor, sunIntensity, clouds, renderer) {
      if (!disposed && runtime.sunVisibility) {
        runtime.sunVisibility.updateFromAtmosphere(
          csm,
          0b1111,
          sunDir,
          sunColor,
          sunIntensity,
          clouds,
          renderer,
        );
      }
    },
    syncGi,
    whenGiSettled,
    syncSun,
    trackWaterMaterials(materials) {
      for (const mat of materials) boundWaterMats.add(mat);
    },
    consumeSsrHandoff: () => ({ texture: lastSsrTex, weight: lastSsrWeight }),
    setSsrHandoff(texture, weight = 1) {
      lastSsrTex = texture;
      lastSsrWeight = texture ? weight : 0;
    },
    dispose,
  };
}
