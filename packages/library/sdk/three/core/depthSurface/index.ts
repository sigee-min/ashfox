/**
 * Zero-alloc-per-frame pre-water linear color + depth snapshot pool,
 * dual-variant depth-writing POM selector, and SSR handoff binder
 * for Three.js WebGL2 (Look P2-C).
 *
 * Allocates one RGBA16F + UnsignedInt depth render target, resizes only
 * when viewport dimensions change, guarantees zero read/write feedback by
 * hiding water meshes during the snapshot pass, selects per draw between
 * pre-warmed near-field (gl_FragDepth) and far-field (early-Z, zero
 * gl_FragDepth) terrain variants, and disposes cleanly.
 */
import * as THREE from 'three';
import { DEPTH_SURFACE_TUNING, shouldUseDepthWritePom } from '../../../spec/depthSurface';
import { setSharedPomProjScale } from '../atlasPom';

export interface WaterSnapshotStats {
  readonly width: number;
  readonly height: number;
  readonly allocations: number;
  readonly captures: number;
  readonly estimatedBytes: number;
  readonly disposed: boolean;
}

export interface WaterSsrHandoff {
  readonly texture: THREE.Texture | null;
  readonly weight?: number;
}

interface PomCsmLike {
  readonly shaders: Map<THREE.Material, THREE.WebGLProgramParametersWithUniforms | null>;
}

interface PomDepthUserData {
  ashfoxTerrainArray?: {
    readonly pomDepthM?: readonly number[];
    readonly rects?: unknown;
  };
  pomDepthM?: number;
  __ashfoxCsm?: PomCsmLike | null;
  __ashfoxPomFarVariant?: boolean;
}

interface PomTileEntry {
  readonly minX: number;
  readonly minY: number;
  readonly minZ: number;
  readonly maxX: number;
  readonly maxY: number;
  readonly maxZ: number;
  readonly indices: Uint16Array | Uint32Array;
}

interface PomTilePartition {
  readonly tiles: readonly PomTileEntry[];
  readonly nearFlags: Uint8Array;
  hasPacked: boolean;
}

interface PomDepthPair {
  readonly nearMat: THREE.Material;
  readonly farMat: THREE.Material;
  readonly nearFarTuple: [THREE.Material, THREE.Material];
  readonly nearCompile: THREE.Material['onBeforeCompile'];
  readonly maxReliefDepthM: number;
}

interface ScenePomHook {
  readonly original: THREE.Scene['onBeforeRender'];
  readonly hook: THREE.Scene['onBeforeRender'];
}

const POM_DEPTH_STEPS_RE = /#define\s+ASHFOX_POM_STEPS\s+\d+/gu;
const POM_SHADOW_STEPS_RE = /#define\s+ASHFOX_POM_SHADOW_STEPS\s+\d+/gu;
const POM_DEPTH_WRITE_RE = /#define\s+ASHFOX_POM_DEPTH_WRITE\s+\d+/gu;
const POM_FRAG_DEPTH_BLOCK_RE =
  /\/\/ @ashfox:frag-depth-start[\s\S]*?\/\/ @ashfox:frag-depth-end\n?/gu;

const POM_TILE_SIZE_M = 2;
const POM_TILE_SPLIT_MIN_SPAN_M = 16;

const pomPairByNear = new WeakMap<THREE.Material, PomDepthPair | null>();
const pomPairByAny = new WeakMap<THREE.Material, PomDepthPair>();
const pomTilesByGeo = new WeakMap<THREE.BufferGeometry, PomTilePartition | null>();
const pomCompiledByRenderer = new WeakMap<THREE.WebGLRenderer, WeakSet<THREE.Material>>();
const pomSceneHooks = new WeakMap<THREE.Scene, ScenePomHook>();
const pomRestores: Array<{ mesh: THREE.Mesh; mat: THREE.Material }> = [];

const scratchBox = new THREE.Box3();
const scratchPoint = new THREE.Vector3();
const scratchRes = new THREE.Vector2();
const scratchTileBox = new THREE.Box3();
let isPrewarmingPomVariants = false;

function stripPomFragDepthForFar(fragmentShader: string): string {
  return fragmentShader
    .replace(POM_DEPTH_STEPS_RE, '#define ASHFOX_POM_STEPS 0')
    .replace(POM_SHADOW_STEPS_RE, '#define ASHFOX_POM_SHADOW_STEPS 0')
    .replace(POM_DEPTH_WRITE_RE, '#define ASHFOX_POM_DEPTH_WRITE 0')
    .replace(POM_FRAG_DEPTH_BLOCK_RE, '');
}

function readMaxReliefDepthM(mat: THREE.Material): number {
  const ud = mat.userData as PomDepthUserData | undefined;
  if (!ud || ud.__ashfoxPomFarVariant) return 0;
  const key = mat.customProgramCacheKey?.() ?? '';
  if (!key.includes('|pom:')) return 0;
  const depths = ud.ashfoxTerrainArray?.pomDepthM;
  if (Array.isArray(depths) && depths.length > 0) {
    let maxD = 0;
    for (let i = 0; i < depths.length; i += 1) {
      const d = depths[i];
      if (typeof d === 'number' && Number.isFinite(d) && d > maxD) maxD = d;
    }
    return maxD;
  }
  const single = ud.pomDepthM;
  return typeof single === 'number' && Number.isFinite(single) && single > 0 ? single : 0;
}

function buildCleanUserData(src: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const key of Object.keys(src)) {
    if (!key.startsWith('__ashfox')) out[key] = src[key];
  }
  return out;
}

function getOrCreatePomDepthPair(mat: THREE.Material): PomDepthPair | null {
  const existing = pomPairByAny.get(mat);
  if (existing) {
    if (existing.nearMat.onBeforeCompile === existing.nearCompile) return existing;
    pomPairByAny.delete(existing.nearMat);
    pomPairByAny.delete(existing.farMat);
    pomPairByNear.delete(existing.nearMat);
    const oldCsm = (existing.nearMat.userData as PomDepthUserData | undefined)?.__ashfoxCsm;
    oldCsm?.shaders.delete(existing.farMat);
    existing.farMat.dispose();
  }
  const cached = pomPairByNear.get(mat);
  if (cached === null) return null;
  if (cached && cached.nearMat.onBeforeCompile === cached.nearCompile) return cached;

  const maxReliefDepthM = readMaxReliefDepthM(mat);
  if (maxReliefDepthM <= 0) {
    pomPairByNear.set(mat, null);
    return null;
  }

  const origUd = mat.userData as Record<string, unknown>;
  const csm = (origUd as PomDepthUserData).__ashfoxCsm ?? null;
  const cleanUd = buildCleanUserData(origUd);
  let farMat: THREE.Material;
  mat.userData = {};
  try {
    farMat = mat.clone();
  } finally {
    mat.userData = origUd;
  }
  farMat.userData = { ...cleanUd, __ashfoxPomFarVariant: true };
  if (mat.defines) farMat.defines = { ...mat.defines };

  const nearCompile = mat.onBeforeCompile;
  const nearCacheKey = mat.customProgramCacheKey;
  farMat.customProgramCacheKey = () => `${nearCacheKey.call(mat)}|pomFar`;
  farMat.onBeforeCompile = function (shader, renderer) {
    const prevNearShader = csm?.shaders.get(mat);
    nearCompile.call(mat, shader, renderer);
    if (csm) {
      if (prevNearShader !== undefined) csm.shaders.set(mat, prevNearShader);
      else csm.shaders.delete(mat);
      csm.shaders.set(farMat, shader);
    }
    shader.fragmentShader = stripPomFragDepthForFar(shader.fragmentShader);
  };
  const onNearDispose = (): void => {
    mat.removeEventListener('dispose', onNearDispose);
    pomPairByNear.delete(mat);
    pomPairByAny.delete(mat);
    pomPairByAny.delete(farMat);
    csm?.shaders.delete(farMat);
    farMat.dispose();
  };
  mat.addEventListener('dispose', onNearDispose);

  const pair: PomDepthPair = {
    nearMat: mat,
    farMat,
    nearFarTuple: [mat, farMat],
    nearCompile,
    maxReliefDepthM,
  };
  pomPairByNear.set(mat, pair);
  pomPairByAny.set(mat, pair);
  pomPairByAny.set(farMat, pair);
  return pair;
}

function nearestMeshDistanceM(mesh: THREE.Mesh, cameraPos: THREE.Vector3): number {
  if (mesh instanceof THREE.InstancedMesh) return 0;
  const geo = mesh.geometry;
  if (!geo) return 0;
  if (!geo.boundingBox) geo.computeBoundingBox();
  if (!geo.boundingBox) return 0;
  scratchBox.copy(geo.boundingBox).applyMatrix4(mesh.matrixWorld);
  return scratchBox.clampPoint(cameraPos, scratchPoint).distanceTo(cameraPos);
}

function markCompiledSet(renderer: THREE.WebGLRenderer): WeakSet<THREE.Material> {
  let set = pomCompiledByRenderer.get(renderer);
  if (!set) {
    set = new WeakSet<THREE.Material>();
    pomCompiledByRenderer.set(renderer, set);
  }
  return set;
}

function syncFarMaterialDynamicProps(nearMat: THREE.Material, farMat: THREE.Material): void {
  const src = nearMat as THREE.MeshStandardMaterial;
  const dst = farMat as THREE.MeshStandardMaterial;
  if (src.isMeshStandardMaterial && dst.isMeshStandardMaterial) {
    dst.emissive.copy(src.emissive);
    dst.emissiveIntensity = src.emissiveIntensity;
  }
}

function addProbeMesh(group: THREE.Group, mesh: THREE.Mesh, mat: THREE.Material): void {
  const probe =
    mesh instanceof THREE.InstancedMesh
      ? new THREE.InstancedMesh(mesh.geometry, mat, mesh.count)
      : new THREE.Mesh(mesh.geometry, mat);
  probe.frustumCulled = false;
  probe.castShadow = mesh.castShadow;
  probe.receiveShadow = mesh.receiveShadow;
  probe.layers.mask = mesh.layers.mask;
  group.add(probe);
}

function getOrBuildPomTiles(mesh: THREE.Mesh): PomTilePartition | null {
  if (mesh instanceof THREE.InstancedMesh) return null;
  const geo = mesh.geometry;
  if (!geo) return null;
  const cached = pomTilesByGeo.get(geo);
  if (cached !== undefined) return cached;
  const index = geo.index;
  const pos = geo.attributes.position;
  if (!index || !pos || geo.groups.length > 0 || index.count < 3) {
    pomTilesByGeo.set(geo, null);
    return null;
  }
  if (!geo.boundingBox) geo.computeBoundingBox();
  const bb = geo.boundingBox;
  if (!bb) {
    pomTilesByGeo.set(geo, null);
    return null;
  }
  scratchBox.copy(bb).applyMatrix4(mesh.matrixWorld);
  const worldSpanX = scratchBox.max.x - scratchBox.min.x;
  const worldSpanZ = scratchBox.max.z - scratchBox.min.z;
  if (Math.max(worldSpanX, worldSpanZ) <= POM_TILE_SPLIT_MIN_SPAN_M) {
    pomTilesByGeo.set(geo, null);
    return null;
  }
  const localSpanX = Math.max(bb.max.x - bb.min.x, 1e-6);
  const localSpanZ = Math.max(bb.max.z - bb.min.z, 1e-6);
  const stepLocalX = (POM_TILE_SIZE_M / Math.max(worldSpanX, 1e-6)) * localSpanX;
  const stepLocalZ = (POM_TILE_SIZE_M / Math.max(worldSpanZ, 1e-6)) * localSpanZ;

  const buckets = new Map<number, number[]>();
  const triCount = Math.floor(index.count / 3);
  const srcArr = index.array;
  const baseX = bb.min.x;
  const baseZ = bb.min.z;
  for (let t = 0; t < triCount; t += 1) {
    const i0 = srcArr[t * 3]!;
    const i1 = srcArr[t * 3 + 1]!;
    const i2 = srcArr[t * 3 + 2]!;
    const cx = (pos.getX(i0) + pos.getX(i1) + pos.getX(i2)) / 3;
    const cz = (pos.getZ(i0) + pos.getZ(i1) + pos.getZ(i2)) / 3;
    const gx = Math.floor((cx - baseX) / stepLocalX);
    const gz = Math.floor((cz - baseZ) / stepLocalZ);
    const key = gx * 4096 + gz;
    let list = buckets.get(key);
    if (!list) {
      list = [];
      buckets.set(key, list);
    }
    list.push(i0, i1, i2);
  }
  if (buckets.size <= 1) {
    pomTilesByGeo.set(geo, null);
    return null;
  }

  const isU32 = srcArr instanceof Uint32Array;
  const tiles: PomTileEntry[] = [];
  for (const list of buckets.values()) {
    let minX = Infinity;
    let minY = Infinity;
    let minZ = Infinity;
    let maxX = -Infinity;
    let maxY = -Infinity;
    let maxZ = -Infinity;
    const indices = isU32 ? new Uint32Array(list) : new Uint16Array(list);
    for (let i = 0; i < list.length; i += 1) {
      const vi = list[i]!;
      const vx = pos.getX(vi);
      const vy = pos.getY(vi);
      const vz = pos.getZ(vi);
      if (vx < minX) minX = vx;
      if (vy < minY) minY = vy;
      if (vz < minZ) minZ = vz;
      if (vx > maxX) maxX = vx;
      if (vy > maxY) maxY = vy;
      if (vz > maxZ) maxZ = vz;
    }
    tiles.push({ minX, minY, minZ, maxX, maxY, maxZ, indices });
  }
  const partition: PomTilePartition = {
    tiles,
    nearFlags: new Uint8Array(tiles.length),
    hasPacked: false,
  };
  pomTilesByGeo.set(geo, partition);
  return partition;
}

function packPomTileGroups(mesh: THREE.Mesh, partition: PomTilePartition): number {
  const geo = mesh.geometry;
  const index = geo.index!;
  const dst = index.array as Uint16Array | Uint32Array;
  let nearCount = 0;
  for (let i = 0; i < partition.tiles.length; i += 1) {
    if (partition.nearFlags[i]) {
      const src = partition.tiles[i]!.indices;
      dst.set(src, nearCount);
      nearCount += src.length;
    }
  }
  let farOffset = nearCount;
  for (let i = 0; i < partition.tiles.length; i += 1) {
    if (!partition.nearFlags[i]) {
      const src = partition.tiles[i]!.indices;
      dst.set(src, farOffset);
      farOffset += src.length;
    }
  }
  index.needsUpdate = true;
  geo.clearGroups();
  if (nearCount > 0) geo.addGroup(0, nearCount, 0);
  if (farOffset > nearCount) geo.addGroup(nearCount, farOffset - nearCount, 1);
  partition.hasPacked = true;
  return nearCount;
}

function updateMeshPomTiles(
  mesh: THREE.Mesh,
  partition: PomTilePartition,
  pair: PomDepthPair,
  cameraPos: THREE.Vector3,
  heightPx: number,
  proj11: number,
  isOrtho: boolean,
): boolean {
  let anyNear = false;
  let changed = !partition.hasPacked;
  const tiles = partition.tiles;
  const flags = partition.nearFlags;
  for (let i = 0; i < tiles.length; i += 1) {
    const tile = tiles[i]!;
    scratchTileBox.min.set(tile.minX, tile.minY, tile.minZ);
    scratchTileBox.max.set(tile.maxX, tile.maxY, tile.maxZ);
    scratchTileBox.applyMatrix4(mesh.matrixWorld);
    const dist = scratchTileBox.clampPoint(cameraPos, scratchPoint).distanceTo(cameraPos);
    const useNear = shouldUseDepthWritePom(
      dist,
      pair.maxReliefDepthM,
      heightPx,
      proj11,
      DEPTH_SURFACE_TUNING.pomDepthSwitchEndM,
      isOrtho,
    )
      ? 1
      : 0;
    if (flags[i] !== useNear) {
      flags[i] = useNear;
      changed = true;
    }
    if (useNear) anyNear = true;
  }
  if (changed) packPomTileGroups(mesh, partition);
  return anyNear;
}

function ensurePairCompiled(
  compiled: WeakSet<THREE.Material>,
  probeRef: { group: THREE.Group | null },
  toMark: THREE.Material[],
  mesh: THREE.Mesh,
  pair: PomDepthPair,
): void {
  if (!compiled.has(pair.nearMat)) {
    probeRef.group ??= new THREE.Group();
    addProbeMesh(probeRef.group, mesh, pair.nearMat);
    toMark.push(pair.nearMat);
  }
  if (!compiled.has(pair.farMat)) {
    probeRef.group ??= new THREE.Group();
    addProbeMesh(probeRef.group, mesh, pair.farMat);
    toMark.push(pair.farMat);
  }
}

function resolveSingleMeshPomMaterial(
  mesh: THREE.Mesh,
  pair: PomDepthPair,
  cameraPos: THREE.Vector3,
  heightPx: number,
  proj11: number,
  isOrtho: boolean,
): THREE.Material | [THREE.Material, THREE.Material] {
  const dist = nearestMeshDistanceM(mesh, cameraPos);
  const chunkNear = shouldUseDepthWritePom(
    dist,
    pair.maxReliefDepthM,
    heightPx,
    proj11,
    DEPTH_SURFACE_TUNING.pomDepthSwitchEndM,
    isOrtho,
  );
  if (!chunkNear) {
    syncFarMaterialDynamicProps(pair.nearMat, pair.farMat);
    return pair.farMat;
  }
  const tiles = getOrBuildPomTiles(mesh);
  if (!tiles) return pair.nearMat;
  const anyNear = updateMeshPomTiles(mesh, tiles, pair, cameraPos, heightPx, proj11, isOrtho);
  syncFarMaterialDynamicProps(pair.nearMat, pair.farMat);
  return anyNear ? pair.nearFarTuple : pair.farMat;
}

function selectScenePomDepthVariants(
  renderer: THREE.WebGLRenderer,
  scene: THREE.Scene,
  camera: THREE.Camera,
): void {
  if (isPrewarmingPomVariants) return;
  const rt = renderer.getRenderTarget();
  if (rt && 'textures' in rt && Array.isArray((rt as { textures?: unknown }).textures)) {
    const textures = (rt as { textures: unknown[] }).textures;
    if (textures.length > 1) return;
  }
  renderer.getDrawingBufferSize(scratchRes);
  const heightPx = scratchRes.y;
  const proj11 = Math.abs(camera.projectionMatrix.elements[5] ?? 0);
  const isOrtho = camera instanceof THREE.OrthographicCamera;
  setSharedPomProjScale(0.5 * heightPx * proj11);

  const compiled = markCompiledSet(renderer);
  const probeRef: { group: THREE.Group | null } = { group: null };
  const toMark: THREE.Material[] = [];

  scene.traverse((obj) => {
    if (!obj.visible || !(obj instanceof THREE.Mesh)) return;
    const raw = obj.material;
    if (Array.isArray(raw)) {
      if (raw.length === 2) {
        const pair = pomPairByAny.get(raw[0]!);
        if (pair && raw === pair.nearFarTuple) {
          ensurePairCompiled(compiled, probeRef, toMark, obj, pair);
          const next = resolveSingleMeshPomMaterial(
            obj,
            pair,
            camera.position,
            heightPx,
            proj11,
            isOrtho,
          );
          if (obj.material !== next) obj.material = next;
          return;
        }
      }
      return;
    }
    const pair = getOrCreatePomDepthPair(raw);
    if (!pair) return;
    ensurePairCompiled(compiled, probeRef, toMark, obj, pair);
    const next = resolveSingleMeshPomMaterial(
      obj,
      pair,
      camera.position,
      heightPx,
      proj11,
      isOrtho,
    );
    if (Array.isArray(next)) {
      pomRestores.push({ mesh: obj, mat: pair.nearMat });
    }
    if (obj.material !== next) obj.material = next;
  });

  if (probeRef.group) {
    isPrewarmingPomVariants = true;
    try {
      renderer.compile(probeRef.group, camera, scene);
      for (let i = 0; i < toMark.length; i += 1) compiled.add(toMark[i]!);
    } finally {
      isPrewarmingPomVariants = false;
    }
  }
}

function restorePomSingleMaterials(): void {
  for (let i = 0; i < pomRestores.length; i += 1) {
    const entry = pomRestores[i]!;
    entry.mesh.material = entry.mat;
  }
  pomRestores.length = 0;
}

/** Installs the per-draw near/far POM depth variant selector on a scene once. */
function ensureScenePomDepthSelector(scene: THREE.Scene): void {
  if (pomSceneHooks.has(scene)) return;
  const original = scene.onBeforeRender;
  const hook: THREE.Scene['onBeforeRender'] = function (this: THREE.Scene, ...args) {
    original.apply(this, args);
    selectScenePomDepthVariants(args[0], args[1], args[2]);
  };
  scene.onBeforeRender = hook;
  pomSceneHooks.set(scene, { original, hook });
}

export class ThreeWaterSnapshotPool {
  private target?: THREE.WebGLRenderTarget;
  private width = 0;
  private height = 0;
  private allocations = 0;
  private captures = 0;
  private disposed = false;

  private readonly savedVisibility: boolean[] = [];
  private readonly invProjTmp = new THREE.Matrix4();
  private readonly resTmp = new THREE.Vector2();
  private blitScene?: THREE.Scene;
  private blitCam?: THREE.OrthographicCamera;
  private blitMat?: THREE.ShaderMaterial;
  private blitGeo?: THREE.BufferGeometry;

  getStats(): WaterSnapshotStats {
    return {
      width: this.width,
      height: this.height,
      allocations: this.allocations,
      captures: this.captures,
      // RGBA16F (8 bytes/px) + DEPTH_COMPONENT24/32 (4 bytes/px)
      estimatedBytes: this.target ? this.width * this.height * 12 : 0,
      disposed: this.disposed,
    };
  }

  getTexture(): THREE.Texture | null {
    return this.target?.texture ?? null;
  }

  getDepthTexture(): THREE.DepthTexture | null {
    return this.target?.depthTexture ?? null;
  }

  ensureSize(width: number, height: number): boolean {
    if (this.disposed) return false;
    const w = Math.max(1, Math.floor(width));
    const h = Math.max(1, Math.floor(height));
    if (this.target && this.width === w && this.height === h) return false;
    this.target?.dispose();
    const target = new THREE.WebGLRenderTarget(w, h, {
      format: THREE.RGBAFormat,
      type: THREE.HalfFloatType,
      minFilter: THREE.LinearFilter,
      magFilter: THREE.LinearFilter,
      wrapS: THREE.ClampToEdgeWrapping,
      wrapT: THREE.ClampToEdgeWrapping,
      depthBuffer: true,
      stencilBuffer: false,
      generateMipmaps: false,
    });
    const depthTex = new THREE.DepthTexture(w, h, THREE.UnsignedIntType);
    depthTex.minFilter = THREE.NearestFilter;
    depthTex.magFilter = THREE.NearestFilter;
    depthTex.wrapS = THREE.ClampToEdgeWrapping;
    depthTex.wrapT = THREE.ClampToEdgeWrapping;
    target.depthTexture = depthTex;
    this.target = target;
    this.width = w;
    this.height = h;
    this.allocations += 1;
    return true;
  }

  /**
   * Captures the pre-water linear HDR color and depth snapshot with water meshes
   * temporarily hidden to guarantee zero read/write texture feedback.
   */
  capture(
    renderer: THREE.WebGLRenderer,
    scene: THREE.Scene,
    camera: THREE.Camera,
    waterMeshes: readonly THREE.Object3D[],
  ): void {
    if (this.disposed) return;
    ensureScenePomDepthSelector(scene);
    renderer.getDrawingBufferSize(this.resTmp);
    this.ensureSize(this.resTmp.x, this.resTmp.y);
    const target = this.target;
    if (!target) return;

    this.savedVisibility.length = waterMeshes.length;
    for (let i = 0; i < waterMeshes.length; i += 1) {
      const m = waterMeshes[i]!;
      this.savedVisibility[i] = m.visible;
      m.visible = false;
    }

    const prevTarget = renderer.getRenderTarget();
    const prevToneMapping = renderer.toneMapping;
    const prevExposure = renderer.toneMappingExposure;
    try {
      renderer.toneMapping = THREE.NoToneMapping;
      renderer.toneMappingExposure = 1;
      renderer.setRenderTarget(target);
      renderer.clear(true, true, false);
      renderer.render(scene, camera);
      this.captures += 1;
    } finally {
      restorePomSingleMaterials();
      renderer.toneMapping = prevToneMapping;
      renderer.toneMappingExposure = prevExposure;
      renderer.setRenderTarget(prevTarget);
      for (let i = 0; i < waterMeshes.length; i += 1) {
        waterMeshes[i]!.visible = this.savedVisibility[i]!;
      }
    }
  }

  /**
   * Binds the captured snapshot and optional #3035 SSR buffer in place onto
   * water shader materials without allocating per frame.
   */
  bindMaterials(
    materials: readonly THREE.ShaderMaterial[],
    camera: THREE.Camera,
    ssr?: WaterSsrHandoff,
  ): void {
    if (this.disposed || !this.target) return;
    this.invProjTmp.copy(camera.projectionMatrixInverse);
    this.resTmp.set(this.width, this.height);
    const hasSsr = Boolean(ssr?.texture);
    const ssrWeight = ssr?.weight ?? 1;

    for (let i = 0; i < materials.length; i += 1) {
      const u = materials[i]!.uniforms;
      if (u.uHasSceneDepth) u.uHasSceneDepth.value = 1;
      if (u.uSceneColorMap) u.uSceneColorMap.value = this.target.texture;
      if (u.uSceneDepthMap) u.uSceneDepthMap.value = this.target.depthTexture;
      if (u.uSceneProjectionInverse) {
        (u.uSceneProjectionInverse.value as THREE.Matrix4).copy(this.invProjTmp);
      }
      if (u.uResolution) (u.uResolution.value as THREE.Vector2).copy(this.resTmp);
      if (u.uHasExternalSsr) u.uHasExternalSsr.value = hasSsr ? 1 : 0;
      if (u.uSsrColorMap) u.uSsrColorMap.value = hasSsr ? ssr!.texture : null;
      if (u.uSsrWeight) u.uSsrWeight.value = ssrWeight;
    }
  }

  /** Clears snapshot bindings so disposed textures are never sampled. */
  unbindMaterials(materials: readonly THREE.ShaderMaterial[]): void {
    for (let i = 0; i < materials.length; i += 1) {
      const u = materials[i]!.uniforms;
      if (u.uHasSceneDepth) u.uHasSceneDepth.value = 0;
      if (u.uSceneColorMap) u.uSceneColorMap.value = null;
      if (u.uSceneDepthMap) u.uSceneDepthMap.value = null;
      if (u.uHasExternalSsr) u.uHasExternalSsr.value = 0;
      if (u.uSsrColorMap) u.uSsrColorMap.value = null;
    }
  }

  /**
   * Copies the captured linear color + depth snapshot to the active framebuffer with a
   * prewarmed fullscreen triangle so opaque POM terrain is rendered exactly once per frame.
   */
  presentOpaque(renderer: THREE.WebGLRenderer): void {
    if (this.disposed || !this.target) return;
    if (!this.blitScene) {
      const geo = new THREE.BufferGeometry();
      geo.setAttribute(
        'position',
        new THREE.Float32BufferAttribute([-1, -1, 0, 3, -1, 0, -1, 3, 0], 3),
      );
      const mat = new THREE.ShaderMaterial({
        uniforms: {
          uColor: { value: this.target.texture },
          uDepth: { value: this.target.depthTexture },
        },
        glslVersion: THREE.GLSL3,
        vertexShader:
          'out vec2 vUv; void main() { vUv = position.xy * 0.5 + 0.5; gl_Position = vec4(position.xy, 0.0, 1.0); }',
        fragmentShader:
          'uniform sampler2D uColor; uniform sampler2D uDepth; in vec2 vUv; out vec4 outColor; void main() { outColor = texture(uColor, vUv); gl_FragDepth = texture(uDepth, vUv).r; }',
        depthTest: true,
        depthFunc: THREE.AlwaysDepth,
        depthWrite: true,
        toneMapped: false,
      });
      this.blitGeo = geo;
      this.blitMat = mat;
      this.blitCam = new THREE.OrthographicCamera(-1, 1, 1, -1, 0, 1);
      this.blitScene = new THREE.Scene();
      const quad = new THREE.Mesh(geo, mat);
      quad.frustumCulled = false;
      this.blitScene.add(quad);
    }
    this.blitMat!.uniforms.uColor!.value = this.target.texture;
    this.blitMat!.uniforms.uDepth!.value = this.target.depthTexture;
    renderer.render(this.blitScene, this.blitCam!);
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.blitMat?.dispose();
    this.blitGeo?.dispose();
    this.blitScene = undefined;
    this.blitCam = undefined;
    this.blitMat = undefined;
    this.blitGeo = undefined;
    this.target?.depthTexture?.dispose();
    this.target?.dispose();
    this.target = undefined;
    this.width = 0;
    this.height = 0;
  }
}
