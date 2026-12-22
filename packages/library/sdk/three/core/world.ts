import * as THREE from 'three';
import { DEFAULT_WETNESS_STATE, WetnessController } from '../../spec/wetness';
import {
  threeAdapter,
  type AshfoxGlbLoadOptions,
  type AshfoxGltfLoaderLike,
  type ThreeGltf,
} from './adapter';
import {
  cloneAshfoxScene,
  registerSharedTextures,
  type AshfoxTemplate,
  type AshfoxTemplateCache,
} from './assets';
import { applyWorldLens, setWorldCamera, readWorldQuality } from './worldIntent';
import type { ResolvedCamera } from '../../spec/camera';
import type { LookQualityTier } from '../../spec/look';
import { readWorldManifest } from '../../spec/worldManifest';
import { collectRootMeshes, resolveRelUrl, resolveWorldPos } from './helpers';
import type { AshfoxManifest } from './types';
import { bindChunkWaterMeshes, createWaterSurfaceRegistry } from './worldWaterMount';
import { createAshfoxWorldAtmosphere } from './worldAtmo';
import {
  deduplicateWorldMaterials,
  initPartTextures,
  releaseFloraDepthMaterials,
} from './worldFlora';
import { worldModelBindings } from '../../spec/lifeModels';
import { WEATHER_TUNING } from '../../spec/ambient';
import { createWorldLifeController } from './worldLife';
import { createWorldParticleBudget } from './worldParticles';
import { resolveCameraWorldPosition, WorldFrameClock } from './worldFrame';
import { loadWorldNpcKit, type AshfoxWorldNpcKit } from './worldLifeNpcs';
import { createWorldLighting } from './worldLights';
import { bindHorizonTiles, rollWorldEncounterFromManifest } from './worldQuery';
import {
  computeSubterraneanCameraFactor,
  findWorldPathMultiLayer,
  queryChunkHeightAt,
  queryChunkWalkableAt,
  sampleSubVerticalSpanAt,
} from './worldSubQuery';
import {
  prepareDynamicEntityWetExposure,
  prepareDynamicLifeWetExposure,
  syncDynamicEntityWetExposure,
  syncDynamicLifeWetExposure,
} from './worldWetExposure';
import { createWorldStreamer, estimateObjectBytes, releaseEvictedTemplate } from './worldStream';
import { refreshChunkLod } from './lodTransition';
import { applyWaterRayUniforms } from './worldWater';
import { createWorldWeatherController } from './worldWeather';
import type {
  AshfoxWorldAtmosphere,
  AshfoxWorldChunkHandle,
  AshfoxWorldHandle,
  AshfoxWorldLoadOptions,
  AshfoxWorldManifest,
  AshfoxWorldSettlementPlacement,
  AshfoxWorldStateMeta,
} from './worldTypes';
import { updateWorldPomQuality } from './worldPomTier';
import { WORLD_TERRAIN_ARRAYS_FILE } from '../../spec/worldDelivery';
import {
  bindWorldRootPom,
  getTerrainArraysLoader,
  registerExternalTerrainArrays,
  type LoadedTerrainArraysLike,
} from './worldWaterPom';
import { createWorldAmbience } from './worldAmbience';
import type { AmbiencePool } from './soundPool';
import {
  createPhase2FrameController,
  type Phase2AreaLightInput,
  type Phase2ProducerBundle,
  type Phase2VoxelGiChunkInput,
} from './temporalCamera/frameBindings';

const srgbByteToLinear = (c: number): number => {
  const s = Math.max(0, Math.min(1, c / 255));
  return s <= 0.04045 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4);
};

const buildGiChunkInput = (
  chunk: AshfoxWorldChunkHandle,
  readBytes: (relPath: string) => Promise<Uint8Array | undefined>,
  worldBaseUrl: string | undefined,
  fetchFn: typeof fetch | undefined,
  signal: AbortSignal | undefined,
): Phase2VoxelGiChunkInput => {
  chunk.root.updateWorldMatrix(true, false);
  const metaView = chunk.meta as { readonly giBinPath?: string; readonly rayBinPath?: string };
  return {
    key: `${chunk.cx}_${chunk.cz}`,
    cx: chunk.cx,
    cz: chunk.cz,
    boundsMin: chunk.meta.boundsMin,
    boundsMax: chunk.meta.boundsMax,
    root: chunk.root,
    meta: chunk.meta,
    worldMatrix: chunk.root.matrixWorld.clone(),
    ...(metaView.giBinPath !== undefined ? { giBinPath: metaView.giBinPath } : {}),
    ...(metaView.rayBinPath !== undefined ? { rayBinPath: metaView.rayBinPath } : {}),
    readBytes,
    resolveResourceUrl: (relPath) => resolveRelUrl(relPath, worldBaseUrl),
    ...(fetchFn ? { fetchFn } : {}),
    ...(signal ? { signal } : {}),
  };
};

const syncWorldRayState = (
  producers: Phase2ProducerBundle | undefined,
  manifest: AshfoxWorldManifest,
  lighting: ReturnType<typeof createWorldLighting>,
  waterMeshes: ReadonlySet<THREE.Mesh>,
  scratch: Phase2AreaLightInput[],
  atmosphere: AshfoxWorldAtmosphere | undefined,
): void => {
  if (!producers || producers.isDisposed()) return;
  const atmoMeta = manifest.atmosphere;
  if (atmoMeta) {
    const daylight = atmosphere ? atmosphere.getWaterEnv().daylight : 1;
    // Scale bounce irradiance across day/twilight/night while preserving authored look hues.
    const skyScale = 0.08 + 0.92 * daylight;
    const groundScale = 0.06 + 0.94 * daylight;
    const [sr, sg, sb] = atmoMeta.skyBounceRgb;
    const gb = atmoMeta.groundBounceRgb;
    producers.setRayBounce(
      [sr * skyScale, sg * skyScale, sb * skyScale],
      [
        srgbByteToLinear(gb[0]) * groundScale,
        srgbByteToLinear(gb[1]) * groundScale,
        srgbByteToLinear(gb[2]) * groundScale,
      ],
    );
  }
  scratch.length = 0;
  lighting.forEachAreaLight((light, meta) => {
    scratch.push({
      x: light.position.x,
      y: light.position.y,
      z: light.position.z,
      r: light.color.r,
      g: light.color.g,
      b: light.color.b,
      intensity: light.intensity,
      radiusM: meta.radiusM,
      extentM: meta.extentM,
      shadow: meta.shadow,
    });
  });
  producers.setAreaLights(scratch);
  for (const mesh of waterMeshes) {
    const mats = Array.isArray(mesh.material) ? mesh.material : [mesh.material];
    for (const m of mats) {
      if (m instanceof THREE.ShaderMaterial) {
        applyWaterRayUniforms(m.uniforms, producers.rayUniforms);
      }
    }
  }
};

const ENTITY_WORLD_OWNERS = new WeakMap<THREE.Object3D, AshfoxWorldHandle>();
const INTERIOR_PROP_SHOW_M = 64;
const INTERIOR_NEAR_RING_M = 72;
const INTERIOR_PREFETCH_MARGIN_M = 24;
const INTERIOR_HYSTERESIS_M = 16;
const INTERIOR_DROP_RADIUS_M =
  INTERIOR_NEAR_RING_M + INTERIOR_PREFETCH_MARGIN_M + INTERIOR_HYSTERESIS_M;
const INTERIOR_MAX_INACTIVE_COUNT = 16;
const INTERIOR_MAX_INACTIVE_BYTES = 32 * 1024 * 1024;
const INTERIOR_MAX_CONCURRENT = 4;
const INTERIOR_MAX_COMMITS_PER_FRAME = 2;
const INTERIOR_IDENT_EPS = 1e-6;

interface WorldInteriorPropRef {
  readonly obj: THREE.Object3D;
  readonly pos: THREE.Vector3;
  readonly showDistSq: number;
  readonly hideDistSq: number;
  readonly authoredVisible: boolean;
  visible: boolean;
}

interface InteriorTemplateEntry {
  readonly url: string;
  promise?: Promise<AshfoxTemplate | undefined>;
  template?: AshfoxTemplate;
  byteEstimate: number;
  refs: number;
  waiters: number;
  lastUsed: number;
  disposed: boolean;
}

interface InteriorDemand {
  readonly entry: InteriorTemplateEntry;
  readonly promise: Promise<void>;
  readonly gen: number;
  camera: boolean;
}

interface InteriorPlacementEntry {
  readonly placement: AshfoxWorldSettlementPlacement;
  readonly url: string;
  bounds: THREE.Box3;
  holder?: THREE.Group;
  propRefs: WorldInteriorPropRef[];
  mounted: boolean;
  demand?: InteriorDemand;
  gen: number;
  lastUsed: number;
  pinned: boolean;
  pinnedByChunk?: boolean;
  manualChunks?: Set<string>;
  dist: number;
  inFrustum: boolean;
}

const isIdentityMatrix4 = (m: THREE.Matrix4): boolean => {
  const e = m.elements;
  for (let i = 0; i < 16; i += 1) {
    const expected = i % 5 === 0 ? 1 : 0;
    if (Math.abs(e[i]! - expected) > INTERIOR_IDENT_EPS) return false;
  }
  return true;
};

const initialPlacementBounds = (
  manifest: AshfoxWorldManifest,
  p: AshfoxWorldSettlementPlacement,
): THREE.Box3 => {
  const [px, py, pz] = p.position;
  for (const chunk of manifest.chunks) {
    for (const c of chunk.boxColliders ?? []) {
      if (
        c.kind === 'structure' &&
        px >= c.min[0] - 0.5 &&
        px <= c.max[0] + 0.5 &&
        pz >= c.min[2] - 0.5 &&
        pz <= c.max[2] + 0.5 &&
        py >= c.min[1] - 1 &&
        py <= c.max[1] + 1
      ) {
        return new THREE.Box3(
          new THREE.Vector3(c.min[0], c.min[1], c.min[2]),
          new THREE.Vector3(c.max[0], c.max[1], c.max[2]),
        );
      }
    }
  }
  return new THREE.Box3(new THREE.Vector3(px, py, pz), new THREE.Vector3(px, py, pz));
};

interface PreparedInteriorTemplate {
  readonly nodes: readonly THREE.Object3D[];
  readonly relParents: readonly (THREE.Matrix4 | null)[];
  readonly hasSkinned: readonly boolean[];
  readonly localBounds: THREE.Box3;
}

const hasSkinnedMesh = (obj: THREE.Object3D): boolean => {
  if ((obj as THREE.SkinnedMesh).isSkinnedMesh) return true;
  for (let i = 0; i < obj.children.length; i += 1) {
    if (hasSkinnedMesh(obj.children[i]!)) return true;
  }
  return false;
};

const PREPARED_INTERIOR_TEMPLATES = new WeakMap<THREE.Object3D, PreparedInteriorTemplate>();

const prepareInteriorTemplate = (scene: THREE.Object3D): PreparedInteriorTemplate => {
  const hit = PREPARED_INTERIOR_TEMPLATES.get(scene);
  if (hit) return hit;
  scene.updateMatrixWorld(true);
  const invRoot = new THREE.Matrix4().copy(scene.matrixWorld).invert();
  const invRootIsIdent = isIdentityMatrix4(invRoot);
  const nodes: THREE.Object3D[] = [];
  const collectTop = (obj: THREE.Object3D): void => {
    if ((obj.userData as { ashfoxRole?: string } | undefined)?.ashfoxRole === 'interior_props') {
      nodes.push(obj);
      return;
    }
    for (let i = 0; i < obj.children.length; i += 1) collectTop(obj.children[i]!);
  };
  collectTop(scene);
  const relParents: (THREE.Matrix4 | null)[] = [];
  const hasSkinned: boolean[] = [];
  const localBounds = new THREE.Box3();
  const nodeBox = new THREE.Box3();
  for (let i = 0; i < nodes.length; i += 1) {
    const node = nodes[i]!;
    const parent = node.parent;
    let rel: THREE.Matrix4 | null = null;
    if (parent && parent !== scene) {
      const mat = new THREE.Matrix4().multiplyMatrices(invRoot, parent.matrixWorld);
      if (!isIdentityMatrix4(mat)) rel = mat;
    }
    relParents.push(rel);
    hasSkinned.push(hasSkinnedMesh(node));
    nodeBox.setFromObject(node);
    if (!nodeBox.isEmpty()) {
      if (!invRootIsIdent) nodeBox.applyMatrix4(invRoot);
      localBounds.union(nodeBox);
    }
  }
  const prep: PreparedInteriorTemplate = { nodes, relParents, hasSkinned, localBounds };
  PREPARED_INTERIOR_TEMPLATES.set(scene, prep);
  return prep;
};

const markInteriorPropTree = (obj: THREE.Object3D, meshes: THREE.Mesh[]): void => {
  obj.traverse((sub) => {
    const mesh = sub as THREE.Mesh;
    if (!mesh.isMesh) return;
    mesh.castShadow = true;
    mesh.receiveShadow = true;
    mesh.userData.ashfoxCastShadow = true;
    meshes.push(mesh);
  });
};

const mountSingleInteriorHolder = (
  p: AshfoxWorldSettlementPlacement,
  tpl: AshfoxTemplate,
  group: THREE.Group,
  atmosphere: AshfoxWorldAtmosphere | undefined,
  outBounds: THREE.Box3,
): { holder: THREE.Group; propRefs: WorldInteriorPropRef[] } | null => {
  const prep = prepareInteriorTemplate(tpl.scene);
  if (prep.nodes.length === 0) return null;
  const holder = new THREE.Group();
  holder.name = `structure_${p.alias ?? p.structure}`;
  holder.position.set(p.position[0], p.position[1], p.position[2]);
  holder.rotation.y = THREE.MathUtils.degToRad(p.facingDeg);
  if (p.alias) holder.userData.placement = p.alias;
  for (let i = 0; i < prep.nodes.length; i += 1) {
    const node = prep.nodes[i]!;
    const cloned = prep.hasSkinned[i] ? cloneAshfoxScene(node) : node.clone(true);
    const rel = prep.relParents[i];
    if (rel) {
      const wrap = new THREE.Group();
      wrap.applyMatrix4(rel);
      wrap.add(cloned);
      holder.add(wrap);
    } else {
      holder.add(cloned);
    }
  }
  const propRefs: WorldInteriorPropRef[] = [];
  const meshes: THREE.Mesh[] = [];
  holder.updateMatrixWorld(true);
  holder.traverse((obj) => {
    if ((obj.userData as { ashfoxRole?: string } | undefined)?.ashfoxRole !== 'interior_props')
      return;
    const ud = obj.userData as { cullDistanceM?: number; ashfoxCastShadow?: boolean };
    ud.ashfoxCastShadow = true;
    const rawDist = typeof ud.cullDistanceM === 'number' ? ud.cullDistanceM : INTERIOR_PROP_SHOW_M;
    const showDist = rawDist > 0 ? Math.min(INTERIOR_DROP_RADIUS_M, rawDist) : INTERIOR_NEAR_RING_M;
    const pad = Math.min(INTERIOR_HYSTERESIS_M, Math.max(2, showDist * 0.25));
    const hideDist = Math.min(INTERIOR_DROP_RADIUS_M, showDist + pad);
    propRefs.push({
      obj,
      pos: obj.getWorldPosition(new THREE.Vector3()),
      showDistSq: showDist * showDist,
      hideDistSq: hideDist * hideDist,
      authoredVisible: obj.visible,
      visible: false,
    });
    markInteriorPropTree(obj, meshes);
  });
  group.add(holder);
  if (atmosphere) atmosphere.prepareRoot(holder, meshes);
  if (!prep.localBounds.isEmpty()) {
    outBounds.copy(prep.localBounds).applyMatrix4(holder.matrixWorld);
  }
  return { holder, propRefs };
};

const disposeHolderSkeletons = (holder: THREE.Object3D): void => {
  holder.traverse((obj) => {
    const sk = obj as THREE.SkinnedMesh;
    if (sk.isSkinnedMesh && sk.skeleton) sk.skeleton.dispose();
  });
};

const syncPropVisibility = (p: InteriorPlacementEntry, camPos: THREE.Vector3): boolean => {
  let anyVisible = false;
  for (let i = 0; i < p.propRefs.length; i += 1) {
    const ref = p.propRefs[i]!;
    const distSq = ref.pos.distanceToSquared(camPos);
    const vis = ref.authoredVisible && distSq <= (ref.visible ? ref.hideDistSq : ref.showDistSq);
    ref.visible = vis;
    ref.obj.visible = vis;
    if (vis) anyVisible = true;
  }
  return anyVisible;
};

const evictInactiveInteriors = (
  placements: readonly InteriorPlacementEntry[],
  dropRadius: number,
  templatePool: ReadonlyMap<string, InteriorTemplateEntry>,
  inactive: InteriorPlacementEntry[],
  activeUrls: Map<string, number>,
  unmount: (p: InteriorPlacementEntry) => void,
): void => {
  inactive.length = 0;
  activeUrls.clear();
  for (let i = 0; i < placements.length; i += 1) {
    const p = placements[i]!;
    if (!p.mounted || p.pinned) continue;
    if (p.dist > dropRadius) {
      unmount(p);
      continue;
    }
    inactive.push(p);
    activeUrls.set(p.url, (activeUrls.get(p.url) ?? 0) + 1);
  }
  if (inactive.length <= INTERIOR_MAX_INACTIVE_COUNT && activeUrls.size === 0) return;
  let inactiveBytes = 0;
  for (const url of activeUrls.keys()) {
    inactiveBytes += templatePool.get(url)?.byteEstimate ?? 0;
  }
  if (
    inactive.length <= INTERIOR_MAX_INACTIVE_COUNT &&
    inactiveBytes <= INTERIOR_MAX_INACTIVE_BYTES
  ) {
    return;
  }
  inactive.sort((a, b) => a.lastUsed - b.lastUsed);
  for (let i = 0; i < inactive.length; i += 1) {
    if (
      inactive.length - i <= INTERIOR_MAX_INACTIVE_COUNT &&
      inactiveBytes <= INTERIOR_MAX_INACTIVE_BYTES
    ) {
      break;
    }
    const victim = inactive[i]!;
    unmount(victim);
    const left = (activeUrls.get(victim.url) ?? 1) - 1;
    if (left <= 0) {
      activeUrls.delete(victim.url);
      inactiveBytes -= templatePool.get(victim.url)?.byteEstimate ?? 0;
    } else {
      activeUrls.set(victim.url, left);
    }
  }
};

const byInteriorCoverage = (a: InteriorPlacementEntry, b: InteriorPlacementEntry): number =>
  a.inFrustum !== b.inFrustum ? (a.inFrustum ? -1 : 1) : a.dist - b.dist;

const classifyInteriorPlacements = (
  placements: readonly InteriorPlacementEntry[],
  templatePool: ReadonlyMap<string, InteriorTemplateEntry>,
  camPos: THREE.Vector3,
  frustum: THREE.Frustum | null,
  prefetchRadius: number,
  dropRadius: number,
  ready: InteriorPlacementEntry[],
  joinable: InteriorPlacementEntry[],
  needed: InteriorPlacementEntry[],
  nextUse: () => number,
  cancelDemand: (p: InteriorPlacementEntry) => void,
): void => {
  ready.length = 0;
  joinable.length = 0;
  needed.length = 0;
  for (let i = 0; i < placements.length; i += 1) {
    const p = placements[i]!;
    p.dist = p.bounds.distanceToPoint(camPos);
    p.inFrustum = frustum !== null && frustum.intersectsBox(p.bounds);
    const inNear = p.dist <= INTERIOR_NEAR_RING_M;
    const windowVisible = p.inFrustum && p.dist <= dropRadius;
    if (p.mounted) {
      p.pinned = syncPropVisibility(p, camPos) || inNear || windowVisible;
      if (p.pinned) p.lastUsed = nextUse();
    } else if (p.dist <= prefetchRadius || windowVisible) {
      const entry = templatePool.get(p.url);
      if (entry?.template && !entry.disposed) ready.push(p);
      else if (p.demand) {
        p.demand.camera = true;
        joinable.push(p);
      } else needed.push(p);
    } else if (p.demand) {
      p.demand.camera = false;
      if (!p.pinnedByChunk) cancelDemand(p);
    }
  }
};

interface InteriorScratch {
  readonly ready: InteriorPlacementEntry[];
  readonly joinable: InteriorPlacementEntry[];
  readonly needed: InteriorPlacementEntry[];
  readonly inactive: InteriorPlacementEntry[];
  readonly activeUrls: Map<string, number>;
  readonly launched: Promise<void>[];
}

const evaluateInteriorStep = (ctx: {
  readonly placements: readonly InteriorPlacementEntry[];
  readonly templatePool: ReadonlyMap<string, InteriorTemplateEntry>;
  readonly scratch: InteriorScratch;
  readonly camera: THREE.Camera | undefined;
  readonly camPos: THREE.Vector3;
  readonly frustum: THREE.Frustum;
  readonly projScreen: THREE.Matrix4;
  readonly prefetchRadius: number;
  readonly dropRadius: number;
  readonly flushAll: boolean;
  readonly activeFetches: () => number;
  readonly nextUse: () => number;
  readonly cancelDemand: (p: InteriorPlacementEntry) => void;
  readonly unmount: (p: InteriorPlacementEntry) => void;
  readonly mount: (p: InteriorPlacementEntry, entry: InteriorTemplateEntry) => void;
  readonly startDemand: (p: InteriorPlacementEntry, camera: boolean) => InteriorDemand;
}): Promise<void>[] => {
  let activeFrustum: THREE.Frustum | null = null;
  if (ctx.camera) {
    ctx.camera.updateWorldMatrix(true, false);
    ctx.projScreen.multiplyMatrices(ctx.camera.projectionMatrix, ctx.camera.matrixWorldInverse);
    ctx.frustum.setFromProjectionMatrix(ctx.projScreen);
    activeFrustum = ctx.frustum;
  }
  const { ready, joinable, needed, inactive, activeUrls, launched } = ctx.scratch;
  launched.length = 0;
  classifyInteriorPlacements(
    ctx.placements,
    ctx.templatePool,
    ctx.camPos,
    activeFrustum,
    ctx.prefetchRadius,
    ctx.dropRadius,
    ready,
    joinable,
    needed,
    ctx.nextUse,
    ctx.cancelDemand,
  );
  evictInactiveInteriors(
    ctx.placements,
    ctx.dropRadius,
    ctx.templatePool,
    inactive,
    activeUrls,
    ctx.unmount,
  );
  if (ready.length > 1) ready.sort(byInteriorCoverage);
  const limit = ctx.flushAll ? ready.length : INTERIOR_MAX_COMMITS_PER_FRAME;
  for (let i = 0; i < Math.min(ready.length, limit); i += 1) {
    const p = ready[i]!;
    const entry = ctx.templatePool.get(p.url);
    if (entry?.template && !entry.disposed) {
      const windowVisible = p.inFrustum && p.dist <= ctx.dropRadius;
      ctx.mount(p, entry);
      p.pinned =
        syncPropVisibility(p, ctx.camPos) || p.dist <= INTERIOR_NEAR_RING_M || windowVisible;
    }
  }
  for (let i = 0; i < joinable.length; i += 1) {
    const demand = joinable[i]!.demand;
    if (demand) launched.push(demand.promise);
  }
  if (needed.length > 1) needed.sort(byInteriorCoverage);
  for (let i = 0; i < needed.length; i += 1) {
    if (!ctx.flushAll && ctx.activeFetches() >= INTERIOR_MAX_CONCURRENT) break;
    launched.push(ctx.startDemand(needed[i]!, true).promise);
  }
  return launched;
};

const collectInteriorPlacements = (
  manifest: AshfoxWorldManifest,
  structureUrls: Readonly<Record<string, string>>,
): InteriorPlacementEntry[] => {
  const out: InteriorPlacementEntry[] = [];
  for (const s of manifest.settlements ?? []) {
    for (const p of s.placements ?? []) {
      const url = structureUrls[p.structure];
      if (!url) continue;
      out.push({
        placement: p,
        url,
        bounds: initialPlacementBounds(manifest, p),
        propRefs: [],
        mounted: false,
        gen: 0,
        lastUsed: 0,
        pinned: false,
        dist: Infinity,
        inFrustum: false,
      });
    }
  }
  return out;
};

const collectPlacedStructureUrls = (
  manifest: AshfoxWorldManifest,
  structures: Readonly<Record<string, string>> | undefined,
  worldUrl: string | undefined,
): Record<string, string> => {
  const out: Record<string, string> = {};
  if (!structures || !manifest.settlements?.length) return out;
  for (const s of manifest.settlements) {
    for (const p of s.placements ?? []) {
      const rel = structures[p.structure];
      if (rel && !(p.structure in out)) out[p.structure] = resolveRelUrl(rel, worldUrl);
    }
  }
  return out;
};

const createInteriorTemplateLoader = (
  templatePool: Map<string, InteriorTemplateEntry>,
  templates: AshfoxTemplateCache,
  root: THREE.Group,
  getRenderer: () => THREE.WebGLRenderer | undefined,
  getQuality: () => LookQualityTier,
  sunElevation: { value: number },
  nextUse: () => number,
  isDisposed: () => boolean,
) => {
  let activeFetches = 0;
  const releaseAcquired = (
    url: string,
    entry: InteriorTemplateEntry,
    tpl: AshfoxTemplate,
  ): void => {
    const live = templatePool.get(url);
    const keepLive = !isDisposed() && live !== undefined && live !== entry && !live.disposed;
    if (!keepLive || (live.template !== undefined && live.template !== tpl)) {
      releaseEvictedTemplate(tpl.scene, root);
    }
    templates.release(tpl);
    if (!keepLive) templates.invalidate(url);
  };
  const ensure = (url: string): InteriorTemplateEntry => {
    const entry = templatePool.get(url);
    if (entry && !entry.disposed) {
      entry.lastUsed = nextUse();
      return entry;
    }
    const next: InteriorTemplateEntry = {
      url,
      byteEstimate: 0,
      refs: 0,
      waiters: 0,
      lastUsed: nextUse(),
      disposed: false,
    };
    templatePool.set(url, next);
    activeFetches += 1;
    next.promise = (async () => {
      let tpl: AshfoxTemplate | undefined;
      let committed = false;
      try {
        tpl = await templates.acquire(url);
        if (isDisposed() || next.disposed) return undefined;
        const tplMeshes = collectRootMeshes(tpl.scene);
        bindWorldRootPom(tpl.scene, root, { quality: getQuality(), sunElevation }, tplMeshes);
        deduplicateWorldMaterials(tpl.scene, root, tplMeshes);
        initPartTextures(tpl.scene, getRenderer(), root, tplMeshes);
        const byteEstimate = estimateObjectBytes(tpl.scene, root);
        next.template = tpl;
        next.byteEstimate = byteEstimate;
        committed = true;
        return tpl;
      } catch {
        if (templatePool.get(url) === next) templatePool.delete(url);
        next.disposed = true;
        return undefined;
      } finally {
        activeFetches = Math.max(0, activeFetches - 1);
        if (tpl && !committed) releaseAcquired(url, next, tpl);
      }
    })();
    return next;
  };
  return { ensure, activeFetches: () => activeFetches };
};

const disposeInteriorTemplate = (
  entry: InteriorTemplateEntry,
  templatePool: Map<string, InteriorTemplateEntry>,
  templates: AshfoxTemplateCache,
  root: THREE.Group,
): void => {
  if (entry.disposed || entry.refs > 0 || entry.waiters > 0) return;
  entry.disposed = true;
  if (templatePool.get(entry.url) === entry) templatePool.delete(entry.url);
  if (entry.template) {
    releaseEvictedTemplate(entry.template.scene, root);
    templates.release(entry.template);
    templates.invalidate(entry.url);
    entry.template = undefined;
  }
};

const evictInactiveTemplatesLru = (
  templatePool: Map<string, InteriorTemplateEntry>,
  templates: AshfoxTemplateCache,
  root: THREE.Group,
): void => {
  const idle: InteriorTemplateEntry[] = [];
  let idleBytes = 0;
  for (const entry of templatePool.values()) {
    if (entry.disposed || entry.refs > 0 || entry.waiters > 0 || !entry.template) continue;
    idle.push(entry);
    idleBytes += entry.byteEstimate;
  }
  if (idle.length <= INTERIOR_MAX_INACTIVE_COUNT && idleBytes <= INTERIOR_MAX_INACTIVE_BYTES) {
    return;
  }
  idle.sort((a, b) => a.lastUsed - b.lastUsed);
  for (let i = 0; i < idle.length; i += 1) {
    if (idle.length - i <= INTERIOR_MAX_INACTIVE_COUNT && idleBytes <= INTERIOR_MAX_INACTIVE_BYTES)
      break;
    const victim = idle[i]!;
    idleBytes -= victim.byteEstimate;
    disposeInteriorTemplate(victim, templatePool, templates, root);
  }
};

const unmountInteriorEntry = (
  p: InteriorPlacementEntry,
  group: THREE.Group,
  templatePool: Map<string, InteriorTemplateEntry>,
  templates: AshfoxTemplateCache,
  root: THREE.Group,
  atmosphere: AshfoxWorldAtmosphere | undefined,
  nextUse: () => number,
): void => {
  if (!p.mounted) return;
  p.mounted = false;
  p.pinned = false;
  if (p.holder) {
    atmosphere?.releaseRoot(p.holder);
    disposeHolderSkeletons(p.holder);
    p.holder.removeFromParent();
  }
  p.holder = undefined;
  p.propRefs = [];
  if (group.children.length === 0) group.removeFromParent();
  const entry = templatePool.get(p.url);
  if (entry) {
    entry.refs = Math.max(0, entry.refs - 1);
    entry.lastUsed = nextUse();
    if (entry.refs === 0 && entry.waiters === 0) {
      evictInactiveTemplatesLru(templatePool, templates, root);
    }
  }
};

const cancelInteriorDemand = (
  p: InteriorPlacementEntry,
  templatePool: Map<string, InteriorTemplateEntry>,
  templates: AshfoxTemplateCache,
  root: THREE.Group,
): void => {
  const demand = p.demand;
  if (!demand) return;
  p.demand = undefined;
  p.gen += 1;
  const { entry } = demand;
  entry.waiters = Math.max(0, entry.waiters - 1);
  if (!entry.template) disposeInteriorTemplate(entry, templatePool, templates, root);
  else evictInactiveTemplatesLru(templatePool, templates, root);
};

const mountInteriorEntry = (
  p: InteriorPlacementEntry,
  entry: InteriorTemplateEntry,
  group: THREE.Group,
  root: THREE.Group,
  templatePool: Map<string, InteriorTemplateEntry>,
  templates: AshfoxTemplateCache,
  atmosphere: AshfoxWorldAtmosphere | undefined,
  nextUse: () => number,
): void => {
  if (p.mounted || !entry.template) return;
  if (p.demand?.entry === entry) {
    p.demand = undefined;
    entry.waiters = Math.max(0, entry.waiters - 1);
  }
  const built = mountSingleInteriorHolder(p.placement, entry.template, group, atmosphere, p.bounds);
  if (!built) return disposeInteriorTemplate(entry, templatePool, templates, root);
  if (!group.parent) root.add(group);
  p.holder = built.holder;
  p.propRefs = built.propRefs;
  p.mounted = true;
  p.lastUsed = nextUse();
  entry.lastUsed = p.lastUsed;
  entry.refs += 1;
};

const ensureInteriorsForChunk = async (
  placements: readonly InteriorPlacementEntry[],
  chunk: AshfoxWorldChunkHandle,
  chunkBox: THREE.Box3,
  templatePool: ReadonlyMap<string, InteriorTemplateEntry>,
  isDisposed: () => boolean,
  startDemand: (p: InteriorPlacementEntry, camera: boolean) => InteriorDemand,
  mount: (p: InteriorPlacementEntry, entry: InteriorTemplateEntry) => void,
): Promise<void> => {
  if (placements.length === 0 || isDisposed()) return;
  chunkBox.min.set(chunk.meta.boundsMin[0], chunk.meta.boundsMin[1], chunk.meta.boundsMin[2]);
  chunkBox.max.set(chunk.meta.boundsMax[0], chunk.meta.boundsMax[1], chunk.meta.boundsMax[2]);
  const key = `${chunk.cx}_${chunk.cz}`;
  const hits = placements.filter((p) => p.bounds.intersectsBox(chunkBox));
  if (hits.length === 0) return;
  const waiters: { p: InteriorPlacementEntry; demand: InteriorDemand }[] = [];
  for (const p of hits) {
    (p.manualChunks ??= new Set()).add(key);
    p.pinnedByChunk = true;
    if (p.mounted) continue;
    waiters.push({ p, demand: p.demand ?? startDemand(p, false) });
  }
  if (waiters.length === 0) return;
  await Promise.all(waiters.map((w) => w.demand.promise));
  if (isDisposed()) return;
  for (const { p, demand } of waiters) {
    if (
      p.mounted ||
      !p.manualChunks?.has(key) ||
      p.gen !== demand.gen ||
      p.demand !== demand ||
      demand.entry.disposed ||
      !demand.entry.template ||
      templatePool.get(p.url) !== demand.entry
    ) {
      continue;
    }
    mount(p, demand.entry);
  }
};

const releaseChunkInteriorPin = (
  placements: readonly InteriorPlacementEntry[],
  cx: number,
  cz: number,
  cancelDemand: (p: InteriorPlacementEntry) => void,
): void => {
  const key = `${cx}_${cz}`;
  for (const p of placements) {
    if (!p.manualChunks?.delete(key)) continue;
    p.pinnedByChunk = p.manualChunks.size > 0;
    if (!p.pinnedByChunk && p.demand && !p.demand.camera) cancelDemand(p);
  }
};

const runInteriorStream = async (
  placements: readonly InteriorPlacementEntry[],
  isDisposed: () => boolean,
  camPosScratch: THREE.Vector3,
  runEval: (
    cam: THREE.Camera | undefined,
    pos: THREE.Vector3,
    flushAll: boolean,
  ) => Promise<void>[],
  target: THREE.Object3D | THREE.Vector3 | readonly [number, number, number],
): Promise<void> => {
  if (placements.length === 0 || isDisposed()) return;
  const cam = (target as { isCamera?: boolean }).isCamera ? (target as THREE.Camera) : undefined;
  const pos = resolveWorldPos(target, camPosScratch);
  const pending = runEval(cam, pos, true);
  if (pending.length === 0) return;
  await Promise.all(pending);
  if (!isDisposed()) runEval(cam, pos, true);
};

const loadWorldChunk = async (
  streamer: ReturnType<typeof createWorldStreamer>,
  interiors: ReturnType<typeof createInteriorResidencyController>,
  cx: number,
  cz: number,
) => {
  const chunk = await streamer.loadChunk(cx, cz);
  if (chunk) await interiors.ensureForChunk(chunk);
  return chunk;
};

const unloadWorldChunk = (
  streamer: ReturnType<typeof createWorldStreamer>,
  interiors: ReturnType<typeof createInteriorResidencyController>,
  cx: number,
  cz: number,
): boolean => (interiors.releaseChunkPin(cx, cz), streamer.unloadChunk(cx, cz));

function createInteriorResidencyController(deps: {
  readonly manifest: AshfoxWorldManifest;
  readonly structureUrls: Readonly<Record<string, string>>;
  readonly templates: AshfoxTemplateCache;
  readonly root: THREE.Group;
  readonly getRenderer: () => THREE.WebGLRenderer | undefined;
  readonly getAtmosphere: () => AshfoxWorldAtmosphere | undefined;
  readonly getQuality: () => LookQualityTier;
  readonly sunElevation: { value: number };
  readonly isDisposed: () => boolean;
}) {
  const { manifest, structureUrls, templates, root } = deps;
  const placements = collectInteriorPlacements(manifest, structureUrls);
  const group = new THREE.Group();
  group.name = 'settlement_structures';
  const templatePool = new Map<string, InteriorTemplateEntry>();
  const frustum = new THREE.Frustum();
  const projScreen = new THREE.Matrix4();
  const camPosScratch = new THREE.Vector3();
  const prefetchRadius = INTERIOR_NEAR_RING_M + INTERIOR_PREFETCH_MARGIN_M;
  const dropRadius = INTERIOR_DROP_RADIUS_M;
  let useSeq = 0;
  const nextUse = () => ++useSeq;
  const loader = createInteriorTemplateLoader(
    templatePool,
    templates,
    root,
    deps.getRenderer,
    deps.getQuality,
    deps.sunElevation,
    nextUse,
    deps.isDisposed,
  );
  const cancelDemand = (p: InteriorPlacementEntry) =>
    cancelInteriorDemand(p, templatePool, templates, root);
  const unmount = (p: InteriorPlacementEntry) =>
    unmountInteriorEntry(p, group, templatePool, templates, root, deps.getAtmosphere(), nextUse);
  const mount = (p: InteriorPlacementEntry, entry: InteriorTemplateEntry) => {
    if (!deps.isDisposed()) {
      mountInteriorEntry(
        p,
        entry,
        group,
        root,
        templatePool,
        templates,
        deps.getAtmosphere(),
        nextUse,
      );
    }
  };
  const startDemand = (p: InteriorPlacementEntry, camera: boolean): InteriorDemand => {
    const gen = ++p.gen;
    const entry = loader.ensure(p.url);
    entry.waiters += 1;
    const promise = (entry.promise ?? Promise.resolve(entry.template)).then((tpl) => {
      if (p.gen === gen && p.demand === demand && !deps.isDisposed() && (!tpl || entry.disposed)) {
        cancelDemand(p);
      }
    });
    const demand: InteriorDemand = { entry, promise, gen, camera };
    p.demand = demand;
    return demand;
  };
  const scratch: InteriorScratch = {
    ready: [],
    joinable: [],
    needed: [],
    inactive: [],
    activeUrls: new Map(),
    launched: [],
  };
  const runEval = (cam: THREE.Camera | undefined, pos: THREE.Vector3, flushAll: boolean) =>
    placements.length === 0 || deps.isDisposed()
      ? []
      : evaluateInteriorStep({
          placements,
          templatePool,
          scratch,
          camera: cam,
          camPos: pos,
          frustum,
          projScreen,
          prefetchRadius,
          dropRadius,
          flushAll,
          activeFetches: loader.activeFetches,
          nextUse,
          cancelDemand,
          unmount: (p) => {
            if (!p.pinnedByChunk) unmount(p);
          },
          mount,
          startDemand,
        });
  const chunkBox = new THREE.Box3();
  const ensureForChunk = (chunk: AshfoxWorldChunkHandle) =>
    ensureInteriorsForChunk(
      placements,
      chunk,
      chunkBox,
      templatePool,
      deps.isDisposed,
      startDemand,
      mount,
    );
  const releaseChunkPin = (cx: number, cz: number) =>
    releaseChunkInteriorPin(placements, cx, cz, cancelDemand);
  const streamAt = (target: THREE.Object3D | THREE.Vector3 | readonly [number, number, number]) =>
    runInteriorStream(placements, deps.isDisposed, camPosScratch, runEval, target);
  const update = (camera: THREE.Camera | undefined, flushAll: boolean): void => {
    if (camera && placements.length > 0 && !deps.isDisposed())
      runEval(camera, resolveCameraWorldPosition(camera, camPosScratch), flushAll);
  };
  const dispose = (): void => {
    for (const p of placements) (cancelDemand(p), unmount(p));
    for (const entry of [...templatePool.values()]) {
      entry.waiters = 0;
      entry.refs = 0;
      disposeInteriorTemplate(entry, templatePool, templates, root);
    }
    group.removeFromParent();
  };
  return { streamAt, ensureForChunk, releaseChunkPin, update, dispose };
}

function computeWeatherHeightRange(manifest: AshfoxWorldManifest): readonly [number, number] {
  let [minY, maxY] = [manifest.heightMin, manifest.heightMax];
  const expand = (lo: number | undefined, hi: number | undefined): void => {
    if (lo !== undefined && Number.isFinite(lo) && lo < minY) minY = lo;
    if (hi !== undefined && Number.isFinite(hi) && hi > maxY) maxY = hi;
  };
  for (const chunk of manifest.chunks) {
    expand(chunk.boundsMin?.[1], chunk.boundsMax?.[1]);
    for (const c of chunk.boxColliders ?? []) {
      if (c.kind === 'structure' || c.kind === 'overhang' || c.kind === 'bridge')
        expand(c.min[1], c.max[1]);
    }
  }
  return [minY, Math.max(minY + 1, maxY)];
}

const disposeMap = <T extends { dispose(): void }>(map: Map<unknown, T> | undefined): void => {
  if (!map) return;
  for (const v of map.values()) v.dispose();
  map.clear();
};

const setWorldLodAutoUpdate = (
  root: THREE.Object3D,
  auto: boolean,
  camera?: THREE.Camera,
  forceImmediate = false,
): void => {
  root.traverse((obj) => {
    if (!(obj instanceof THREE.LOD)) return;
    obj.autoUpdate = auto;
    if (camera) refreshChunkLod(obj, camera, forceImmediate);
  });
};

const stripUrlQueryHash = (url: string): string => url.split(/[?#]/u)[0] ?? url;

const resourceDirOf = (url: string): string => {
  const clean = stripUrlQueryHash(url);
  return clean.slice(0, clean.lastIndexOf('/') + 1);
};

const loadFromDeliveryBytes = async (
  delivery: NonNullable<AshfoxWorldLoadOptions['delivery']>,
  relPath: string,
  url: string,
  scope: AshfoxGlbLoadOptions,
) => {
  const bytes = await delivery.readEntryBytes(relPath, { signal: scope.signal });
  const buf = bytes.buffer.slice(
    bytes.byteOffset,
    bytes.byteOffset + bytes.byteLength,
  ) as ArrayBuffer;
  const resourcePath = resourceDirOf(url);
  const loaderBridge = threeAdapter().loader;
  const loader = loaderBridge.createGltfLoader();
  loaderBridge.attachMeshopt(loader);
  registerSharedTextures(loader, {
    fetchFn: delivery.fetchFn,
    skipTextureUrls: scope.skipTextureUrls,
  });
  loader.manager?.setURLModifier?.((u) => delivery.resolveBlobUrl(u));
  const releasePrepared = await delivery.prepareBuffer(
    buf,
    resourcePath,
    scope.signal,
    undefined,
    scope.skipTextureUrls,
  );
  try {
    if (scope.signal?.aborted) throw new DOMException('Aborted', 'AbortError');
    if (!loader.parseAsync) throw new Error('Default GLTFLoader missing parseAsync');
    return await loader.parseAsync(buf, resourcePath);
  } finally {
    releasePrepared();
  }
};

const createWorldTemplateScope = (
  templates: AshfoxTemplateCache,
  delivery: AshfoxWorldLoadOptions['delivery'],
  scope: AshfoxGlbLoadOptions,
  hasCustomLoader: boolean,
): AshfoxTemplateCache => {
  if (!delivery) return templates;
  let load: ((url: string, sig?: AbortSignal) => Promise<ThreeGltf>) | undefined;
  if (delivery.canLoadGlb) {
    load = (url, sig) => delivery.loadGlb(url, { ...scope, signal: sig }) as Promise<ThreeGltf>;
  } else if (!hasCustomLoader) {
    const byUrl = new Map(
      delivery.inventory.files.map((f) => [
        stripUrlQueryHash(new URL(f.path, delivery.baseDirUrl).href),
        f.path,
      ]),
    );
    load = (url, sig) => {
      const relPath = byUrl.get(stripUrlQueryHash(new URL(url, delivery.baseDirUrl).href));
      if (!relPath) throw new Error(`GLB missing from delivery.json: ${url}`);
      return loadFromDeliveryBytes(delivery, relPath, url, { ...scope, signal: sig });
    };
  }
  const acquireOpts = load ? { ...scope, load } : scope;
  return {
    ...templates,
    acquire: (url) => templates.acquire(url, acquireOpts),
    instantiate: (url) => templates.instantiate(url, acquireOpts),
    invalidate: (url) => templates.invalidate(url, scope.skipTextureUrls),
  };
};

const releaseTerrainResources = (
  root: THREE.Group,
  terrainArrays: LoadedTerrainArraysLike | undefined,
): void => {
  const rootUd = root.userData as {
    __ashfoxArrCache?: Map<string, THREE.Texture>;
    __ashfoxSharedWorldMats?: Map<string, THREE.Material>;
  };
  disposeMap(rootUd.__ashfoxArrCache);
  disposeMap(rootUd.__ashfoxSharedWorldMats);
  terrainArrays?.dispose();
};

const bindTerrainArrays = (
  root: THREE.Group,
  terrainArrays: LoadedTerrainArraysLike | undefined,
): void => {
  if (!terrainArrays) return;
  registerExternalTerrainArrays(root, {
    base: terrainArrays.textures.base,
    mr: terrainArrays.textures.mr,
    normal: terrainArrays.textures.normal,
    cols: terrainArrays.descriptor.sourceCols,
    rows: terrainArrays.descriptor.sourceRows,
    layerCount: terrainArrays.descriptor.layerCount,
    tilePx: terrainArrays.descriptor.tilePx,
    layerMap: terrainArrays.descriptor.layerMap,
  });
};

const prepareWorldTerrainArrays = async (
  worldOpts: AshfoxWorldLoadOptions | undefined,
  fallbackRenderer: THREE.WebGLRenderer | undefined,
  signal: AbortSignal | undefined,
  rollback: (() => void)[],
): Promise<LoadedTerrainArraysLike | undefined> => {
  const renderer = worldOpts?.renderer ?? fallbackRenderer;
  const delivery = worldOpts?.delivery;
  if (!renderer || !delivery?.inventory.files.some((f) => f.path === WORLD_TERRAIN_ARRAYS_FILE)) {
    return undefined;
  }
  const loader = getTerrainArraysLoader();
  if (!loader) throw new Error('Terrain arrays adapter loader is not registered');
  const transcoder = worldOpts?.transcoder;
  const terrainArrays = await loader({
    renderer,
    delivery,
    ...(transcoder?.jsUrl ? { transcoderJsUrl: transcoder.jsUrl } : {}),
    ...(transcoder?.wasmUrl ? { transcoderWasmUrl: transcoder.wasmUrl } : {}),
    ...(transcoder?.maxWorkers !== undefined ? { maxWorkers: transcoder.maxWorkers } : {}),
    ...(signal ? { signal } : {}),
  });
  rollback.push(() => terrainArrays.dispose());
  return terrainArrays;
};

function createWorldHandle(
  ambience: Awaited<ReturnType<typeof createWorldAmbience>>,
  manifest: AshfoxWorldManifest,
  worldBaseUrl: string | undefined,
  templates: AshfoxTemplateCache,
  fetchFn: typeof fetch | undefined,
  scene: THREE.Scene,
  parent: THREE.Object3D,
  horizonTpl: AshfoxTemplate | undefined,
  canopyTpl: AshfoxTemplate | undefined,
  npcs: AshfoxWorldNpcKit | undefined,
  structureUrls: Readonly<Record<string, string>>,
  streamSidecars: boolean,
  worldOpts: AshfoxWorldLoadOptions & { readonly quality: LookQualityTier },
  runtimeRenderer: THREE.WebGLRenderer | undefined,
  runtimeCamera: THREE.Camera | undefined,
  terrainArrays: LoadedTerrainArraysLike | undefined,
  rollback: (() => void)[],
  releaseTemplates: () => void,
  onDispose: () => void,
): AshfoxWorldHandle {
  const root = new THREE.Group();
  root.name = `world_${manifest.id}`;
  bindTerrainArrays(root, terrainArrays);
  if (!(typeof manifest.size === 'number' && manifest.size > 0)) {
    throw new Error(`World manifest "${manifest.id}" missing positive size`);
  }
  const half = manifest.size * 0.5;
  root.userData.worldMeta = {
    size: manifest.size,
    ...(manifest.edge ? { edge: manifest.edge } : {}),
    heightMin: manifest.heightMin,
    heightMax: manifest.heightMax,
    playableBounds: manifest.playableBounds ?? {
      min: [-half, manifest.heightMin, -half],
      max: [half, manifest.heightMax, half],
    },
    ...(manifest.cameraSpawn ? { cameraSpawn: manifest.cameraSpawn } : {}),
    ...(manifest.atmosphere ? { atmosphere: manifest.atmosphere } : {}),
    ...(manifest.water ? { water: manifest.water } : {}),
    waterFlowSpeed: manifest.waterFlowSpeed,
    seaLevel: manifest.seaLevel,
    quality: worldOpts.quality,
    worldState: manifest.worldState,
  };
  let quality = worldOpts.quality;
  let activeCamera: ResolvedCamera | undefined;
  let attachedCamera = worldOpts?.camera ?? runtimeCamera;
  const particleBudget = createWorldParticleBudget(quality);
  const life = createWorldLifeController(root, manifest.worldState?.life, {
    npcs,
    quality,
    particleBudget,
  });
  rollback.push(() => life.dispose());
  prepareDynamicLifeWetExposure(life.group);
  const wetness = new WetnessController(DEFAULT_WETNESS_STATE);
  const horizon: THREE.Object3D = horizonTpl
    ? cloneAshfoxScene(horizonTpl.scene)
    : new THREE.Group();
  horizon.name = 'world_horizon';
  horizon.userData.ashfoxRole = 'horizon';
  let horizonIndexed = false;
  horizon.traverse((o) => {
    const m = o as THREE.Mesh;
    if (m.isMesh && m.geometry?.index) horizonIndexed = true;
  });
  const horizonTiles = horizonIndexed ? bindHorizonTiles(horizon, manifest) : null;
  if (horizonTiles) {
    rollback.push(() => horizonTiles.dispose());
    horizonTiles.refresh(new Set());
  }
  root.add(horizon);
  const canopy = canopyTpl ? cloneAshfoxScene(canopyTpl.scene) : undefined;
  if (canopy) {
    Object.assign(canopy, { name: 'world_canopy' });
    Object.assign(canopy.userData, { ashfoxRole: 'canopy_mist', ashfoxCastShadow: false });
    root.add(canopy);
  }
  const lighting = createWorldLighting(root, manifest.worldState, {
    quality,
    maxLights: worldOpts?.lighting?.maxLights,
    shadowLights: worldOpts?.lighting?.shadowLights,
  });
  rollback.push(() => lighting.dispose());
  const weatherVfx = createWorldWeatherController(root, {
    quality,
    wetness,
    particleBudget,
    worldState: manifest.worldState,
    heightRange: computeWeatherHeightRange(manifest),
  });
  rollback.push(() => weatherVfx.dispose());

  let atmosphere: AshfoxWorldAtmosphere | undefined;
  let producers: Phase2ProducerBundle | undefined;
  const sceneUd = scene.userData as {
    __ashfoxBeforeRender?: Array<(r: THREE.WebGLRenderer, s: THREE.Scene, c: THREE.Camera) => void>;
    __ashfoxPhase2Producers?: Phase2ProducerBundle;
  };
  const readGiBytes = async (relPath: string): Promise<Uint8Array | undefined> => {
    if (!fetchFn) return undefined;
    const res = await fetchFn(resolveRelUrl(relPath, worldBaseUrl), { signal: worldOpts.signal });
    if (!res.ok) return undefined;
    return new Uint8Array(await res.arrayBuffer());
  };
  const toGiChunkInput = (chunk: AshfoxWorldChunkHandle): Phase2VoxelGiChunkInput =>
    buildGiChunkInput(chunk, readGiBytes, worldBaseUrl, fetchFn, worldOpts.signal);
  const getResidentGiChunks = (): readonly Phase2VoxelGiChunkInput[] => {
    const out: Phase2VoxelGiChunkInput[] = [];
    for (const entry of streamer.loaded.values()) out.push(toGiChunkInput(entry.handle));
    return out;
  };
  const ensureProducers = (renderer?: THREE.WebGLRenderer): Phase2ProducerBundle => {
    if (!producers) {
      producers = createPhase2FrameController({
        root,
        renderer: renderer ?? initRenderer,
        tier: quality,
        getResidentChunks: getResidentGiChunks,
      });
      sceneUd.__ashfoxPhase2Producers = producers;
    }
    return producers;
  };
  const water = createWaterSurfaceRegistry({
    seaLevel: manifest.seaLevel,
    waterBodies: manifest.water,
    worldFlowSpeed: manifest.waterFlowSpeed,
    quality,
    gridBounds: { minX: -half, minZ: -half, maxX: half, maxZ: half },
    onShoreGridChange: (hasWater) =>
      atmosphere?.setShoreGrid(hasWater ? water.underwater.getWaterGrid() : null),
  });
  rollback.push(() => water.dispose(scene));
  const dynamicEntities = new Set<THREE.Object3D>();
  const floraTimeUniform = new WorldFrameClock();
  const floraSunDirUniform = {
    value: new THREE.Vector3(0.45, 0.78, -0.42).normalize(),
  };
  const floraClones = new Map<THREE.Material, THREE.Material>();

  const activeWorldState = (): AshfoxWorldStateMeta | undefined =>
    (root.userData.worldMeta as { worldState?: AshfoxWorldStateMeta } | undefined)?.worldState ??
    manifest.worldState;
  const activeWeatherPresets = () => activeWorldState()?.weatherPresets ?? [];
  let activeTime = activeWorldState()?.defaultStage ?? '';
  let activeProfile = activeWeatherPresets()[0];
  const floraEnvironment = {
    windSpeed: activeProfile?.windSpeed ?? 0,
    sunColor: { value: new THREE.Color(1, 1, 1) },
    alphaToCoverage: false,
  };
  const sunElevation = {
    value: activeTime === 'night' ? 0 : floraSunDirUniform.value.y,
  };
  const windVec = {
    x: floraEnvironment.windSpeed * WEATHER_TUNING.windDirX,
    z: floraEnvironment.windSpeed * WEATHER_TUNING.windDirZ,
  };
  let disposed = false;
  let stillLodHeld = false;
  const areaLightScratch: Phase2AreaLightInput[] = [];
  const syncRayState = (): void =>
    syncWorldRayState(producers, manifest, lighting, water.meshes, areaLightScratch, atmosphere);
  const syncWaterAtmo = (wetOnly = false): void => {
    const wet = wetness.getState();
    water.syncWetness(wet.rainIntensity, wet.surfaceWetness, wetness.getRippleTime());
    syncRayState();
    if (wetOnly || !atmosphere) return;
    floraSunDirUniform.value.copy(atmosphere.getSunDirection());
    sunElevation.value = activeTime === 'night' ? 0 : floraSunDirUniform.value.y;
    floraEnvironment.sunColor.value.copy(atmosphere.getSunColor());
    water.syncEnv(atmosphere.getWaterEnv());
  };
  let initRenderer = worldOpts?.renderer ?? runtimeRenderer;
  const attachAtmosphere = (
    renderer?: THREE.WebGLRenderer,
    camera?: THREE.Camera,
    atmosphereEnabled = true,
  ): AshfoxWorldAtmosphere => {
    if (renderer) initRenderer = renderer;
    if (camera) attachedCamera = camera;
    if (activeCamera) applyWorldLens(attachedCamera, activeCamera);
    ensureProducers(renderer);
    if (!atmosphere) {
      atmosphere = createAshfoxWorldAtmosphere(scene, renderer, {
        quality,
        wetnessController: wetness,
      });
      atmosphere.attach(root, camera);
      atmosphere.setEnabled(atmosphereEnabled);
      atmosphere.setShoreGrid(water.meshes.size > 0 ? water.underwater.getWaterGrid() : null);
      for (const entity of dynamicEntities) {
        prepareDynamicEntityWetExposure(entity);
        atmosphere.prepareRoot(entity);
      }
      const st = activeWorldState()?.timeStages.find((s) => s.stage === activeTime);
      const mult = effectiveFogMult(attachedCamera);
      appliedFogMult = mult;
      if (st && (activeTime !== activeWorldState()?.defaultStage || mult !== 1)) {
        atmosphere.setStage(st, { weatherMultiplier: mult, bake: true });
      }
    }
    syncWaterAtmo();
    return atmosphere;
  };
  const beforeRenderHook = (r: THREE.WebGLRenderer, s: THREE.Scene, c: THREE.Camera): void => {
    if (disposed) return;
    lighting.renderPointShadows(r, s, c);
    water.updateUnderwater(s, c, true);
  };

  const cameraWorldPosition = new THREE.Vector3();
  const wetQueryPosition = new THREE.Vector3();
  let appliedFogMult = activeProfile?.fogMultiplier ?? 1;
  const effectiveFogMult = (cam?: THREE.Camera, camPos?: THREE.Vector3): number => {
    const mult = activeProfile?.fogMultiplier ?? 1;
    if (mult === 1 || !cam) return mult;
    const pos = camPos ?? resolveCameraWorldPosition(cam, cameraWorldPosition);
    return handle.queryWetExposureAt(pos.x, pos.y, pos.z) <= 0 ? 1 : mult;
  };
  const applyAtmo = (bake = false, cam?: THREE.Camera, camPos?: THREE.Vector3): void => {
    const st = activeWorldState()?.timeStages.find((s) => s.stage === activeTime);
    if (!st) return;
    const mult = effectiveFogMult(cam ?? attachedCamera, camPos);
    appliedFogMult = mult;
    const density = st.fogDensity * mult;
    if (atmosphere) {
      atmosphere.setStage(st, { weatherMultiplier: mult, bake });
      syncWaterAtmo();
      return;
    }
    if (scene.fog instanceof THREE.FogExp2) {
      scene.fog.color.set(st.fogColor);
      scene.fog.density = density;
    } else {
      scene.fog = new THREE.FogExp2(st.fogColor, density);
    }
  };

  let hasLoadedChunks = false;
  const streamer = createWorldStreamer({
    manifest,
    worldBaseUrl,
    templates,
    fetchFn,
    signal: worldOpts.signal,
    now: worldOpts.now,
    scene,
    root,
    waterMeshes: water.meshes,
    floraTimeUniform,
    floraSunDirUniform,
    floraClones,
    floraEnvironment,
    sunElevation,
    streamSidecars,
    getRenderer: () => initRenderer,
    getAtmosphere: () => atmosphere,
    adoptExportedConfig: water.adoptExportedConfig,
    onCommitBatch: (loadedKeys) => {
      hasLoadedChunks = loadedKeys.size > 0;
      water.syncBinding();
      syncWaterAtmo();
      horizonTiles?.refresh(loadedKeys);
      weatherVfx.markOcclusionDirty();
    },
    onChunkCommit: (chunk) => {
      producers?.onChunkCommit(toGiChunkInput(chunk));
    },
    onChunkUnload: (_cx, _cz, key) => {
      producers?.onChunkUnload(key);
    },
    isDisposed: () => disposed,
    bindWindowMaterials: lighting.bindWindows,
    get quality() {
      return quality;
    },
  });
  const interiors = createInteriorResidencyController({
    manifest,
    structureUrls,
    templates,
    root,
    sunElevation,
    getRenderer: () => initRenderer,
    getAtmosphere: () => atmosphere,
    getQuality: () => quality,
    isDisposed: () => disposed,
  });
  const updateWater = (dt: number): void => {
    if (disposed || !(dt > 0)) return;
    water.advanceTime(dt);
    floraTimeUniform.advance(dt);
  };

  const syncFrameVisuals = (dt: number, camera: THREE.Camera | undefined, still: boolean): void => {
    if (activeCamera) applyWorldLens(camera, activeCamera);
    updateWater(dt);
    water.updateUnderwater(scene, camera, false, still, dt > 0);
    if (camera) {
      const camPos = resolveCameraWorldPosition(camera, cameraWorldPosition);
      interiors.update(camera, still);
      if (effectiveFogMult(camera, camPos) !== appliedFogMult) applyAtmo(false, camera, camPos);
      const subFactor = hasLoadedChunks
        ? computeSubterraneanCameraFactor(
            streamer.chunkAt(camPos.x, camPos.z),
            manifest,
            camPos.x,
            camPos.y,
            camPos.z,
          )
        : 0;
      atmosphere?.setSubterraneanFactor(subFactor);
      water.setSubterraneanFactor(subFactor);
    }
    if (!still) wetness.update(dt);
    if (atmosphere?.isActive()) {
      if (still && camera) atmosphere.updateStill(camera);
      else atmosphere.update(camera, dt);
    } else {
      atmosphere?.syncWetness();
      lighting.update(camera, still ? 0 : dt);
    }
    weatherVfx.update(
      dt,
      activeTime,
      windVec,
      camera,
      atmosphere?.getSkyColor(),
      activeProfile?.precipKind,
    );
    life.update(
      dt,
      activeTime,
      windVec,
      camera?.position,
      camera,
      atmosphere?.getSkyColor(),
      activeProfile?.preset ?? '',
    );
    syncWaterAtmo(!still);
    const wetState = wetness.getState();
    if (!still && ambience) {
      let maxWind = 1;
      for (const w of activeWeatherPresets()) if (w.windSpeed > maxWind) maxWind = w.windSpeed;
      ambience.update(
        camera ?? worldOpts?.camera ?? runtimeCamera,
        activeTime,
        wetState.rainIntensity,
        floraEnvironment.windSpeed / maxWind,
      );
    }
    if (wetState.surfaceWetness > 0 || wetState.rainIntensity > 0) {
      syncDynamicLifeWetExposure(life.group, handle.queryWetExposureAt);
    }
    for (const entity of dynamicEntities) {
      syncDynamicEntityWetExposure(entity, handle.queryWetExposureAt);
    }
  };
  const handle: AshfoxWorldHandle = {
    id: manifest.id,
    manifest,
    root,
    horizon,
    ...(canopy && { canopy }),
    get activeTimeStage() {
      return activeTime;
    },
    get activeWeather() {
      return activeProfile?.preset ?? '';
    },
    get atmosphere() {
      return atmosphere;
    },
    get weather() {
      return weatherVfx;
    },
    get producers() {
      return producers;
    },
    loadChunk: (cx, cz) => loadWorldChunk(streamer, interiors, cx, cz),
    unloadChunk: (cx, cz) => unloadWorldChunk(streamer, interiors, cx, cz),
    streamAround: async (c, r) =>
      (await Promise.all([streamer.streamAround(c, r), interiors.streamAt(c)]))[0],
    getLoadedChunks: () => [...streamer.loaded.values()].map((e) => e.handle),
    setCamera(intent) {
      if (disposed) return;
      (setWorldCamera(root, intent, attachedCamera), (activeCamera = intent));
    },
    setQuality(tier) {
      if (disposed || quality === tier) return;
      quality = readWorldQuality(tier);
      (root.userData.worldMeta as { quality?: LookQualityTier }).quality = quality;
      if (attachedCamera) setWorldLodAutoUpdate(root, !stillLodHeld, attachedCamera, true);
      weatherVfx.setQuality(quality);
      lighting.setQuality(quality, scene);
      updateWorldPomQuality(root, quality);
      ambience?.setQuality(quality);
      const attached = atmosphere?.isAttached();
      const atmosphereEnabled = atmosphere?.isActive();
      atmosphere?.dispose();
      atmosphere = undefined;
      producers?.setTier(quality);
      water.setQuality(quality);
      if (attached) attachAtmosphere(initRenderer, attachedCamera, atmosphereEnabled);
    },
    setTimeStage(stage) {
      const hit = activeWorldState()?.timeStages.find((s) => s.stage === stage);
      if (!hit || activeTime === stage) return hit;
      activeTime = stage;
      sunElevation.value = stage === 'night' ? 0 : floraSunDirUniform.value.y;
      lighting.setStage(stage);
      applyAtmo(true);
      return hit;
    },
    setWeather(preset) {
      const hit = activeWeatherPresets().find((w) => w.preset === preset);
      if (!hit) return undefined;
      activeProfile = hit;
      weatherVfx.setProfile(hit);
      floraEnvironment.windSpeed = hit.windSpeed;
      windVec.x = hit.windSpeed * WEATHER_TUNING.windDirX;
      windVec.z = hit.windSpeed * WEATHER_TUNING.windDirZ;
      atmosphere?.syncWetness();
      applyAtmo();
      syncWaterAtmo(true);
      return hit;
    },
    setWetness(partial) {
      const next = wetness.setWetness(partial);
      atmosphere?.syncWetness();
      syncWaterAtmo(true);
      return next;
    },
    getWetness: () => wetness.getState(),
    queryWetExposureAt(wx, wy, wz) {
      const pos = root.worldToLocal(wetQueryPosition.set(wx, wy, wz));
      return streamer.queryWetExposure(pos.x, pos.y, pos.z);
    },
    bindDynamicEntity(entityRoot) {
      if (disposed) throw new Error('Owning world is disposed');
      if (ENTITY_WORLD_OWNERS.has(entityRoot))
        throw new Error('Entity already has an owning world');
      ENTITY_WORLD_OWNERS.set(entityRoot, handle);
      const detachEntity = (): void => {
        dynamicEntities.delete(entityRoot);
        if (ENTITY_WORLD_OWNERS.get(entityRoot) === handle) ENTITY_WORLD_OWNERS.delete(entityRoot);
        atmosphere?.releaseRoot(entityRoot);
      };
      try {
        prepareDynamicEntityWetExposure(entityRoot);
        dynamicEntities.add(entityRoot);
        atmosphere?.prepareRoot(entityRoot);
        syncDynamicEntityWetExposure(entityRoot, handle.queryWetExposureAt);
      } catch (err) {
        detachEntity();
        throw err;
      }
      let unbound = false;
      return () => {
        if (unbound) return;
        unbound = true;
        detachEntity();
      };
    },
    getActiveNightLights: () =>
      activeTime === 'night' ? (activeWorldState()?.nightLights ?? []) : [],
    getActiveSubterraneanLights: () => activeWorldState()?.subterraneanLights ?? [],
    setWaterMaterial: water.setCustomMaterial,
    updateWater,
    updateFlora: (dt) => {
      if (!disposed && dt > 0) floraTimeUniform.advance(dt);
    },
    attachAtmosphere: (renderer, camera) => attachAtmosphere(renderer, camera),
    render: (camera) => {
      if (activeCamera) applyWorldLens(camera, activeCamera);
      if (initRenderer && !disposed) {
        beforeRenderHook(initRenderer, scene, camera);
        if (producers && !producers.isDisposed()) {
          syncRayState();
          producers.syncGi(scene);
          producers.syncSun(initRenderer, scene, null);
        }
      }
      return false;
    },
    update(dt, camera) {
      if (disposed) return;
      if (stillLodHeld) {
        stillLodHeld = false;
        setWorldLodAutoUpdate(root, true);
      }
      syncFrameVisuals(dt, camera, false);
    },
    updateStill(camera, time = 1) {
      if (disposed) return;
      stillLodHeld = true;
      setWorldLodAutoUpdate(root, false, camera, true);
      water.time.value = 0;
      floraTimeUniform.value = 0;
      life.reset();
      weatherVfx.reset();
      lighting.reset();
      syncFrameVisuals(time, camera, true);
    },
    findPath: (fromPt, toPt) => findWorldPathMultiLayer(manifest.navGraph, fromPt, toPt),
    heightAt: (wx, wz, refY) =>
      queryChunkHeightAt(streamer.chunkAt(wx, wz), manifest, wx, wz, refY),
    sampleVerticalSpanAt: (wx, wz, refY) =>
      sampleSubVerticalSpanAt(streamer.chunkAt(wx, wz), manifest, wx, wz, refY),
    isWalkableAt: (wx, wz, refY) =>
      queryChunkWalkableAt(streamer.chunkAt(wx, wz), manifest, wx, wz, refY),
    zonesAt: (wx, wz) =>
      (manifest.zones ?? []).filter(
        (z) =>
          wx >= z.bounds.minX && wx <= z.bounds.maxX && wz >= z.bounds.minZ && wz <= z.bounds.maxZ,
      ),
    rollEncounter: (zoneName, seed, timeOfDay = 'any') =>
      rollWorldEncounterFromManifest(manifest, zoneName, seed, timeOfDay),
    dispose() {
      if (disposed) return;
      disposed = true;
      ambience?.dispose();
      interiors.dispose();
      streamer.dispose();
      lighting.dispose();
      weatherVfx.dispose();
      life.dispose();
      const hooks = (scene.userData as { __ashfoxBeforeRender?: Array<unknown> })
        .__ashfoxBeforeRender;
      if (hooks) {
        const idx = hooks.indexOf(beforeRenderHook);
        if (idx >= 0) hooks.splice(idx, 1);
      }
      if (producers && sceneUd.__ashfoxPhase2Producers === producers) {
        delete sceneUd.__ashfoxPhase2Producers;
      }
      producers?.dispose();
      producers = undefined;
      water.dispose(scene);
      releaseTerrainResources(root, terrainArrays);
      for (const entity of dynamicEntities) ENTITY_WORLD_OWNERS.delete(entity);
      dynamicEntities.clear();
      atmosphere?.dispose();
      atmosphere = undefined;
      disposeMap(floraClones);
      releaseFloraDepthMaterials(floraTimeUniform);
      horizon.removeFromParent();
      horizonTiles?.dispose();
      canopy?.removeFromParent();
      releaseTemplates();
      root.removeFromParent();
      onDispose();
    },
  };
  // The completed handle now owns teardown, including failure during scene attachment.
  weatherVfx.setOcclusionQuery((wx, wz) => {
    const roofY = streamer.queryOccluderTop(wx, wz);
    const groundY = handle.heightAt(wx, wz);
    if (groundY === undefined) return roofY;
    return roofY > groundY ? roofY : groundY;
  });
  rollback.length = 0;
  try {
    parent.add(root);
    lighting.attachPointShadows(scene);
    bindWorldRootPom(root, root, { quality, sunElevation });
    bindChunkWaterMeshes(horizon, water.meshes, null, water.adoptExportedConfig);
    water.syncBinding();
    (sceneUd.__ashfoxBeforeRender ??= []).push(beforeRenderHook);
    if (initRenderer) ensureProducers(initRenderer);
    if (worldOpts?.enableAtmosphere ?? Boolean(initRenderer)) {
      handle.attachAtmosphere(initRenderer, worldOpts?.camera ?? runtimeCamera);
    }
    return handle;
  } catch (err) {
    handle.dispose();
    throw err;
  }
}

const skipUrlsOf = (
  delivery: AshfoxWorldLoadOptions['delivery'],
  terrainArrays: LoadedTerrainArraysLike | undefined,
): readonly string[] | undefined =>
  delivery && terrainArrays
    ? terrainArrays.descriptor.slots.map((s) => new URL(s.sourcePath, delivery.baseDirUrl).href)
    : undefined;

export function createWorldLoader(
  pool: AmbiencePool | undefined,
  opts: {
    readonly scene: THREE.Scene;
    readonly manifest?: AshfoxManifest;
    readonly manifestUrl?: string;
    readonly renderer?: THREE.WebGLRenderer;
    readonly camera?: THREE.Camera;
    readonly quality?: LookQualityTier;
    readonly loader?: AshfoxGltfLoaderLike;
  },
  getManifest: () => Promise<AshfoxManifest>,
  templates: AshfoxTemplateCache,
  fetchFn: typeof fetch | undefined,
  worlds: Set<AshfoxWorldHandle>,
  isDisposed: () => boolean,
) {
  return async (
    idOrUrl: string,
    worldOpts?: AshfoxWorldLoadOptions,
  ): Promise<AshfoxWorldHandle> => {
    if (isDisposed()) throw new Error('Ashfox runtime disposed');
    const { quality: initial = 'balanced' } = opts;
    const { quality: requested = initial } = worldOpts ?? {};
    const quality = readWorldQuality(requested);
    let worldUrl: string | undefined = worldOpts?.manifest ? undefined : idOrUrl;
    if (!worldOpts?.manifest) {
      const manifest = opts.manifest || opts.manifestUrl ? await getManifest() : null;
      if (manifest) {
        const base = manifest.baseUrl ?? opts.manifestUrl;
        const entry = manifest.assets.find(
          (a) => a.kind === 'world' && (a.id === idOrUrl || a.id === `world.${idOrUrl}`),
        );
        if (entry?.meta) worldUrl = resolveRelUrl(entry.meta, base);
      }
    }
    const signal = worldOpts?.signal;
    const checkAborted = (): void => {
      if (signal?.aborted) throw new DOMException('Aborted', 'AbortError');
    };
    checkAborted();
    const scopedFetch: typeof fetch | undefined =
      fetchFn && signal ? (input, init) => fetchFn(input, { ...init, signal }) : fetchFn;
    let rawManifest: unknown = worldOpts?.manifest;
    if (!rawManifest) {
      if (!worldUrl || !scopedFetch)
        throw new Error('Missing fetchFn or worldManifest to load world');
      const res = await scopedFetch(worldUrl);
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      rawManifest = await res.json();
    }
    checkAborted();
    // Sections beyond the wire envelope are typed by the SDK view, not re-validated here.
    const worldManifest = readWorldManifest(rawManifest) as AshfoxWorldManifest;
    let npcs: AshfoxWorldNpcKit | undefined;
    const acquired: [string, AshfoxTemplate][] = [];
    let released = false;
    let worldTemplates = templates;
    const releaseTemplate = (url: string, tpl: AshfoxTemplate): void => {
      worldTemplates.release(tpl);
      worldTemplates.invalidate(url);
    };
    const releaseTemplates = (): void => {
      if (released) return;
      released = true;
      npcs?.release();
      for (const [url, tpl] of acquired) releaseTemplate(url, tpl);
      acquired.length = 0;
    };
    const acquireTracked = async (rel: string | undefined): Promise<AshfoxTemplate | undefined> => {
      if (!rel) return undefined;
      const url = resolveRelUrl(rel, worldUrl);
      const tpl = await worldTemplates.acquire(url);
      if (released) {
        releaseTemplate(url, tpl);
        return undefined;
      }
      acquired.push([url, tpl]);
      checkAborted();
      return tpl;
    };
    let handle: AshfoxWorldHandle | undefined;
    const rollback: (() => void)[] = [];
    try {
      const terrainArrays = await prepareWorldTerrainArrays(
        worldOpts,
        opts.renderer,
        signal,
        rollback,
      );
      checkAborted();
      worldTemplates = createWorldTemplateScope(
        templates,
        worldOpts?.delivery,
        { signal, skipTextureUrls: skipUrlsOf(worldOpts?.delivery, terrainArrays) },
        Boolean(opts.loader),
      );
      const horizonTpl = await acquireTracked(worldManifest.horizonFile);
      const canopyTpl = await acquireTracked(worldManifest.canopyFile);
      const structureUrls = collectPlacedStructureUrls(
        worldManifest,
        worldOpts?.structures,
        worldUrl,
      );
      const npcIds = worldModelBindings(worldManifest.worldState?.life);
      if (npcIds.length > 0) {
        if (!scopedFetch) throw new Error('Missing fetchFn to load world NPC sidecars');
        npcs = await loadWorldNpcKit(npcIds, {
          resolve: (path) => resolveRelUrl(path, worldUrl),
          fetchFn: scopedFetch,
          acquire: (url) => worldTemplates.acquire(url),
          release: (template, url) => releaseTemplate(url, template),
        });
      }
      checkAborted();
      const ambience = await createWorldAmbience(pool, worldManifest.ambience, quality);
      if (ambience) rollback.push(ambience.dispose);
      checkAborted();
      if (isDisposed()) throw new Error('Ashfox runtime disposed');
      handle = createWorldHandle(
        ambience,
        worldManifest,
        worldUrl,
        worldTemplates,
        scopedFetch,
        opts.scene,
        worldOpts?.parent ?? opts.scene,
        horizonTpl,
        canopyTpl,
        npcs,
        structureUrls,
        worldOpts?.streamSidecars !== false,
        { ...worldOpts, quality },
        opts.renderer,
        opts.camera,
        terrainArrays,
        rollback,
        releaseTemplates,
        () => {
          if (handle) worlds.delete(handle);
        },
      );
      worlds.add(handle);
      return handle;
    } catch (err) {
      for (const dispose of rollback.reverse()) dispose();
      releaseTemplates();
      throw err;
    }
  };
}
