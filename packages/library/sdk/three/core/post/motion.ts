/**
 * Per-object, instanced, and skinned motion tracking plus object-ID disocclusion resolution.
 */
import * as THREE from 'three';
import { entryIdDraws } from '../regionalPrograms';
import { regionalNormal } from '../regionalNormal';
import objectMotionGlsl from '../../adapters/v185/shaders/objectMotion.glsl';
import { parseGlslSections } from '../glslSections';
import { isFoliage } from '../worldFlora';
import { isWorldWaterMesh } from '../worldWaterMount';
import { bindCrowdSkin, crowdSkins } from '../crowdUpdates';
import { threeAdapter, withRenderState } from '../adapter';

const ID_MODULUS = 16777215; // 2^24 - 1 (0 is reserved for sky/clear).
const MOTION_LAYER_BIT = 1 << 29;
const NOOP_RENDER = () => {};

interface MotionRecord {
  id: number;
  lastSeenFrame: number;
  hasPose: boolean;
  lastEpoch: number;
  lastGeometry: THREE.BufferGeometry | null;
  lastMaterial: THREE.Material | readonly THREE.Material[] | null;
  lastSkeleton: THREE.Skeleton | null;
  lastInstanceCount: number;
  readonly prevModelMatrix: THREE.Matrix4;
  readonly prevBindMatrix: THREE.Matrix4;
  readonly prevBindMatrixInv: THREE.Matrix4;
  currInstData: Float32Array | null;
  prevInstData: Float32Array | null;
  prevInstTex: THREE.DataTexture | null;
  currBoneData: Float32Array | null;
  prevBoneData: Float32Array | null;
  currBoneTex: THREE.DataTexture | null;
  prevBoneTex: THREE.DataTexture | null;
  boneRows: number;
  instRows: number;
}

interface MotionDrawBinding {
  mesh: THREE.Mesh | null;
  src: THREE.Material | null;
  rec: MotionRecord | null;
  isWater: boolean;
  usePrev: boolean;
  surfaceWetness: number;
  puddleCoverage: number;
  windTime: number;
  prevWindTime: number;
  waveAmplitude: number;
  waveTime: number;
  wavePrevTime: number;
}

interface IdDrawBinding {
  mesh: THREE.Mesh | null;
  src: THREE.Material | null;
  currBoneTex: THREE.DataTexture | null;
  id: number;
  validityAlpha: number;
  isWater: boolean;
  windTime: number;
  waveAmplitude: number;
  waveTime: number;
}

const resolveWaveParams = (
  src: THREE.Material,
  isWater: boolean,
  waveTime: number,
  prevWaveTime: number,
  usePrev: boolean,
): { readonly amplitude: number; readonly time: number; readonly prevTime: number } => {
  if (!isWater)
    return { amplitude: 0, time: waveTime, prevTime: usePrev ? prevWaveTime : waveTime };
  const uniforms = (src as { uniforms?: Record<string, { value?: unknown }> }).uniforms;
  const rawAmplitude = uniforms?.uWaveAmplitude?.value;
  const rawT = uniforms?.uTime?.value;
  const amplitude =
    typeof rawAmplitude === 'number' && Number.isFinite(rawAmplitude)
      ? Math.max(0, rawAmplitude)
      : 0;
  const time = typeof rawT === 'number' && Number.isFinite(rawT) ? rawT : waveTime;
  return { amplitude, time, prevTime: usePrev ? prevWaveTime : time };
};

interface MotionProxyEntry {
  readonly motionMat: THREE.ShaderMaterial;
  readonly idMat: THREE.ShaderMaterial;
}

const readMotionEpoch = (obj: THREE.Object3D): number => {
  let maxEpoch = 0;
  for (let cur: THREE.Object3D | null = obj; cur; cur = cur.parent) {
    const ep = (cur.userData as { __ashfoxMotionEpoch?: number }).__ashfoxMotionEpoch;
    if (typeof ep === 'number' && ep > maxEpoch) maxEpoch = ep;
  }
  return maxEpoch;
};

/** Regional instances use the array-aware G-buffer, including their moving joints. */
export const isDynamicMotionMesh = (obj: THREE.Object3D): boolean =>
  obj instanceof THREE.SkinnedMesh ||
  (obj instanceof THREE.InstancedMesh &&
    !obj.userData.ashfoxStillInstances &&
    !regionalPoses.has(obj));

const makeRowTexture = (data: Float32Array, rows: number, columns = 1): THREE.DataTexture => {
  const tex = new THREE.DataTexture(data, columns * 4, rows, THREE.RGBAFormat, THREE.FloatType);
  tex.minFilter = THREE.NearestFilter;
  tex.magFilter = THREE.NearestFilter;
  tex.wrapS = THREE.ClampToEdgeWrapping;
  tex.wrapT = THREE.ClampToEdgeWrapping;
  tex.generateMipmaps = false;
  tex.needsUpdate = true;
  return tex;
};

/** The moving prefix of a cluster pose table or the matrices of a joint mesh.
 * Snapshot only rendered frames. Several animation ticks may precede a single draw. */
export const regionalPoses = new WeakMap<THREE.Object3D, RegionalPoses>();

export const clusterIds = new WeakMap<
  THREE.Mesh,
  {
    span: number;
    bind(proxy: THREE.ShaderMaterial): void;
  }
>();

export class RegionalPoses {
  readonly live: Uint8Array;
  previous?: THREE.DataTexture;
  valid = false;
  drawn = false;

  private readonly dirty?: Set<number>;
  changed(slot: number) {
    this.dirty?.add(slot);
  }
  constructor(
    private readonly current: Float32Array,
    sparse = false,
  ) {
    if (sparse) this.dirty = new Set();
    this.live = new Uint8Array(current.length / 16);
  }

  update(slot: number, live: boolean): void {
    if (this.live[slot] === Number(live)) return;
    this.live[slot] = Number(live);
    // An affine matrix always ends in one. Zero marks a change of animation level.
    if (this.previous) {
      this.previous.image.data![slot * 16 + 15] = 0;
      this.previous.needsUpdate = true;
    }
  }

  commit(): void {
    if (!this.drawn) return;
    this.drawn = false;
    if (!this.previous) {
      const columns = Math.ceil(this.live.length / 2048);
      const rows = Math.ceil(this.live.length / columns);
      const data = new Float32Array(rows * columns * 16);
      this.previous = makeRowTexture(data, rows, columns);
    }
    if (this.dirty && this.valid) {
      if (!this.dirty.size) return;
      for (const slot of this.dirty) {
        const offset = slot * 16;
        this.previous.image.data!.set(this.current.subarray(offset, offset + 16), offset);
        this.previous.addUpdateRange(offset, 16);
      }
    } else this.previous.image.data!.set(this.current);
    this.dirty?.clear();
    this.previous.needsUpdate = true;
    this.valid = true;
  }

  dispose(): void {
    this.previous?.dispose();
  }
}

const disposeRecordTextures = (rec: MotionRecord): void => {
  rec.prevInstTex?.dispose();
  rec.currBoneTex?.dispose();
  rec.prevBoneTex?.dispose();
  rec.prevInstTex = rec.currBoneTex = rec.prevBoneTex = null;
  rec.currInstData = rec.prevInstData = rec.currBoneData = rec.prevBoneData = null;
  rec.lastGeometry = rec.lastMaterial = rec.lastSkeleton = null;
  rec.boneRows = rec.instRows = 0;
  rec.hasPose = false;
};

const syncInstancedBuffers = (
  rec: MotionRecord,
  mesh: THREE.InstancedMesh,
  reset: boolean,
): boolean => {
  const count = Math.max(1, mesh.count);
  const floatsNeeded = count * 16;
  const resized = !rec.prevInstData || !rec.currInstData || rec.instRows < count;
  if (resized) {
    rec.prevInstTex?.dispose();
    rec.currInstData = new Float32Array(floatsNeeded);
    rec.prevInstData = new Float32Array(floatsNeeded);
    rec.prevInstTex = makeRowTexture(rec.prevInstData, count);
    rec.instRows = count;
  }
  const srcArr = mesh.instanceMatrix.array as Float32Array;
  rec.currInstData!.set(srcArr.subarray(0, Math.min(srcArr.length, rec.currInstData!.length)));
  if (crowdSkins.has(mesh)) {
    // The affine matrix's first column ends in zero. Carry the rendered BAT frame
    // there in the history copy only, alongside its matching instance transform.
    const frame = mesh.geometry.getAttribute('aBatFrame');
    for (let i = 0; i < mesh.count; i++) rec.currInstData![16 * i + 3] = frame.getX(i);
  }
  if (resized || reset || !rec.hasPose || rec.lastInstanceCount !== mesh.count) {
    rec.prevInstData!.set(rec.currInstData!);
    rec.prevInstTex!.needsUpdate = true;
    return false;
  }
  rec.prevInstTex!.needsUpdate = true;
  return true;
};

const syncSkinnedBuffers = (
  rec: MotionRecord,
  mesh: THREE.SkinnedMesh,
  reset: boolean,
): boolean => {
  const skel = mesh.skeleton;
  if (!skel) return false;
  skel.update();
  const src = skel.boneMatrices;
  if (!src) return false;
  const boneCount = Math.max(1, skel.bones.length);
  const floatsNeeded = boneCount * 16;
  const resized =
    !rec.currBoneData ||
    !rec.prevBoneData ||
    rec.boneRows !== boneCount ||
    rec.lastSkeleton !== skel;
  if (resized) {
    rec.currBoneTex?.dispose();
    rec.prevBoneTex?.dispose();
    rec.currBoneData = new Float32Array(floatsNeeded);
    rec.prevBoneData = new Float32Array(floatsNeeded);
    rec.currBoneTex = makeRowTexture(rec.currBoneData, boneCount);
    rec.prevBoneTex = makeRowTexture(rec.prevBoneData, boneCount);
    rec.boneRows = boneCount;
  }
  rec.currBoneData!.set(src.subarray(0, Math.min(src.length, floatsNeeded)));
  rec.currBoneTex!.needsUpdate = true;
  if (resized || reset || !rec.hasPose) {
    rec.prevBoneData!.set(rec.currBoneData!);
    rec.prevBoneTex!.needsUpdate = true;
    rec.prevBindMatrix.copy(mesh.bindMatrix);
    rec.prevBindMatrixInv.copy(mesh.bindMatrixInverse);
    return false;
  }
  rec.prevBoneTex!.needsUpdate = true;
  return true;
};

const syncMotionEmissive = (
  u: Record<string, THREE.IUniform>,
  std: THREE.MeshStandardMaterial | undefined,
  ud: { ashfoxEmissive?: { intensity?: number; color?: readonly [number, number, number] } },
): void => {
  const emCol = u.uEmissiveColor!.value as THREE.Color;
  if (ud.ashfoxEmissive?.color && typeof ud.ashfoxEmissive.intensity === 'number') {
    emCol.setRGB(
      ud.ashfoxEmissive.color[0],
      ud.ashfoxEmissive.color[1],
      ud.ashfoxEmissive.color[2],
    );
    u.uEmissiveIntensity!.value = Math.max(0, ud.ashfoxEmissive.intensity);
  } else if (std) {
    emCol.copy(std.emissive);
    u.uEmissiveIntensity!.value = Math.max(0, std.emissiveIntensity);
  } else {
    emCol.setRGB(0, 0, 0);
    u.uEmissiveIntensity!.value = 0;
  }
};

const applyIdBinding = (
  u: Record<string, THREE.IUniform>,
  b: IdDrawBinding,
  fallbackTex: THREE.DataTexture,
  dummyBoneTex: THREE.DataTexture,
): void => {
  const src = b.src!;
  const obj = b.mesh!;
  const std = src instanceof THREE.MeshStandardMaterial ? src : undefined;
  const ud = src.userData as { ashfoxFlora?: { windSway?: boolean; swayAmplitude?: number } };
  u.uWindTime!.value = b.windTime;
  u.uWindAmp!.value = ud.ashfoxFlora?.windSway ? (ud.ashfoxFlora.swayAmplitude ?? 0.08) : 0;
  u.uWaveAmplitude!.value = b.waveAmplitude;
  u.uWaveTime!.value = b.waveTime;
  u.uIsWater!.value = b.isWater ? 1 : 0;
  u.uBaseObjectId!.value = b.id;
  u.uValidityAlpha!.value = b.validityAlpha;
  u.uAlphaTest!.value = std ? std.alphaTest : src.alphaTest;
  u.uHasMap!.value = std?.map ? 1 : 0;
  u.uMap!.value = std?.map ?? fallbackTex;
  if (obj instanceof THREE.SkinnedMesh && b.currBoneTex) {
    u.uCurrBoneTex!.value = b.currBoneTex;
    (u.uCurrBindMatrix!.value as THREE.Matrix4).copy(obj.bindMatrix);
    (u.uCurrBindMatrixInv!.value as THREE.Matrix4).copy(obj.bindMatrixInverse);
  } else {
    u.uCurrBoneTex!.value = dummyBoneTex;
  }
};

const syncMotionMaterial = (
  u: Record<string, THREE.IUniform>,
  src: THREE.Material,
  std: THREE.MeshStandardMaterial | undefined,
  ud: {
    ashfoxReflectMask?: number;
    ashfoxEmissive?: { intensity?: number; color?: readonly [number, number, number] };
  },
  isWater: boolean,
  surfaceWetness: number,
  puddleCoverage: number,
  fallbackTex: THREE.DataTexture,
): void => {
  const isTrans = isWater || Boolean(src.transparent && (std ? std.opacity < 0.99 : true));
  u.uRoughness!.value = std ? Math.max(0.04, Math.min(1, std.roughness)) : 0.85;
  u.uSurfaceWetness!.value = surfaceWetness;
  u.uPuddleCoverage!.value = isWater ? 0 : puddleCoverage;
  u.uReflectMask!.value =
    typeof ud.ashfoxReflectMask === 'number' ? ud.ashfoxReflectMask : isWater ? 1 : 0;
  u.uStaticAo!.value = isWater ? 0 : Math.max(1 / 255, std?.aoMap ? std.aoMapIntensity : 1);
  u.uAlphaTest!.value = std ? std.alphaTest : src.alphaTest;
  u.uHasMap!.value = std?.map ? 1 : 0;
  u.uMap!.value = std?.map ?? fallbackTex;
  u.uHasRoughnessMap!.value = std?.roughnessMap ? 1 : 0;
  u.uRoughnessMap!.value = std?.roughnessMap ?? fallbackTex;
  u.uHasEmissiveMap!.value = std?.emissiveMap ? 1 : 0;
  u.uEmissiveMap!.value = std?.emissiveMap ?? fallbackTex;
  syncMotionEmissive(u, std, ud);
  u.uIsTransparent!.value = isTrans ? 1 : 0;
};

const syncPoseTextures = (
  u: Record<string, THREE.IUniform>,
  mesh: THREE.Mesh,
  rec: MotionRecord,
  usePrev: boolean,
  dummyInstTex: THREE.DataTexture,
  dummyBoneTex: THREE.DataTexture,
): void => {
  const hasInst = mesh instanceof THREE.InstancedMesh && usePrev && Boolean(rec.prevInstTex);
  u.uHasPrevInst!.value = hasInst ? 1 : 0;
  u.uPrevInstanceTex!.value = hasInst ? rec.prevInstTex! : dummyInstTex;

  const isSkinned =
    mesh instanceof THREE.SkinnedMesh && Boolean(rec.currBoneTex && rec.prevBoneTex);
  if (!isSkinned) {
    u.uHasSkinPrev!.value = 0;
    u.uCurrBoneTex!.value = dummyBoneTex;
    u.uPrevBoneTex!.value = dummyBoneTex;
    return;
  }
  u.uHasSkinPrev!.value = usePrev ? 1 : 0;
  u.uCurrBoneTex!.value = rec.currBoneTex!;
  u.uPrevBoneTex!.value = rec.prevBoneTex!;
  (u.uCurrBindMatrix!.value as THREE.Matrix4).copy(mesh.bindMatrix);
  (u.uCurrBindMatrixInv!.value as THREE.Matrix4).copy(mesh.bindMatrixInverse);
  (u.uPrevBindMatrix!.value as THREE.Matrix4).copy(usePrev ? rec.prevBindMatrix : mesh.bindMatrix);
  (u.uPrevBindMatrixInv!.value as THREE.Matrix4).copy(
    usePrev ? rec.prevBindMatrixInv : mesh.bindMatrixInverse,
  );
};

/**
 * Pooled dynamic motion G-buffer, 24-bit object-ID pass, and disocclusion resolver.
 * Never commits pose history on failed frames.
 */
export class PostMotionPass {
  private readonly records = new WeakMap<THREE.Object3D, MotionRecord>();
  private readonly liveRecords = new Set<MotionRecord>();
  private readonly proxies = new Map<string, MotionProxyEntry>();
  private readonly disposeHooks = new Map<THREE.Material, () => void>();
  private readonly objectVert: string;
  private readonly vertMotion: string;
  private readonly fragMotion: string;
  private readonly vertId: string;
  private readonly fragId: string;
  private readonly resolveMat: THREE.ShaderMaterial;
  private readonly copyMat: THREE.ShaderMaterial;
  private readonly dummyBoneTex: THREE.DataTexture;
  private readonly dummyInstTex: THREE.DataTexture;
  private readonly texelTmp = new THREE.Vector2(1, 1);
  private readonly clearColorTmp = new THREE.Color();

  private readonly swappedMeshes: THREE.Mesh[] = [];
  private readonly savedMats: (THREE.Material | THREE.Material[])[] = [];
  private readonly savedOnBefore: THREE.Object3D['onBeforeRender'][] = [];
  private readonly savedLayerObjs: THREE.Object3D[] = [];
  private readonly savedLayerMasks: number[] = [];
  private readonly swappedSet = new Set<THREE.Object3D>();
  private readonly frameMeshes: THREE.Mesh[] = [];
  private readonly frameRecs: MotionRecord[] = [];
  private readonly frameDynMeshes: THREE.Mesh[] = [];
  private readonly frameDynRecs: MotionRecord[] = [];
  private readonly frameDynValid: boolean[] = [];
  private readonly dynValidMap = new Map<THREE.Mesh, boolean>();
  private readonly motionBindings = new Map<THREE.Object3D, MotionDrawBinding>();
  private readonly motionBindingPool: MotionDrawBinding[] = [];
  private readonly idBindings = new Map<THREE.Object3D, IdDrawBinding>();
  private readonly idBindingPool: IdDrawBinding[] = [];
  private readonly idScene = new THREE.Scene();
  private readonly rigidProxyPool: THREE.Mesh[] = [];
  private readonly instProxyPool: THREE.InstancedMesh[] = [];
  private readonly skinProxyPool: THREE.SkinnedMesh[] = [];

  private nextObjectId = 1;
  private frameCounter = 0;
  private hasPrevFrame = false;
  private pendingReset = true;

  constructor(
    private readonly renderer: THREE.WebGLRenderer,
    private readonly fallbackTex: THREE.DataTexture,
    private readonly currUnjitteredViewProj: THREE.Matrix4,
    private readonly prevUnjitteredViewProj: THREE.Matrix4,
    private readonly quadMesh: THREE.Mesh,
    private readonly quadScene: THREE.Scene,
    private readonly quadCam: THREE.OrthographicCamera,
  ) {
    const sections = parseGlslSections(objectMotionGlsl);
    this.objectVert = sections.objectVert! + '\n';
    this.vertMotion = regionalNormal + sections.motionVert!;
    this.fragMotion = sections.objectFrag! + sections.motionFrag!;
    this.vertId = sections.idVert!;
    this.fragId = sections.objectFrag! + sections.idFrag!;
    this.dummyBoneTex = makeRowTexture(new Float32Array(16), 1);
    this.dummyInstTex = makeRowTexture(new Float32Array(16), 1);
    this.idScene.matrixWorldAutoUpdate = false;
    this.resolveMat = new THREE.ShaderMaterial({
      glslVersion: THREE.GLSL3,
      vertexShader: sections.quadVert!,
      fragmentShader: sections.motionResolveFrag!,
      uniforms: {
        uCurrDepthNormalTex: { value: this.fallbackTex },
        uCurrVelocityTex: { value: this.fallbackTex },
        uCurrObjectIdTex: { value: this.fallbackTex },
        uPrevDepthNormalTex: { value: this.fallbackTex },
        uPrevObjectIdTex: { value: this.fallbackTex },
        uTexelSize: { value: this.texelTmp },
        uResetMotion: { value: 1 },
      },
      depthTest: false,
      depthWrite: false,
      blending: THREE.NoBlending,
      toneMapped: false,
    });
    this.copyMat = new THREE.ShaderMaterial({
      glslVersion: THREE.GLSL3,
      vertexShader: sections.quadVert!,
      fragmentShader: sections.copyDepthNormalFrag!,
      uniforms: { uSourceTex: { value: this.fallbackTex } },
      depthTest: false,
      depthWrite: false,
      blending: THREE.NoBlending,
      toneMapped: false,
    });
  }

  needsReset(): boolean {
    return this.pendingReset || !this.hasPrevFrame;
  }

  invalidate(): void {
    this.pendingReset = true;
    this.hasPrevFrame = false;
  }

  markFrameFailed(): void {
    this.pendingReset = true;
    this.hasPrevFrame = false;
    this.frameMeshes.length = this.frameRecs.length = 0;
    this.frameDynMeshes.length = this.frameDynRecs.length = this.frameDynValid.length = 0;
  }

  private allocateId(mesh: THREE.Mesh): number {
    const step =
      mesh instanceof THREE.InstancedMesh
        ? Math.max(1, mesh.count)
        : (clusterIds.get(mesh)?.span ?? 1);
    if (this.nextObjectId + step >= ID_MODULUS) this.nextObjectId = 1;
    const id = this.nextObjectId;
    this.nextObjectId += step;
    return id;
  }

  private getOrCreateRecord(mesh: THREE.Mesh): MotionRecord {
    let rec = this.records.get(mesh);
    if (!rec || !this.liveRecords.has(rec)) {
      rec = {
        id: this.allocateId(mesh),
        lastSeenFrame: this.frameCounter,
        hasPose: false,
        lastEpoch: readMotionEpoch(mesh),
        lastGeometry: mesh.geometry,
        lastMaterial: mesh.material,
        lastSkeleton: mesh instanceof THREE.SkinnedMesh ? mesh.skeleton : null,
        lastInstanceCount: mesh instanceof THREE.InstancedMesh ? mesh.count : 0,
        prevModelMatrix: mesh.matrixWorld.clone(),
        prevBindMatrix:
          mesh instanceof THREE.SkinnedMesh ? mesh.bindMatrix.clone() : new THREE.Matrix4(),
        prevBindMatrixInv:
          mesh instanceof THREE.SkinnedMesh ? mesh.bindMatrixInverse.clone() : new THREE.Matrix4(),
        currInstData: null,
        prevInstData: null,
        prevInstTex: null,
        currBoneData: null,
        prevBoneData: null,
        currBoneTex: null,
        prevBoneTex: null,
        boneRows: 0,
        instRows: 0,
      };
      this.records.set(mesh, rec);
      this.liveRecords.add(rec);
    }
    return rec;
  }

  private trackSourceDispose(src: THREE.Material): void {
    if (this.disposeHooks.has(src)) return;
    const onDispose = () => {
      src.removeEventListener('dispose', onDispose);
      this.disposeHooks.delete(src);
      const prefix = `${src.uuid}|`;
      for (const [k, entry] of this.proxies) {
        if (!k.startsWith(prefix)) continue;
        entry.motionMat.dispose();
        entry.idMat.dispose();
        this.proxies.delete(k);
      }
    };
    this.disposeHooks.set(src, onDispose);
    src.addEventListener('dispose', onDispose);
  }

  private getOrCreateProxy(mesh: THREE.Mesh, src: THREE.Material): MotionProxyEntry {
    const isSkinned = mesh instanceof THREE.SkinnedMesh ? 1 : 0;
    const isInst = mesh instanceof THREE.InstancedMesh ? 1 : 0;
    const key = `${src.uuid}|${isSkinned}|${isInst}`;
    const existing = this.proxies.get(key);
    if (existing) return existing;
    this.trackSourceDispose(src);
    // Both passes read the vertex layout. Culling stays in GL state, and
    // neither instance colors nor scene lighting changes the shader.
    const motionMat = new THREE.RawShaderMaterial({
      glslVersion: THREE.GLSL3,
      vertexShader: this.vertMotion,
      fragmentShader: this.fragMotion,
      side: src.side,
      depthTest: true,
      depthWrite: true,
      blending: THREE.NoBlending,
      toneMapped: false,
      uniforms: {
        uPrevModelMatrix: { value: new THREE.Matrix4() },
        uCurrUnjitteredViewProj: { value: this.currUnjitteredViewProj },
        uPrevViewProj: { value: this.prevUnjitteredViewProj },
        uWindTime: { value: 0 },
        uWindPrevTime: { value: 0 },
        uWindAmp: { value: 0 },
        uWaveAmplitude: { value: 0 },
        uWaveTime: { value: 0 },
        uWavePrevTime: { value: 0 },
        uIsWater: { value: 0 },
        uHasPrevInst: { value: 0 },
        uPrevInstanceTex: { value: this.dummyInstTex },
        uHasSkinPrev: { value: 0 },
        uCurrBoneTex: { value: this.dummyBoneTex },
        uPrevBoneTex: { value: this.dummyBoneTex },
        uCurrBindMatrix: { value: new THREE.Matrix4() },
        uCurrBindMatrixInv: { value: new THREE.Matrix4() },
        uPrevBindMatrix: { value: new THREE.Matrix4() },
        uPrevBindMatrixInv: { value: new THREE.Matrix4() },
        uRoughness: { value: 0.85 },
        uSurfaceWetness: { value: 0 },
        uPuddleCoverage: { value: 0 },
        uReflectMask: { value: 0 },
        uStaticAo: { value: 1 },
        uAlphaTest: { value: 0 },
        uFoliage: { value: 0 },
        uHasMap: { value: 0 },
        uMap: { value: this.fallbackTex },
        uHasRoughnessMap: { value: 0 },
        uRoughnessMap: { value: this.fallbackTex },
        uHasEmissiveMap: { value: 0 },
        uEmissiveMap: { value: this.fallbackTex },
        uEmissiveColor: { value: new THREE.Color(0, 0, 0) },
        uEmissiveIntensity: { value: 0 },
        uScenePreExposure: { value: 1 },
        uIsTransparent: { value: 0 },
        uForceReactive: { value: 0 },
      },
    });
    motionMat.onBeforeRender = (_renderer, _scene, _camera, _geometry, object) => {
      const binding = this.motionBindings.get(object);
      if (!binding) return;
      motionMat.uniforms.uScenePreExposure!.value = _scene.userData.__ashfoxPreExposure ?? 1;
      this.applyMotionBinding(motionMat.uniforms, binding);
      motionMat.uniformsNeedUpdate = true;
    };

    const idMat = new THREE.RawShaderMaterial({
      glslVersion: THREE.GLSL3,
      vertexShader: this.vertId,
      fragmentShader: this.fragId,
      side: src.side,
      depthTest: true,
      depthWrite: true,
      blending: THREE.NoBlending,
      toneMapped: false,
      uniforms: {
        uWindTime: { value: 0 },
        uWindAmp: { value: 0 },
        uWaveAmplitude: { value: 0 },
        uWaveTime: { value: 0 },
        uIsWater: { value: 0 },
        uCurrBoneTex: { value: this.dummyBoneTex },
        uCurrBindMatrix: { value: new THREE.Matrix4() },
        uCurrBindMatrixInv: { value: new THREE.Matrix4() },
        uBaseObjectId: { value: 1 },
        uValidityAlpha: { value: 1 },
        uAlphaTest: { value: 0 },
        uHasMap: { value: 0 },
        uMap: { value: this.fallbackTex },
      },
    });
    clusterIds.get(mesh)?.bind(idMat);
    const skin = crowdSkins.get(mesh);
    for (const proxy of [motionMat, idMat]) {
      if (isInst) proxy.defines.USE_INSTANCING = 1;
      if (isSkinned) proxy.defines.USE_SKINNING = 1;
      if (skin) {
        proxy.defines.ASHFOX_BAT = 1;
        proxy.vertexShader = threeAdapter().shaders.crowdSkin + '\n' + proxy.vertexShader;
        bindCrowdSkin(proxy.uniforms, skin);
      }
      proxy.vertexShader = this.objectVert + proxy.vertexShader;
    }
    idMat.onBeforeRender = (_renderer, _scene, _camera, _geometry, object) => {
      const binding = this.idBindings.get(object);
      if (!binding) return;
      applyIdBinding(idMat.uniforms, binding, this.fallbackTex, this.dummyBoneTex);
      idMat.uniformsNeedUpdate = true;
    };
    const entry: MotionProxyEntry = { motionMat, idMat };
    this.proxies.set(key, entry);
    return entry;
  }

  get quadMaterials() {
    return [this.resolveMat, this.copyMat];
  }

  prepareVariants(mesh: THREE.Mesh, materials: THREE.Material[]) {
    const src = this.primaryMaterial(mesh);
    if (!src) return;
    materials.push(this.getOrCreateProxy(mesh, src).motionMat);
  }

  /** The ID scene has neither the lights nor the fog of the world. */
  compileIds(holder: THREE.Object3D, camera: THREE.Camera) {
    const children = this.idScene.children;
    let rigid = 0,
      instances = 0,
      skins = 0;
    children.length = 0;
    try {
      const draws = entryIdDraws.get(holder);
      holder.traverse((mesh) => {
        if (!(mesh instanceof THREE.Mesh)) return;
        const src = this.primaryMaterial(mesh);
        if (!src) return;
        const { idMat } = this.getOrCreateProxy(mesh, src);
        draws?.set(idMat, mesh);
        const next = this.acquireIdProxy(mesh, idMat, rigid, instances, skins);
        rigid = next.rigidIdx;
        instances = next.instIdx;
        skins = next.skinIdx;
        children.push(next.proxy);
      });
      return this.renderer.compile(this.idScene, camera);
    } finally {
      children.length = 0;
    }
  }

  private primaryMaterial(mesh: THREE.Mesh): THREE.Material | null {
    const m = mesh.material;
    const mat = Array.isArray(m) ? m[0] : m;
    if (!mat || !mat.visible) return null;
    if (!isWorldWaterMesh(mesh) && mat.depthWrite === false) return null;
    return mat;
  }

  private applyMotionBinding(u: Record<string, THREE.IUniform>, b: MotionDrawBinding): void {
    const mesh = b.mesh!;
    const src = b.src!;
    const rec = b.rec!;
    const std = src instanceof THREE.MeshStandardMaterial ? src : undefined;
    const ud = src.userData as {
      ashfoxFlora?: { windSway?: boolean; swayAmplitude?: number };
      ashfoxReflectMask?: number;
      ashfoxEmissive?: { intensity?: number; color?: readonly [number, number, number] };
    };
    const usePrev = b.usePrev;
    (u.uPrevModelMatrix!.value as THREE.Matrix4).copy(
      usePrev ? rec.prevModelMatrix : mesh.matrixWorld,
    );
    u.uWindTime!.value = b.windTime;
    u.uWindPrevTime!.value = usePrev ? b.prevWindTime : b.windTime;
    u.uWindAmp!.value = ud.ashfoxFlora?.windSway ? (ud.ashfoxFlora.swayAmplitude ?? 0.08) : 0;
    u.uWaveAmplitude!.value = b.waveAmplitude;
    u.uWaveTime!.value = b.waveTime;
    u.uWavePrevTime!.value = b.wavePrevTime;
    u.uIsWater!.value = b.isWater ? 1 : 0;
    syncMotionMaterial(
      u,
      src,
      std,
      ud,
      b.isWater,
      b.surfaceWetness,
      b.puddleCoverage,
      this.fallbackTex,
    );
    u.uFoliage!.value = isFoliage(mesh, src) ? 1 : 0;
    u.uForceReactive!.value = usePrev ? 0 : 1;
    syncPoseTextures(u, mesh, rec, usePrev, this.dummyInstTex, this.dummyBoneTex);
  }

  private recordMotionBinding(
    slot: number,
    mesh: THREE.Mesh,
    src: THREE.Material,
    rec: MotionRecord,
    poseValid: boolean,
    surfaceWetness: number,
    puddleCoverage: number,
    windTime: number,
    waveTime: number,
    prevWindTime: number,
    prevWaveTime: number,
    resetMotion: boolean,
  ): void {
    const isWater = isWorldWaterMesh(mesh);
    const usePrev = poseValid && !resetMotion;
    const wave = resolveWaveParams(src, isWater, waveTime, prevWaveTime, usePrev);
    let b = this.motionBindingPool[slot];
    if (!b) {
      b = {
        mesh,
        src,
        rec,
        isWater,
        usePrev,
        surfaceWetness,
        puddleCoverage,
        windTime,
        prevWindTime,
        waveAmplitude: wave.amplitude,
        waveTime: wave.time,
        wavePrevTime: wave.prevTime,
      };
      this.motionBindingPool.push(b);
    } else {
      b.mesh = mesh;
      b.src = src;
      b.rec = rec;
      b.isWater = isWater;
      b.usePrev = usePrev;
      b.surfaceWetness = surfaceWetness;
      b.puddleCoverage = puddleCoverage;
      b.windTime = windTime;
      b.prevWindTime = prevWindTime;
      b.waveAmplitude = wave.amplitude;
      b.waveTime = wave.time;
      b.wavePrevTime = wave.prevTime;
    }
    this.motionBindings.set(mesh, b);
  }

  private recordIdBinding(
    slot: number,
    proxy: THREE.Mesh,
    mesh: THREE.Mesh,
    src: THREE.Material,
    rec: MotionRecord,
    poseValid: boolean,
    effectiveReset: boolean,
    windTime: number,
    waveTime: number,
  ): void {
    const isWater = isWorldWaterMesh(mesh);
    const wave = resolveWaveParams(src, isWater, waveTime, waveTime, false);
    const validityAlpha = poseValid && !effectiveReset ? 1 : 0.5;
    let b = this.idBindingPool[slot];
    if (!b) {
      b = {
        mesh,
        src,
        currBoneTex: rec.currBoneTex,
        id: rec.id,
        validityAlpha,
        isWater,
        windTime,
        waveAmplitude: wave.amplitude,
        waveTime: wave.time,
      };
      this.idBindingPool.push(b);
    } else {
      b.mesh = mesh;
      b.src = src;
      b.currBoneTex = rec.currBoneTex;
      b.id = rec.id;
      b.validityAlpha = validityAlpha;
      b.isWater = isWater;
      b.windTime = windTime;
      b.waveAmplitude = wave.amplitude;
      b.waveTime = wave.time;
    }
    this.idBindings.set(proxy, b);
  }

  private clearMotionBindings(): void {
    for (const b of this.motionBindings.values()) {
      b.mesh = null;
      b.src = null;
      b.rec = null;
    }
    this.motionBindings.clear();
  }

  private clearIdBindings(): void {
    for (const b of this.idBindings.values()) {
      b.mesh = null;
      b.src = null;
      b.currBoneTex = null;
    }
    this.idBindings.clear();
  }

  private evaluateRecord(mesh: THREE.Mesh, rec: MotionRecord, resetMotion: boolean): boolean {
    const epoch = readMotionEpoch(mesh);
    const geomChanged = rec.lastGeometry !== mesh.geometry;
    const matChanged = rec.lastMaterial !== mesh.material;
    const skelChanged = mesh instanceof THREE.SkinnedMesh && rec.lastSkeleton !== mesh.skeleton;
    const countChanged =
      mesh instanceof THREE.InstancedMesh && rec.lastInstanceCount !== mesh.count;
    const epochChanged = rec.lastEpoch !== epoch || regionalPoses.get(mesh)?.valid === false;
    if (geomChanged || matChanged || skelChanged || countChanged || epochChanged) {
      rec.id = this.allocateId(mesh);
    }
    const hardInvalid =
      resetMotion || !rec.hasPose || geomChanged || skelChanged || countChanged || epochChanged;
    let poseValid = !hardInvalid;
    if (mesh instanceof THREE.InstancedMesh && isDynamicMotionMesh(mesh)) {
      poseValid = syncInstancedBuffers(rec, mesh, hardInvalid) && poseValid;
    }
    if (mesh instanceof THREE.SkinnedMesh) {
      poseValid = syncSkinnedBuffers(rec, mesh, hardInvalid) && poseValid;
    }
    rec.lastSeenFrame = this.frameCounter;
    return poseValid;
  }

  private suppressCallbacksAndSwap(
    scene: THREE.Scene,
    pick: (mesh: THREE.Mesh, src: THREE.Material) => THREE.Material | null,
  ): void {
    const visit = (obj: THREE.Object3D): void => {
      if (!obj.visible) return;
      if (obj instanceof THREE.Mesh) {
        const src = this.primaryMaterial(obj);
        if (src) {
          const next = pick(obj, src);
          if (next) {
            this.swappedMeshes.push(obj);
            this.swappedSet.add(obj);
            this.savedMats.push(obj.material);
            this.savedOnBefore.push(obj.onBeforeRender);
            obj.material = next;
            obj.onBeforeRender = NOOP_RENDER;
          }
        }
      }
      for (let i = 0; i < obj.children.length; i += 1) visit(obj.children[i]!);
    };
    visit(scene);
  }

  private restoreSwaps(): void {
    for (let i = 0; i < this.swappedMeshes.length; i += 1) {
      const m = this.swappedMeshes[i]!;
      m.material = this.savedMats[i]!;
      m.onBeforeRender = this.savedOnBefore[i]!;
    }
    for (let i = 0; i < this.savedLayerObjs.length; i += 1) {
      this.savedLayerObjs[i]!.layers.mask = this.savedLayerMasks[i]!;
    }
    this.swappedSet.clear();
    this.swappedMeshes.length = this.savedMats.length = this.savedOnBefore.length = 0;
    this.savedLayerObjs.length = this.savedLayerMasks.length = 0;
  }

  private isolateLayerForRender(
    scene: THREE.Scene,
    camera: THREE.Camera,
    included: ReadonlySet<THREE.Object3D> | null,
  ): number {
    const prevCamMask = camera.layers.mask;
    const visit = (obj: THREE.Object3D): void => {
      if (!obj.visible) return;
      const isDrawable =
        obj instanceof THREE.Mesh ||
        obj instanceof THREE.Sprite ||
        obj instanceof THREE.Line ||
        obj instanceof THREE.Points;
      const keep =
        (obj.layers.mask & prevCamMask) !== 0 &&
        (!isDrawable || (included ? included.has(obj) : true));
      const prev = obj.layers.mask;
      const next = keep ? prev | MOTION_LAYER_BIT : prev & ~MOTION_LAYER_BIT;
      if (next !== prev) {
        this.savedLayerObjs.push(obj);
        this.savedLayerMasks.push(prev);
        obj.layers.mask = next;
      }
      for (let i = 0; i < obj.children.length; i += 1) visit(obj.children[i]!);
    };
    for (let i = 0; i < scene.children.length; i += 1) visit(scene.children[i]!);
    camera.layers.mask = MOTION_LAYER_BIT;
    return prevCamMask;
  }

  /** Renders SkinnedMesh and InstancedMesh directly into the G-buffer MRT with exact pose motion. */
  renderDynamicGbuffer(
    gbuffer: THREE.WebGLRenderTarget,
    scene: THREE.Scene,
    camera: THREE.Camera,
    surfaceWetness: number,
    puddleCoverage: number,
    windTime: number,
    waveTime: number,
    prevWindTime: number,
    prevWaveTime: number,
    resetMotion: boolean,
  ): number {
    this.frameCounter += 1;
    this.frameMeshes.length = this.frameRecs.length = 0;
    this.frameDynMeshes.length = this.frameDynRecs.length = this.frameDynValid.length = 0;
    const effectiveReset = resetMotion || this.pendingReset || !this.hasPrevFrame;

    let drawn = 0;
    let bindIdx = 0;
    this.clearMotionBindings();
    try {
      this.suppressCallbacksAndSwap(scene, (mesh, src) => {
        const rec = this.getOrCreateRecord(mesh);
        this.frameMeshes.push(mesh);
        this.frameRecs.push(rec);
        if (!isDynamicMotionMesh(mesh)) return null;
        const poseValid = this.evaluateRecord(mesh, rec, effectiveReset);
        this.frameDynMeshes.push(mesh);
        this.frameDynRecs.push(rec);
        this.frameDynValid.push(poseValid);
        const proxy = this.getOrCreateProxy(mesh, src);
        this.recordMotionBinding(
          bindIdx,
          mesh,
          src,
          rec,
          poseValid,
          surfaceWetness,
          puddleCoverage,
          windTime,
          waveTime,
          prevWindTime,
          prevWaveTime,
          effectiveReset,
        );
        bindIdx += 1;
        return proxy.motionMat;
      });
      drawn = this.swappedMeshes.length;
      if (drawn > 0) {
        const prevCamMask = this.isolateLayerForRender(scene, camera, this.swappedSet);
        try {
          withRenderState(
            this.renderer,
            () => {
              scene.background = null;
              this.renderer.setRenderTarget(gbuffer);
              this.renderer.autoClear = false;
              this.renderer.render(scene, camera);
            },
            scene,
          );
        } finally {
          camera.layers.mask = prevCamMask;
        }
      }
    } finally {
      this.clearMotionBindings();
      this.restoreSwaps();
    }
    // Prune stale dynamic records not seen for > 120 frames (e.g. unloaded LOD1 chunks).
    for (const rec of this.liveRecords) {
      if (this.frameCounter - rec.lastSeenFrame > 120) {
        disposeRecordTextures(rec);
        this.liveRecords.delete(rec);
      }
    }
    return drawn;
  }

  private acquireIdProxy(
    mesh: THREE.Mesh,
    idMat: THREE.ShaderMaterial,
    rigidIdx: number,
    instIdx: number,
    skinIdx: number,
  ): { proxy: THREE.Mesh; rigidIdx: number; instIdx: number; skinIdx: number } {
    let proxy: THREE.Mesh;
    if (mesh instanceof THREE.SkinnedMesh) {
      let sp = this.skinProxyPool[skinIdx];
      if (!sp) {
        sp = new THREE.SkinnedMesh(mesh.geometry, idMat);
        sp.matrixAutoUpdate = false;
        sp.frustumCulled = false;
        this.skinProxyPool.push(sp);
      }
      sp.geometry = mesh.geometry;
      sp.material = idMat;
      sp.skeleton = mesh.skeleton;
      sp.bindMode = mesh.bindMode;
      sp.bindMatrix.copy(mesh.bindMatrix);
      sp.bindMatrixInverse.copy(mesh.bindMatrixInverse);
      proxy = sp;
      skinIdx += 1;
    } else if (mesh instanceof THREE.InstancedMesh) {
      let ip = this.instProxyPool[instIdx];
      if (!ip) {
        ip = new THREE.InstancedMesh(mesh.geometry, idMat, Math.max(1, mesh.count));
        ip.matrixAutoUpdate = false;
        ip.frustumCulled = false;
        this.instProxyPool.push(ip);
      }
      ip.geometry = mesh.geometry;
      ip.material = idMat;
      ip.instanceMatrix = mesh.instanceMatrix;
      ip.count = mesh.count;
      proxy = ip;
      instIdx += 1;
    } else {
      let rp = this.rigidProxyPool[rigidIdx];
      if (!rp) {
        rp = new THREE.Mesh(mesh.geometry, idMat);
        rp.matrixAutoUpdate = false;
        rp.frustumCulled = false;
        this.rigidProxyPool.push(rp);
      }
      rp.geometry = mesh.geometry;
      rp.material = idMat;
      rp.onBeforeRender = clusterIds.has(mesh) ? mesh.onBeforeRender : NOOP_RENDER;
      proxy = rp;
      rigidIdx += 1;
    }
    proxy.matrix.copy(mesh.matrixWorld);
    proxy.matrixWorld.copy(mesh.matrixWorld);
    proxy.layers.mask = mesh.layers.mask;
    return { proxy, rigidIdx, instIdx, skinIdx };
  }

  /** Renders 24-bit per-object / per-instance identity map with hardware depth testing. */
  renderIdPass(
    target: THREE.WebGLRenderTarget,
    scene: THREE.Scene,
    camera: THREE.Camera,
    windTime: number,
    waveTime: number,
    resetMotion: boolean,
  ): void {
    const effectiveReset = resetMotion || this.pendingReset || !this.hasPrevFrame;
    const prevClearAlpha = this.renderer.getClearAlpha();
    this.renderer.getClearColor(this.clearColorTmp);
    this.dynValidMap.clear();
    for (let i = 0; i < this.frameDynMeshes.length; i += 1) {
      this.dynValidMap.set(this.frameDynMeshes[i]!, this.frameDynValid[i]!);
    }

    let [rigidIdx, instIdx, skinIdx, bindIdx] = [0, 0, 0, 0];
    this.clearIdBindings();
    const children = this.idScene.children;
    children.length = 0;
    const visit = (obj: THREE.Object3D): void => {
      if (!obj.visible) return;
      if (obj instanceof THREE.Mesh) {
        const src = this.primaryMaterial(obj);
        if (src) {
          const rec = this.getOrCreateRecord(obj);
          const poseValid = this.dynValidMap.has(obj)
            ? this.dynValidMap.get(obj)!
            : this.evaluateRecord(obj, rec, effectiveReset);
          const proxyMat = this.getOrCreateProxy(obj, src).idMat;
          const acquired = this.acquireIdProxy(obj, proxyMat, rigidIdx, instIdx, skinIdx);
          rigidIdx = acquired.rigidIdx;
          instIdx = acquired.instIdx;
          skinIdx = acquired.skinIdx;
          this.recordIdBinding(
            bindIdx,
            acquired.proxy,
            obj,
            src,
            rec,
            poseValid,
            effectiveReset,
            windTime,
            waveTime,
          );
          bindIdx += 1;
          children.push(acquired.proxy);
        }
      }
      for (let i = 0; i < obj.children.length; i += 1) visit(obj.children[i]!);
    };

    try {
      visit(scene);
      withRenderState(
        this.renderer,
        () => {
          this.renderer.setRenderTarget(target);
          this.renderer.autoClear = true;
          try {
            this.renderer.setClearColor(0x000000, 0);
            this.renderer.clear(true, true, false);
            this.renderer.render(this.idScene, camera);
          } finally {
            this.renderer.setClearColor(this.clearColorTmp, prevClearAlpha);
          }
        },
        this.idScene,
      );
    } finally {
      this.clearIdBindings();
      children.length = 0;
    }
  }

  /** Resolves disocclusion, identity breaks, depth/normal breaks, and cuts into velocity.b. */
  resolveVelocity(
    target: THREE.WebGLRenderTarget,
    gbuffer: THREE.WebGLRenderTarget,
    currObjectId: THREE.WebGLRenderTarget,
    prevDepthNormal: THREE.WebGLRenderTarget,
    prevObjectId: THREE.WebGLRenderTarget,
    resetMotion: boolean,
  ): void {
    const u = this.resolveMat.uniforms;
    u.uCurrDepthNormalTex!.value = gbuffer.textures[0]!;
    u.uCurrVelocityTex!.value = gbuffer.textures[3]!;
    u.uCurrObjectIdTex!.value = currObjectId.texture;
    u.uPrevDepthNormalTex!.value = prevDepthNormal.texture;
    u.uPrevObjectIdTex!.value = prevObjectId.texture;
    this.texelTmp.set(1 / Math.max(1, target.width), 1 / Math.max(1, target.height));
    u.uResetMotion!.value = resetMotion || this.pendingReset || !this.hasPrevFrame ? 1 : 0;
    this.quadMesh.material = this.resolveMat;
    this.renderer.setRenderTarget(target);
    this.renderer.render(this.quadScene, this.quadCam);
  }

  /** Commits current poses and depth/normal snapshot strictly after a successful frame. */
  commitFrame(gbuffer: THREE.WebGLRenderTarget, prevDepthNormal: THREE.WebGLRenderTarget): void {
    this.copyMat.uniforms.uSourceTex!.value = gbuffer.textures[0]!;
    this.quadMesh.material = this.copyMat;
    this.renderer.setRenderTarget(prevDepthNormal);
    this.renderer.render(this.quadScene, this.quadCam);

    for (let i = 0; i < this.frameMeshes.length; i += 1) {
      const mesh = this.frameMeshes[i]!;
      const rec = this.frameRecs[i]!;
      regionalPoses.get(mesh)?.commit();
      rec.prevModelMatrix.copy(mesh.matrixWorld);
      rec.lastEpoch = readMotionEpoch(mesh);
      rec.lastGeometry = mesh.geometry;
      rec.lastMaterial = mesh.material;
      if (mesh instanceof THREE.InstancedMesh) {
        rec.lastInstanceCount = mesh.count;
        if (rec.currInstData && rec.prevInstData) rec.prevInstData.set(rec.currInstData);
      }
      if (mesh instanceof THREE.SkinnedMesh) {
        rec.lastSkeleton = mesh.skeleton;
        rec.prevBindMatrix.copy(mesh.bindMatrix);
        rec.prevBindMatrixInv.copy(mesh.bindMatrixInverse);
        if (rec.currBoneData && rec.prevBoneData) rec.prevBoneData.set(rec.currBoneData);
      }
      rec.hasPose = true;
    }
    this.frameMeshes.length = this.frameRecs.length = 0;
    this.frameDynMeshes.length = this.frameDynRecs.length = this.frameDynValid.length = 0;
    this.pendingReset = false;
    this.hasPrevFrame = true;
  }

  dispose(): void {
    for (const [src, onDispose] of this.disposeHooks) {
      src.removeEventListener('dispose', onDispose);
    }
    this.disposeHooks.clear();
    for (const rec of this.liveRecords) disposeRecordTextures(rec);
    this.liveRecords.clear();
    for (const entry of this.proxies.values()) {
      entry.motionMat.dispose();
      entry.idMat.dispose();
    }
    this.proxies.clear();
    this.dummyBoneTex.dispose();
    this.dummyInstTex.dispose();
    this.resolveMat.dispose();
    this.copyMat.dispose();
    this.clearMotionBindings();
    this.clearIdBindings();
    this.motionBindingPool.length = this.idBindingPool.length = 0;
    this.rigidProxyPool.length = this.instProxyPool.length = this.skinProxyPool.length = 0;
    this.idScene.children.length = 0;
  }
}
