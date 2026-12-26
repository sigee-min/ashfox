/**
 * Shared Phase 2 producer lifecycle, indirect/direct/refraction binding,
 * invalidation, and disposal coordinator owned by Track D (#3066).
 */
import * as THREE from 'three';
import type { LookQualityTier } from '../../../spec/look';
import type { VoxelRayChunkPayload } from '../../../spec/voxelGi';
import { threeAdapter, type ThreeCsm, type ThreeProgramHook } from '../adapter';
import {
  GI_DIRTY_BRICKS_PER_FRAME,
  GI_MAX_BRICKS,
  MAX_AREA_LIGHTS,
  VOXEL_GI_DEFAULT_ATLAS_LAYOUT,
  createEmptyRay3DTex,
  createVoxelRayUniforms,
  resolveVoxelGiAtlasTexel,
  type Phase2AreaLightInput,
  type PreparedBricks,
  type Phase2GiUniforms,
  type Phase2ProducerBundle,
  type Phase2ProducerFactoryContext,
  type Phase2RayUniforms,
  type Phase2SunUniforms,
  type Phase2VoxelGiChunkInput,
  type Phase2VoxelGiProducer,
  type VoxelRayEye,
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
  Phase2AreaLightInput,
  Phase2DepthSurfaceProducer,
  Phase2ProducerBundle,
  Phase2ProducerFactoryContext,
  Phase2ProducerRuntime,
  Phase2RayUniforms,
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

const clearRayUniforms = (u: Phase2RayUniforms, fb: THREE.Data3DTexture): void => {
  u.uAshfoxRayReady.value = 0;
  u.uAshfoxRayIndirection3D.value = fb;
  u.uAshfoxRayGeom3D.value = fb;
  u.uAshfoxRayEmissive3D.value = fb;
};

const applyAreaLights = (u: Phase2RayUniforms, lights: readonly Phase2AreaLightInput[]): void => {
  const n = Math.min(MAX_AREA_LIGHTS, lights.length);
  u.uAshfoxAreaLightCount.value = n;
  for (let i = 0; i < n; i += 1) {
    const l = lights[i]!;
    u.uAshfoxAreaLightPosRadius.value[i]!.set(l.x, l.y, l.z, l.radiusM);
    // Pack shadow enable bit into sign of extentM: positive = shadow casting, negative = unshadowed.
    const signedExt = l.shadow ? Math.max(0.05, l.extentM) : -Math.max(0.05, l.extentM);
    u.uAshfoxAreaLightColorExt.value[i]!.set(
      l.r * l.intensity,
      l.g * l.intensity,
      l.b * l.intensity,
      signedExt,
    );
  }
};

const setRayBounceUniforms = (
  u: Phase2RayUniforms,
  skyLinear: readonly [number, number, number],
  groundLinear: readonly [number, number, number],
): void => {
  u.uAshfoxRaySkyBounce.value.set(skyLinear[0], skyLinear[1], skyLinear[2]);
  u.uAshfoxRayGroundBounce.value.set(groundLinear[0], groundLinear[1], groundLinear[2]);
};

const deactivateGiUniforms = (
  u: Phase2GiUniforms,
  bound: Set<THREE.ShaderMaterial>,
  packer: GiAtlasPacker,
  disposePacker: boolean,
): void => {
  [u.uAshfoxGiReady.value, u.uAshfoxGiRadianceDecode.value] = [0, 1];
  u.uAshfoxGiPacked.value = null;
  u.uAshfoxGiOrigin.value.w = 0;
  for (const mat of bound) syncUniformMap(mat.uniforms, u);
  if (disposePacker) packer.dispose();
};

const applyControllerTier = (
  tier: LookQualityTier,
  prevTier: LookQualityTier,
  runtime: ReturnType<typeof createPhase2Producers>,
  rayTracker: ReturnType<typeof createRayTracker>,
  rayUniforms: Phase2RayUniforms,
  fallbackRay3D: THREE.Data3DTexture,
  hooks: {
    readonly resetGiTracking: () => void;
    readonly deactivateGi: (disposePacker: boolean) => void;
    readonly replayGi: (gi: Phase2VoxelGiProducer) => void;
    readonly resolveActiveGi: () => Phase2VoxelGiProducer | undefined;
    readonly markGiBoth: () => void;
  },
): void => {
  if (tier === 'mobile') {
    hooks.resetGiTracking();
    rayTracker.clearAll();
    clearRayUniforms(rayUniforms, fallbackRay3D);
    runtime.replaceVoxelGi?.('mobile');
    hooks.deactivateGi(true);
  } else {
    const gi = hooks.resolveActiveGi();
    if (!gi && runtime.replaceVoxelGi) {
      hooks.resetGiTracking();
      const created = runtime.replaceVoxelGi(tier);
      if (created) hooks.replayGi(created);
      else hooks.markGiBoth();
    } else if (gi && prevTier !== tier) {
      const prevIndir = rayUniforms.uAshfoxRayIndirection3D.value;
      gi.setTier(tier);
      gi.syncRayUniforms?.(rayUniforms);
      const rayRecreated = rayUniforms.uAshfoxRayIndirection3D.value !== prevIndir;
      if (rayUniforms.uAshfoxRayReady.value <= 0.5 && !rayRecreated) {
        clearRayUniforms(rayUniforms, fallbackRay3D);
      }
      if (prevTier === 'mobile' || rayRecreated) {
        if (rayRecreated) rayTracker.clearAll();
        hooks.replayGi(gi);
      } else hooks.markGiBoth();
    }
  }
  runtime.replaceSunVisibility?.(tier);
};

const disposeSunShaders = (bound: Set<THREE.ShaderMaterial>): void => {
  for (const mat of bound) {
    if (mat.uniforms.uAshfoxSunDepthAtlas) mat.uniforms.uAshfoxSunDepthAtlas.value = null;
    if (mat.uniforms.uAshfoxSunVisReady) mat.uniforms.uAshfoxSunVisReady.value = 0;
  }
  bound.clear();
};

const bindResolveGiAtlasTexel =
  (giUniforms: Phase2GiUniforms) => (slot: number, px: number, py: number, pz: number) => {
    const g = giUniforms.uAshfoxGiGrid.value;
    return resolveVoxelGiAtlasTexel(slot, px, py, pz, {
      brickStride: g.x + g.y * 2,
      atlasCols: g.w,
    });
  };

interface ReadyRayChunk {
  readonly key: string;
  readonly gen: number;
  readonly worldGen: number;
  readonly gi: Phase2VoxelGiProducer;
  readonly payload: VoxelRayChunkPayload;
  readonly spanM: number;
  readonly originX: number;
  readonly originZ: number;
}

const compareReadyRay = (a: ReadyRayChunk, b: ReadyRayChunk): number =>
  a.key < b.key ? -1 : a.key > b.key ? 1 : 0;

/** Hands the decoded tiles to the grid; true when it took one. */
const commitReadyRayEntries = (
  ready: Map<string, ReadyRayChunk>,
  gi: Phase2VoxelGiProducer,
  isCurrent: (item: ReadyRayChunk) => boolean,
): boolean => {
  if (ready.size === 0) return false;
  const entries = ready.size > 1 ? [...ready.values()].sort(compareReadyRay) : [...ready.values()];
  ready.clear();
  let took = false;
  for (const item of entries) {
    if (item.gi !== gi || !isCurrent(item)) continue;
    gi.commitRayChunk?.(item.key, item.payload, item.spanM, item.originX, item.originZ);
    took = true;
  }
  return took;
};

const flushRayFrame = (
  gi: Phase2VoxelGiProducer,
  ready: Map<string, ReadyRayChunk>,
  rayUniforms: Phase2RayUniforms,
  isCurrent: (item: ReadyRayChunk) => boolean,
  onNeedsBind: () => void,
  eye?: VoxelRayEye,
): number => {
  const took = commitReadyRayEntries(ready, gi, isCurrent);
  const written = gi.flushRayBricks?.(eye) ?? 0;
  // Every frame: the window moves with the eye also where no brick is written.
  gi.syncRayUniforms?.(rayUniforms);
  if (written > 0 || took) onNeedsBind();
  return written;
};

const createRayTracker = (
  rayUniforms: Phase2RayUniforms,
  resolveActiveGi: () => Phase2VoxelGiProducer | undefined,
  isDisposed: () => boolean,
  onNeedsBind: () => void,
) => {
  const chunkGen = new Map<string, number>();
  const inFlight = new Set<Promise<void>>();
  const errors = new Map<string, { readonly gen: number; readonly error: unknown }>();
  const ready = new Map<string, ReadyRayChunk>();
  let genCounter = 0;
  let worldGen = 0;
  const isCurrent = (key: string, gen: number, wg: number, gi: Phase2VoxelGiProducer): boolean =>
    !isDisposed() && wg === worldGen && chunkGen.get(key) === gen && resolveActiveGi() === gi;
  const isEntryCurrent = (item: ReadyRayChunk): boolean =>
    isCurrent(item.key, item.gen, item.worldGen, item.gi);

  return {
    clearErrors: () => errors.clear(),
    clearAll: () => {
      worldGen += 1;
      chunkGen.clear();
      errors.clear();
      ready.clear();
    },
    unload(key: string, gi: Phase2VoxelGiProducer | undefined): void {
      chunkGen.delete(key);
      errors.delete(key);
      ready.delete(key);
      const changed = gi?.unloadRayChunk?.(key) ?? false;
      gi?.syncRayUniforms?.(rayUniforms);
      if (changed) onNeedsBind();
    },
    restore(): void {
      const gi = resolveActiveGi();
      gi?.markRayRestored?.();
      gi?.syncRayUniforms?.(rayUniforms);
    },
    commit(
      chunk: Phase2VoxelGiChunkInput,
      gi: Phase2VoxelGiProducer | undefined,
      prepared?: PreparedBricks,
    ): void {
      if (!gi?.decodeRayChunk || !gi.commitRayChunk || !chunk.rayBinPath) return;
      const gen = (genCounter += 1);
      const wg = worldGen;
      chunkGen.set(chunk.key, gen);
      errors.delete(chunk.key);
      ready.delete(chunk.key);
      const spanM = Math.max(1, chunk.boundsMax[0] - chunk.boundsMin[0]);
      const readyPayload = (payload: PreparedBricks['ray']) => {
        if (!payload || !isCurrent(chunk.key, gen, wg, gi)) return;
        ready.set(chunk.key, {
          key: chunk.key,
          gen,
          worldGen: wg,
          gi,
          payload,
          spanM,
          originX: chunk.boundsMin[0],
          originZ: chunk.boundsMin[2],
        });
        onNeedsBind();
      };
      if (prepared) return readyPayload(prepared.ray);
      const task = gi.decodeRayChunk(chunk).then(readyPayload, (error: unknown) => {
        if (wg === worldGen && chunkGen.get(chunk.key) === gen)
          errors.set(chunk.key, { gen, error });
      });
      inFlight.add(task);
      void task.finally(() => inFlight.delete(task));
    },
    flushFrame: (gi: Phase2VoxelGiProducer, eye?: VoxelRayEye): number =>
      flushRayFrame(gi, ready, rayUniforms, isEntryCurrent, onNeedsBind, eye),
    drainAll: (gi: Phase2VoxelGiProducer): void => {
      while (flushRayFrame(gi, ready, rayUniforms, isEntryCurrent, onNeedsBind) > 0) {
        /* advance one budgeted frame window until drained or capacity-blocked */
      }
    },
    hasInFlight: () => inFlight.size > 0,
    wait: () => Promise.all([...inFlight]),
    throwIfFailed(): void {
      for (const [k, err] of errors) {
        if (chunkGen.get(k) === err.gen) throw err.error;
      }
    },
  };
};

/** Waits for every decode in flight, drains what arrived, then binds once through `sync`. */
const settleGi = async (
  giState: {
    readonly resolveActiveGi: () => Phase2VoxelGiProducer | undefined;
    readonly syncActiveGiChange: (gi: Phase2VoxelGiProducer) => void;
    readonly residency: GiResidencyStore;
    readonly rayTracker: ReturnType<typeof createRayTracker>;
    readonly markGiDirty: () => void;
  },
  hasRenderer: boolean,
  sync: () => void,
): Promise<void> => {
  const { resolveActiveGi, syncActiveGiChange, residency, rayTracker, markGiDirty } = giState;
  while (true) {
    const gi = resolveActiveGi();
    if (!gi) return sync();
    syncActiveGiChange(gi);
    if (residency.hasInFlight(gi)) {
      await residency.wait();
      continue;
    }
    if (rayTracker.hasInFlight()) {
      await rayTracker.wait();
      continue;
    }
    rayTracker.throwIfFailed();
    residency.throwIfFailed(gi);
    if (hasRenderer && residency.drainAll(gi)) markGiDirty();
    rayTracker.drainAll(gi);
    return sync();
  }
};

function flushChanges(
  resolve: () => Phase2VoxelGiProducer | undefined,
  residency: GiResidencyStore,
  ray: ReturnType<typeof createRayTracker>,
  dirty: () => void,
) {
  return () => {
    const gi = resolve();
    if (!gi) return;
    if (residency.drainAll(gi)) dirty();
    ray.drainAll(gi);
  };
}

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
  const fallbackRay3D = createEmptyRay3DTex();
  const rayUniforms: Phase2RayUniforms = createVoxelRayUniforms(fallbackRay3D);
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
  const resolveActiveGi = (): Phase2VoxelGiProducer | undefined =>
    disposed || currentTier === 'mobile'
      ? undefined
      : (WORLD_VOXEL_GI_PASSES.get(ctx.root) ?? runtime.voxelGi);
  const rayTracker = createRayTracker(
    rayUniforms,
    resolveActiveGi,
    () => disposed,
    () => {
      giNeedsBind = true;
    },
  );
  const glGate = createGlContextGate(ctx.renderer, () => {
    giDirty = true;
    rayTracker.restore();
    onInvalidate();
  });
  const markGiDirty = (): void => {
    giDirty = true;
  };
  const deactivateGi = (disposePacker: boolean): void => {
    deactivateGiUniforms(giUniforms, boundGiShaderMats, packer, disposePacker);
    giWasActive = giDirty = giNeedsBind = false;
    lastBrickCount = 0;
  };
  const resetGiTracking = (nextReplayed?: Phase2VoxelGiProducer): void => {
    [hasRootMatrix, lastBrickCount] = [false, 0];
    giUniforms.uAshfoxGiOrigin.value.w = 0;
    rayTracker.clearErrors();
    residency.reset(nextReplayed);
  };
  const onChunkUnload = (key: string): void => {
    const gi = resolveActiveGi();
    rayTracker.unload(key, gi);
    if (!residency.unload(key, gi, resolveActiveGi, markGiDirty)) return;
    giDirty = true;
    if ((!gi || gi.activeBrickCount() === 0) && giWasActive) deactivateGi(false);
  };
  const onChunkCommit = (chunk: Phase2VoxelGiChunkInput, prepared?: PreparedBricks): void => {
    const gi = resolveActiveGi();
    rayTracker.commit(chunk, gi, prepared);
    if (residency.commit(chunk, gi, resolveActiveGi, markGiDirty, prepared)) giDirty = true;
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
    if (currentTier !== 'mobile' && residency.flush(gi, GI_DIRTY_BRICKS_PER_FRAME[currentTier]))
      giDirty = true;
    rayTracker.flushFrame(gi, ctx.eye);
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
  const whenGiSettled = (scene: THREE.Scene): Promise<void> =>
    settleGi(
      {
        resolveActiveGi,
        syncActiveGiChange,
        residency,
        rayTracker,
        markGiDirty,
      },
      !!ctx.renderer,
      () => syncGi(scene),
    );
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
    applyControllerTier(tier, prevTier, runtime, rayTracker, rayUniforms, fallbackRay3D, {
      resetGiTracking,
      deactivateGi,
      replayGi,
      resolveActiveGi,
      markGiBoth: () => {
        giDirty = giNeedsBind = true;
      },
    });
    residency.wake();
  };
  const dispose = (): void => {
    if (disposed) return;
    disposed = true;
    glGate.dispose();
    rayTracker.clearAll();
    clearRayUniforms(rayUniforms, fallbackRay3D);
    fallbackRay3D.dispose();
    resetGiTracking();
    onInvalidate();
    deactivateGi(true);
    boundGiShaderMats.clear();
    restoreHookedGiMaterials(hookedGiMats);
    disposeSunShaders(boundSunShaderMats);
    if (runtime.depthSurface && boundWaterMats.size > 0)
      runtime.depthSurface.unbindMaterials([...boundWaterMats]);
    boundWaterMats.clear();
    runtime.dispose();
  };
  const setRayBounce = (
    sky: readonly [number, number, number],
    ground: readonly [number, number, number],
  ): void => setRayBounceUniforms(rayUniforms, sky, ground);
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
    roomField: ctx.roomField,
    giUniforms,
    rayUniforms,
    setRayBounce,
    setAreaLights: (lights) => applyAreaLights(rayUniforms, lights),
    isDisposed: () => disposed,
    setTier,
    onInvalidate,
    onChunkCommit,
    onChunkUnload,
    flushChanges: flushChanges(resolveActiveGi, residency, rayTracker, markGiDirty),
    registerVoxelGi(pass) {
      if (pass) registerWorldVoxelGiPass(ctx.root, pass);
      else clearWorldVoxelGiPass(ctx.root);
      const gi = resolveActiveGi();
      if (gi) syncActiveGiChange(gi);
      else if (residency.replayedGi) (resetGiTracking(), giWasActive && deactivateGi(true));
      residency.wake();
    },
    resolveGiAtlasTexel: bindResolveGiAtlasTexel(giUniforms),
    updateAtmosphere: (csm, sunDir, sunColor, sunIntensity, clouds, renderer) =>
      !disposed &&
      runtime.sunVisibility?.updateFromAtmosphere(
        csm,
        0b1111,
        sunDir,
        sunColor,
        sunIntensity,
        clouds,
        renderer,
      ),
    syncGi,
    hookGi(object) {
      if (resolveActiveGi()) {
        bindGiSceneMaterials(object, giUniforms, boundGiShaderMats, hookedGiMats);
      }
    },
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
