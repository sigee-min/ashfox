/**
 * Shared Phase 2 producer lifecycle, indirect/direct/refraction binding,
 * invalidation, and disposal coordinator owned by Track D (#3066).
 */
import * as THREE from 'three';
import type { LookQualityTier } from '../../../spec/look';
import { threeAdapter, type ThreeCsm, type ThreeProgramHook } from '../adapter';
import { createPhase2Producers } from './producers';

export interface Phase2VoxelGiBrick {
  readonly cx: number;
  readonly cy: number;
  readonly cz: number;
  readonly cellScaleM?: number;
  readonly boundsMin?: readonly [number, number, number];
  readonly boundsMax?: readonly [number, number, number];
  readonly valid?: boolean;
  readonly staticBounceExcluded?: boolean;
  readonly opacity: Float32Array;
  readonly transmittance: Float32Array;
  readonly skyVisibility: Float32Array;
  readonly albedo: Float32Array;
  readonly shR: Float32Array;
  readonly shG: Float32Array;
  readonly shB: Float32Array;
}

export interface Phase2VoxelGiAtlasLayout {
  readonly brickCore: number;
  readonly brickHalo: number;
  readonly brickStride: number;
  readonly atlasCols: number;
  readonly atlasRows: number;
  readonly cellScaleM: number;
  readonly origin: readonly [number, number, number];
}

export interface Phase2VoxelGiChunkMetaView {
  readonly cx: number;
  readonly cz: number;
  readonly boundsMin: readonly [number, number, number];
  readonly boundsMax: readonly [number, number, number];
  readonly giBinPath?: string;
  readonly giBrickCount?: number;
  readonly voxelGi?: unknown;
}

export interface Phase2VoxelGiChunkInput {
  readonly key: string;
  readonly cx: number;
  readonly cz: number;
  readonly boundsMin: readonly [number, number, number];
  readonly boundsMax: readonly [number, number, number];
  readonly root: THREE.Object3D;
  readonly meta: Phase2VoxelGiChunkMetaView;
  readonly worldMatrix: THREE.Matrix4;
  readonly giBinPath?: string;
  readonly readBytes: (path: string) => Promise<Uint8Array | undefined>;
  readonly resolveResourceUrl?: (path: string) => string;
  readonly fetchFn?: typeof fetch;
  readonly signal?: AbortSignal;
}

export interface Phase2VoxelGiChunkBricks {
  readonly bricks: readonly Phase2VoxelGiBrick[];
  readonly cellScaleM?: number;
  readonly origin?: readonly [number, number, number];
  readonly brickCore?: number;
  readonly brickHalo?: number;
  readonly atlasCols?: number;
  readonly atlasRows?: number;
}

export type Phase2VoxelGiChunkDecoder = (
  input: Phase2VoxelGiChunkInput,
) => Promise<readonly Phase2VoxelGiBrick[] | Phase2VoxelGiChunkBricks | null | undefined>;

export interface Phase2VoxelGiProducer {
  readonly atlasWidth: number;
  readonly atlasHeight: number;
  readonly estimatedBytes: number;
  readonly activeBrickCount: () => number;
  readonly getTextures: () => {
    readonly shR: THREE.Texture;
    readonly shG: THREE.Texture;
    readonly shB: THREE.Texture;
    readonly geomOpacity: THREE.DataTexture;
  };
  readonly uploadBrick?: (brick: Phase2VoxelGiBrick) => number;
  readonly evictBrick?: (cx: number, cy: number, cz: number) => boolean;
  readonly getAtlasLayout?: () => Partial<Phase2VoxelGiAtlasLayout>;
  readonly decodeChunk?: Phase2VoxelGiChunkDecoder;
  readonly propagate: () => void;
  readonly setTier: (tier: 'balanced' | 'high' | 'ultra') => void;
  readonly dispose: () => void;
}

const VOXEL_GI_DEFAULT_ATLAS_LAYOUT: Phase2VoxelGiAtlasLayout = Object.freeze({
  brickCore: 8,
  brickHalo: 1,
  brickStride: 10,
  atlasCols: 8,
  atlasRows: 8,
  cellScaleM: 1,
  origin: Object.freeze([0, 0, 0] as const),
});

/** Resolves the 2D tiled slice atlas texel for a padded brick cell `(px, py, pz)`. */
function resolveVoxelGiAtlasTexel(
  slot: number,
  px: number,
  py: number,
  pz: number,
  layout: Pick<
    Phase2VoxelGiAtlasLayout,
    'brickStride' | 'atlasCols'
  > = VOXEL_GI_DEFAULT_ATLAS_LAYOUT,
): readonly [number, number] {
  const col = slot % layout.atlasCols;
  const row = Math.floor(slot / layout.atlasCols);
  const sliceW = layout.brickStride * layout.brickStride;
  return [col * sliceW + py * layout.brickStride + px, row * layout.brickStride + pz];
}

const WORLD_VOXEL_GI_PASSES = new WeakMap<THREE.Object3D, Phase2VoxelGiProducer>();

const registerWorldVoxelGiPass = (root: THREE.Object3D, pass: Phase2VoxelGiProducer): void => {
  WORLD_VOXEL_GI_PASSES.set(root, pass);
};

const getWorldVoxelGiPass = (root: THREE.Object3D): Phase2VoxelGiProducer | undefined =>
  WORLD_VOXEL_GI_PASSES.get(root);

const clearWorldVoxelGiPass = (root: THREE.Object3D, pass?: Phase2VoxelGiProducer): void => {
  if (!pass || WORLD_VOXEL_GI_PASSES.get(root) === pass) {
    WORLD_VOXEL_GI_PASSES.delete(root);
  }
};

export interface Phase2SunCloudInput {
  readonly altitudeM: number;
  readonly coverage: number;
  readonly density: number;
  readonly storm: number;
  readonly clockS: number;
  readonly windScaleX: number;
  readonly windScaleZ: number;
  readonly cloudLayers: number;
}

export interface Phase2SunUniforms {
  readonly uAshfoxSunDepthAtlas: { value: THREE.Texture | null };
  readonly uAshfoxSunVisReady: { value: number };
  readonly uAshfoxSunVisTier: { value: THREE.Vector4 };
  readonly uAshfoxSunVisParams: { value: THREE.Vector4 };
  readonly uAshfoxCascadeOrtho: { value: THREE.Vector4[] };
  readonly uAshfoxCascadeSplits: { value: THREE.Vector4 };
  readonly uAshfoxCloudShadow: { value: THREE.Vector4 };
  readonly uAshfoxCloudWind: { value: THREE.Vector4 };
  readonly uAshfoxSunVisDir: { value: THREE.Vector4 };
  readonly uAshfoxSunVisSunColor: { value: THREE.Color };
  readonly uAshfoxShaftParams: { value: THREE.Vector4 };
}

export interface Phase2SunVisibilityProducer {
  readonly active: boolean;
  readonly uniforms: Phase2SunUniforms;
  readonly hookObject: THREE.Mesh;
  readonly attachToGroup: (group: THREE.Group) => void;
  readonly ensureAtlas: (renderer: THREE.WebGLRenderer, csm: ThreeCsm) => void;
  readonly updateFromAtmosphere: (
    csm: ThreeCsm | null,
    dirtyMask: number,
    sunDir: THREE.Vector3,
    sunColor: THREE.Color,
    sunIntensity: number,
    clouds: Phase2SunCloudInput,
    renderer?: THREE.WebGLRenderer,
  ) => void;
  readonly syncCascadeDepth: (
    renderer: THREE.WebGLRenderer,
    csm: ThreeCsm,
    dirtyMask?: number,
  ) => number;
  readonly renderShafts: (
    renderer: THREE.WebGLRenderer,
    camera: THREE.PerspectiveCamera,
    depthTexture: THREE.Texture,
    fullWidth: number,
    fullHeight: number,
  ) => THREE.WebGLRenderTarget | null;
  readonly compositeShafts: (
    renderer: THREE.WebGLRenderer,
    destination: THREE.WebGLRenderTarget | null,
    colorTexture: THREE.Texture,
    depthTexture: THREE.Texture,
    intensity?: number,
  ) => void;
  readonly getShaftTarget: () => THREE.WebGLRenderTarget | null;
  readonly getMetrics: () => {
    readonly active: boolean;
    readonly atlasBytes: number;
    readonly shaftBytes: number;
    readonly totalBytes: number;
    readonly depthSyncCount: number;
    readonly shaftRenderCount: number;
    readonly resizes: number;
  };
  readonly dispose: () => void;
}

export interface Phase2WaterSsrHandoff {
  readonly texture: THREE.Texture | null;
  readonly weight?: number;
}

export interface Phase2DepthSurfaceProducer {
  readonly getStats: () => {
    readonly width: number;
    readonly height: number;
    readonly allocations: number;
    readonly captures: number;
    readonly estimatedBytes: number;
    readonly disposed: boolean;
  };
  readonly getTexture: () => THREE.Texture | null;
  readonly getDepthTexture: () => THREE.DepthTexture | null;
  readonly ensureSize: (width: number, height: number) => boolean;
  readonly capture: (
    renderer: THREE.WebGLRenderer,
    scene: THREE.Scene,
    camera: THREE.Camera,
    waterMeshes: readonly THREE.Object3D[],
  ) => void;
  readonly bindMaterials: (
    materials: readonly THREE.ShaderMaterial[],
    camera: THREE.Camera,
    ssr?: Phase2WaterSsrHandoff,
  ) => void;
  readonly unbindMaterials: (materials: readonly THREE.ShaderMaterial[]) => void;
  readonly presentOpaque: (renderer: THREE.WebGLRenderer) => void;
  readonly dispose: () => void;
}

export interface Phase2ProducerFactoryContext {
  readonly root: THREE.Group;
  readonly renderer?: THREE.WebGLRenderer;
  readonly tier: LookQualityTier;
  readonly getResidentChunks?: () => readonly Phase2VoxelGiChunkInput[];
  readonly registerVoxelGi?: (pass: Phase2VoxelGiProducer) => void;
  readonly clearVoxelGi?: (pass?: Phase2VoxelGiProducer) => void;
}

export interface Phase2ProducerRuntime {
  readonly ids: readonly string[];
  readonly voxelGi?: Phase2VoxelGiProducer;
  readonly replaceVoxelGi?: (tier: LookQualityTier) => Phase2VoxelGiProducer | undefined;
  readonly sunVisibility?: Phase2SunVisibilityProducer;
  readonly replaceSunVisibility?: (tier: LookQualityTier) => Phase2SunVisibilityProducer;
  readonly depthSurface?: Phase2DepthSurfaceProducer;
  dispose(): void;
}

const GI_MAX_BRICKS = 64;
const GI_DIRTY_BRICKS_PER_FRAME: Readonly<Record<Exclude<LookQualityTier, 'mobile'>, number>> = {
  balanced: 4,
  high: 8,
  ultra: 16,
};

interface Phase2GiUniforms {
  readonly uAshfoxGiPacked: { value: THREE.Texture | null };
  readonly uAshfoxGiAtlasSize: { value: THREE.Vector2 };
  readonly uAshfoxGiReady: { value: number };
  readonly uAshfoxGiGrid: { value: THREE.Vector4 };
  readonly uAshfoxGiOrigin: { value: THREE.Vector4 };
  readonly uAshfoxGiInvWorld: { value: THREE.Matrix4 };
  readonly uAshfoxGiBrickKeys: { value: THREE.Vector4[] };
}

export interface Phase2ProducerBundle {
  readonly ids: readonly string[];
  readonly voxelGi?: Phase2VoxelGiProducer;
  readonly sunVisibility?: Phase2SunVisibilityProducer;
  readonly depthSurface?: Phase2DepthSurfaceProducer;
  readonly giUniforms: Phase2GiUniforms;
  readonly isDisposed: () => boolean;
  readonly setTier: (tier: LookQualityTier) => void;
  readonly onInvalidate: () => void;
  readonly onChunkCommit: (chunk: Phase2VoxelGiChunkInput) => void;
  readonly onChunkUnload: (key: string) => void;
  readonly registerVoxelGi: (pass: Phase2VoxelGiProducer | undefined) => void;
  readonly resolveGiAtlasTexel: (
    slot: number,
    px: number,
    py: number,
    pz: number,
  ) => readonly [number, number];
  readonly updateAtmosphere: (
    csm: ThreeCsm | null,
    sunDir: THREE.Vector3,
    sunColor: THREE.Color,
    sunIntensity: number,
    clouds: Phase2SunCloudInput,
    renderer?: THREE.WebGLRenderer,
  ) => void;
  readonly syncGi: (scene: THREE.Scene) => void;
  readonly whenGiSettled: (scene: THREE.Scene) => Promise<void>;
  readonly syncSun: (
    renderer: THREE.WebGLRenderer,
    scene: THREE.Scene,
    csm: ThreeCsm | null,
  ) => void;
  readonly trackWaterMaterials: (materials: readonly THREE.ShaderMaterial[]) => void;
  readonly consumeSsrHandoff: () => Phase2WaterSsrHandoff;
  readonly setSsrHandoff: (texture: THREE.Texture | null, weight?: number) => void;
  readonly dispose: () => void;
}

interface GiHookState {
  __ashfoxGiBound?: boolean;
}

const GI_PACK_VERT = /* glsl */ `
varying vec2 vUv;
void main() {
  vUv = uv;
  gl_Position = vec4(position.xy, 0.0, 1.0);
}
`;

const GI_PACK_FRAG = /* glsl */ `
uniform sampler2D uSrcShR;
uniform sampler2D uSrcShG;
uniform sampler2D uSrcShB;
uniform sampler2D uSrcGeomOpacity;
varying vec2 vUv;
void main() {
  vec4 g = texture2D(uSrcGeomOpacity, vUv);
  float skyVis = clamp(g.b, 0.0, 1.0);
  float pass = clamp(1.0 - g.r, 0.0, 1.0);
  vec3 irr = max(vec3(
    texture2D(uSrcShR, vUv).r,
    texture2D(uSrcShG, vUv).r,
    texture2D(uSrcShB, vUv).r
  ) * 0.88622693, vec3(0.0));
  gl_FragColor = vec4(irr, skyVis * pass);
}
`;

const GI_VERT_PARS = /* glsl */ `
varying vec3 vAshfoxGiWorldPos;
`;

const GI_VERT_BODY = /* glsl */ `
#include <worldpos_vertex>
#if defined(USE_INSTANCING)
  vAshfoxGiWorldPos = (modelMatrix * instanceMatrix * vec4(transformed, 1.0)).xyz;
#else
  vAshfoxGiWorldPos = (modelMatrix * vec4(transformed, 1.0)).xyz;
#endif
`;

const GI_FRAG_PARS = /* glsl */ `
varying vec3 vAshfoxGiWorldPos;
uniform sampler2D uAshfoxGiPacked;
uniform vec2 uAshfoxGiAtlasSize;
uniform float uAshfoxGiReady;
uniform vec4 uAshfoxGiGrid;
uniform vec4 uAshfoxGiOrigin;
uniform mat4 uAshfoxGiInvWorld;
uniform vec4 uAshfoxGiBrickKeys[${GI_MAX_BRICKS}];
vec4 ashfoxSampleVoxelGi(vec3 worldPos) {
  int count = int(uAshfoxGiOrigin.w + 0.5);
  if (uAshfoxGiReady <= 0.5 || count <= 0) return vec4(0.0);
  float core = max(uAshfoxGiGrid.x, 1.0);
  float halo = max(uAshfoxGiGrid.y, 0.0);
  float stride = core + halo * 2.0;
  float scale = max(uAshfoxGiGrid.z, 1e-4);
  float cols = max(uAshfoxGiGrid.w, 1.0);
  vec3 localPos = (uAshfoxGiInvWorld * vec4(worldPos, 1.0)).xyz;
  vec3 cellF = (localPos - uAshfoxGiOrigin.xyz) / scale;
  vec3 brickF = floor(cellF / core);
  float slot = -1.0;
  for (int i = 0; i < ${GI_MAX_BRICKS}; i++) {
    if (i >= count) break;
    vec4 entry = uAshfoxGiBrickKeys[i];
    vec3 d = entry.xyz - brickF;
    if (dot(d, d) < 0.25) {
      slot = entry.w;
      break;
    }
  }
  if (slot < -0.5) return vec4(0.0);
  vec3 localCell = floor(cellF - brickF * core) + halo;
  if (
    localCell.x < 0.0 || localCell.x >= stride ||
    localCell.y < 0.0 || localCell.y >= stride ||
    localCell.z < 0.0 || localCell.z >= stride
  ) return vec4(0.0);
  float sliceW = stride * stride;
  float col = mod(slot, cols);
  float row = floor(slot / cols);
  vec2 tc = vec2(
    col * sliceW + localCell.y * stride + localCell.x,
    row * stride + localCell.z
  );
  if (
    tc.x < 0.0 || tc.x >= uAshfoxGiAtlasSize.x ||
    tc.y < 0.0 || tc.y >= uAshfoxGiAtlasSize.y
  ) return vec4(0.0);
  return texture2D(uAshfoxGiPacked, (tc + vec2(0.5)) / max(uAshfoxGiAtlasSize, vec2(1.0)));
}
`;

const GI_INDIRECT_BODY = /* glsl */ `
#include <lights_fragment_end>
if (uAshfoxGiReady > 0.5) {
  vec4 ashfoxGi = ashfoxSampleVoxelGi(vAshfoxGiWorldPos);
  reflectedLight.indirectDiffuse += diffuseColor.rgb * ashfoxGi.rgb * ashfoxGi.a;
}
`;

const GI_UNIFORM_KEYS: readonly (keyof Phase2GiUniforms)[] = [
  'uAshfoxGiPacked',
  'uAshfoxGiAtlasSize',
  'uAshfoxGiReady',
  'uAshfoxGiGrid',
  'uAshfoxGiOrigin',
  'uAshfoxGiInvWorld',
  'uAshfoxGiBrickKeys',
];

const SUN_UNIFORM_KEYS: readonly (keyof Phase2SunUniforms)[] = [
  'uAshfoxSunDepthAtlas',
  'uAshfoxSunVisReady',
  'uAshfoxSunVisTier',
  'uAshfoxSunVisParams',
  'uAshfoxCascadeOrtho',
  'uAshfoxCascadeSplits',
  'uAshfoxCloudShadow',
  'uAshfoxCloudWind',
  'uAshfoxSunVisDir',
  'uAshfoxSunVisSunColor',
  'uAshfoxShaftParams',
];

const syncUniformMap = <K extends string>(
  target: Record<string, THREE.IUniform>,
  source: { readonly [P in K]: { readonly value: unknown } },
  keys: readonly K[],
): void => {
  for (let i = 0; i < keys.length; i += 1) {
    const key = keys[i]!;
    const slot = target[key];
    if (slot) slot.value = source[key].value;
  }
};

const readOwnHook = (mat: THREE.Material): ThreeProgramHook => ({
  compile: Object.hasOwn(mat, 'onBeforeCompile') ? mat.onBeforeCompile : undefined,
  cacheKey: Object.hasOwn(mat, 'customProgramCacheKey') ? mat.customProgramCacheKey : undefined,
});

const installGiHook = (
  mat: THREE.MeshStandardMaterial,
  uniforms: Phase2GiUniforms,
  hooked: Map<THREE.MeshStandardMaterial, ThreeProgramHook>,
): void => {
  const ud = mat.userData as GiHookState;
  if (ud.__ashfoxGiBound) return;
  ud.__ashfoxGiBound = true;
  const hooks = threeAdapter().materialHooks;
  hooked.set(mat, readOwnHook(mat));
  const prior = hooks.read(mat);
  hooks.install(mat, {
    cacheKey: () => `${prior.cacheKey ? prior.cacheKey.call(mat) : ''}|ashfoxGi`,
    compile: (shader, renderer) => {
      if (prior.compile) prior.compile.call(mat, shader, renderer);
      Object.assign(shader.uniforms, uniforms);
      shader.vertexShader = shader.vertexShader
        .replace('#include <common>', `#include <common>\n${GI_VERT_PARS}`)
        .replace('#include <worldpos_vertex>', GI_VERT_BODY);
      shader.fragmentShader = shader.fragmentShader
        .replace('#include <common>', `#include <common>\n${GI_FRAG_PARS}`)
        .replace('#include <lights_fragment_end>', GI_INDIRECT_BODY);
    },
  });
  mat.needsUpdate = true;
};

interface InFlightGiDecode {
  readonly gen: number;
  readonly worldGen: number;
  readonly gi: Phase2VoxelGiProducer;
}

interface PendingGiBrick extends InFlightGiDecode {
  readonly key: string;
  readonly brick: Phase2VoxelGiBrick;
}

interface FailedGiDecode extends InFlightGiDecode {
  readonly error: unknown;
}

interface GiBrickSlotEntry {
  readonly cx: number;
  readonly cy: number;
  readonly cz: number;
  readonly slot: number;
}

const compareChunkInputs = (a: Phase2VoxelGiChunkInput, b: Phase2VoxelGiChunkInput): number =>
  a.cx - b.cx || a.cz - b.cz || (a.key < b.key ? -1 : a.key > b.key ? 1 : 0);

const comparePendingBricks = (a: PendingGiBrick, b: PendingGiBrick): number =>
  a.brick.cx - b.brick.cx ||
  a.brick.cy - b.brick.cy ||
  a.brick.cz - b.brick.cz ||
  (a.key < b.key ? -1 : a.key > b.key ? 1 : 0);

const giBrickKey = (cx: number, cy: number, cz: number): string =>
  `${Math.trunc(cx)}:${Math.trunc(cy)}:${Math.trunc(cz)}`;

const sameMatrix4 = (a: THREE.Matrix4, b: THREE.Matrix4): boolean => {
  const ae = a.elements;
  const be = b.elements;
  for (let i = 0; i < 16; i += 1) {
    if (ae[i] !== be[i]) return false;
  }
  return true;
};

type GiLayoutOverride = {
  -readonly [K in keyof Phase2VoxelGiAtlasLayout]?: Phase2VoxelGiAtlasLayout[K];
};

class GiResidencyStore {
  private readonly chunkGen = new Map<string, number>();
  private readonly inFlight = new Map<string, InFlightGiDecode>();
  private readonly errors = new Map<string, FailedGiDecode>();
  private readonly waiters = new Set<() => void>();
  private readonly chunkBricks = new Map<string, (readonly [number, number, number])[]>();
  private readonly brickSlots = new Map<string, GiBrickSlotEntry>();
  private readonly pendingBricks: PendingGiBrick[] = [];
  private layoutOverride: GiLayoutOverride = {};
  private worldGen = 0;
  replayedGi: Phase2VoxelGiProducer | undefined;

  hasPending(): boolean {
    return this.pendingBricks.length > 0;
  }

  wake(): void {
    if (this.waiters.size === 0) return;
    const list = [...this.waiters];
    this.waiters.clear();
    for (const wake of list) wake();
  }

  wait(): Promise<void> {
    return new Promise<void>((resolve) => {
      this.waiters.add(resolve);
    });
  }

  reset(nextReplayed?: Phase2VoxelGiProducer): void {
    this.worldGen += 1;
    this.inFlight.clear();
    this.errors.clear();
    this.pendingBricks.length = 0;
    this.chunkBricks.clear();
    this.brickSlots.clear();
    this.layoutOverride = {};
    this.replayedGi = nextReplayed;
    this.wake();
  }

  private isEntryCurrent(key: string, entry: InFlightGiDecode, gi: Phase2VoxelGiProducer): boolean {
    return (
      entry.gi === gi && entry.worldGen === this.worldGen && this.chunkGen.get(key) === entry.gen
    );
  }

  private clearChunk(
    key: string,
    gi: Phase2VoxelGiProducer | undefined,
  ): { gen: number; changed: boolean } {
    const gen = (this.chunkGen.get(key) ?? 0) + 1;
    this.chunkGen.set(key, gen);
    this.inFlight.delete(key);
    this.errors.delete(key);
    let changed = false;
    for (let i = this.pendingBricks.length - 1; i >= 0; i -= 1) {
      if (this.pendingBricks[i]!.key === key) {
        this.pendingBricks.splice(i, 1);
        changed = true;
      }
    }
    const coords = this.chunkBricks.get(key);
    if (coords) {
      this.chunkBricks.delete(key);
      for (const [bx, by, bz] of coords) {
        this.brickSlots.delete(giBrickKey(bx, by, bz));
        gi?.evictBrick?.(bx, by, bz);
        changed = true;
      }
    }
    this.wake();
    return { gen, changed };
  }

  private applyDecodedLayout(
    decoded: readonly Phase2VoxelGiBrick[] | Phase2VoxelGiChunkBricks,
    bricks: readonly Phase2VoxelGiBrick[],
  ): void {
    const dst = this.layoutOverride;
    if ('bricks' in decoded) {
      if (decoded.cellScaleM !== undefined) dst.cellScaleM = decoded.cellScaleM;
      if (decoded.origin !== undefined) dst.origin = decoded.origin;
      if (decoded.brickCore !== undefined) dst.brickCore = decoded.brickCore;
      if (decoded.brickHalo !== undefined) dst.brickHalo = decoded.brickHalo;
      if (decoded.atlasCols !== undefined) dst.atlasCols = decoded.atlasCols;
      if (decoded.atlasRows !== undefined) dst.atlasRows = decoded.atlasRows;
    } else if (bricks[0]?.cellScaleM !== undefined) {
      dst.cellScaleM = bricks[0].cellScaleM;
    }
  }

  unload(key: string, gi: Phase2VoxelGiProducer | undefined): boolean {
    return this.clearChunk(key, gi).changed;
  }

  commit(
    chunk: Phase2VoxelGiChunkInput,
    gi: Phase2VoxelGiProducer | undefined,
    getActiveGi: () => Phase2VoxelGiProducer | undefined,
    onBrickDirty: () => void,
  ): boolean {
    const { gen, changed } = this.clearChunk(chunk.key, gi);
    if (!gi || !gi.decodeChunk || !gi.uploadBrick) return changed;
    const worldGen = this.worldGen;
    const entry: InFlightGiDecode = { gen, worldGen, gi };
    const isCurrent = (): boolean =>
      getActiveGi() === gi && this.isEntryCurrent(chunk.key, entry, gi);
    const handleFailure = (error: unknown): void => {
      if (!isCurrent()) return;
      this.inFlight.delete(chunk.key);
      this.errors.set(chunk.key, { gen, worldGen, gi, error });
      this.wake();
    };
    const handleSuccess = (
      decoded: readonly Phase2VoxelGiBrick[] | Phase2VoxelGiChunkBricks | null | undefined,
    ): void => {
      if (!isCurrent()) return;
      this.inFlight.delete(chunk.key);
      if (decoded) {
        const bricks = 'bricks' in decoded ? decoded.bricks : decoded;
        if (bricks.length > 0) {
          this.applyDecodedLayout(decoded, bricks);
          for (const brick of bricks) {
            this.pendingBricks.push({ key: chunk.key, gen, worldGen, gi, brick });
          }
          onBrickDirty();
        }
      }
      this.wake();
    };
    this.inFlight.set(chunk.key, entry);
    try {
      void gi.decodeChunk(chunk).then(handleSuccess, handleFailure);
    } catch (error) {
      handleFailure(error);
    }
    return changed;
  }

  replay(
    resident: readonly Phase2VoxelGiChunkInput[] | undefined,
    onChunk: (chunk: Phase2VoxelGiChunkInput) => void,
  ): void {
    if (!resident || resident.length === 0) return;
    const ordered = resident.length > 1 ? [...resident].sort(compareChunkInputs) : resident;
    for (const chunk of ordered) onChunk(chunk);
  }

  hasInFlight(gi: Phase2VoxelGiProducer): boolean {
    for (const [key, entry] of this.inFlight) {
      if (this.isEntryCurrent(key, entry, gi)) return true;
    }
    return false;
  }

  throwIfFailed(gi: Phase2VoxelGiProducer): void {
    let bestKey: string | undefined;
    let bestError: unknown;
    for (const [key, entry] of this.errors) {
      if (!this.isEntryCurrent(key, entry, gi)) continue;
      if (bestKey === undefined || key < bestKey) {
        bestKey = key;
        bestError = entry.error;
      }
    }
    if (bestKey !== undefined) throw bestError;
  }

  flush(gi: Phase2VoxelGiProducer, budget: number): boolean {
    if (this.pendingBricks.length === 0 || !gi.uploadBrick || budget <= 0) return false;
    let uploaded = 0;
    while (this.pendingBricks.length > 0 && uploaded < budget) {
      const item = this.pendingBricks.shift()!;
      if (!this.isEntryCurrent(item.key, item, gi)) continue;
      const slot = gi.uploadBrick(item.brick);
      if (slot < 0) continue;
      let list = this.chunkBricks.get(item.key);
      if (!list) {
        list = [];
        this.chunkBricks.set(item.key, list);
      }
      list.push([item.brick.cx, item.brick.cy, item.brick.cz]);
      this.brickSlots.set(giBrickKey(item.brick.cx, item.brick.cy, item.brick.cz), {
        cx: item.brick.cx,
        cy: item.brick.cy,
        cz: item.brick.cz,
        slot,
      });
      uploaded += 1;
    }
    return uploaded > 0;
  }

  drainAll(gi: Phase2VoxelGiProducer): boolean {
    if (this.pendingBricks.length > 1) this.pendingBricks.sort(comparePendingBricks);
    return this.flush(gi, Infinity);
  }

  writeLayout(gi: Phase2VoxelGiProducer, uniforms: Phase2GiUniforms): void {
    const ext = gi.getAtlasLayout?.();
    const def = VOXEL_GI_DEFAULT_ATLAS_LAYOUT;
    const ov = this.layoutOverride;
    uniforms.uAshfoxGiGrid.value.set(
      ext?.brickCore ?? ov.brickCore ?? def.brickCore,
      ext?.brickHalo ?? ov.brickHalo ?? def.brickHalo,
      ext?.cellScaleM ?? ov.cellScaleM ?? def.cellScaleM,
      ext?.atlasCols ?? ov.atlasCols ?? def.atlasCols,
    );
    const origin = ext?.origin ?? ov.origin ?? def.origin;
    const keys = uniforms.uAshfoxGiBrickKeys.value;
    const entries = [...this.brickSlots.values()];
    if (entries.length > 1) entries.sort((a, b) => a.cx - b.cx || a.cy - b.cy || a.cz - b.cz);
    let count = 0;
    for (const entry of entries) {
      if (count >= GI_MAX_BRICKS) break;
      keys[count]!.set(entry.cx, entry.cy, entry.cz, entry.slot);
      count += 1;
    }
    uniforms.uAshfoxGiOrigin.value.set(origin[0], origin[1], origin[2], count);
  }
}

class GiAtlasPacker {
  private target: THREE.WebGLRenderTarget | null = null;
  private geo: THREE.PlaneGeometry | null = null;
  private mat: THREE.ShaderMaterial | null = null;
  private scene: THREE.Scene | null = null;
  private cam: THREE.OrthographicCamera | null = null;

  pack(gi: Phase2VoxelGiProducer, renderer: THREE.WebGLRenderer): THREE.WebGLRenderTarget {
    const w = Math.max(1, gi.atlasWidth);
    const h = Math.max(1, gi.atlasHeight);
    if (!this.target || this.target.width !== w || this.target.height !== h) {
      this.target?.dispose();
      this.target = new THREE.WebGLRenderTarget(w, h, {
        type: THREE.HalfFloatType,
        format: THREE.RGBAFormat,
        minFilter: THREE.NearestFilter,
        magFilter: THREE.NearestFilter,
        wrapS: THREE.ClampToEdgeWrapping,
        wrapT: THREE.ClampToEdgeWrapping,
        depthBuffer: false,
        stencilBuffer: false,
        generateMipmaps: false,
      });
    }
    if (!this.mat || !this.scene || !this.cam) {
      this.geo = new THREE.PlaneGeometry(2, 2);
      this.mat = new THREE.ShaderMaterial({
        uniforms: {
          uSrcShR: { value: null },
          uSrcShG: { value: null },
          uSrcShB: { value: null },
          uSrcGeomOpacity: { value: null },
        },
        vertexShader: GI_PACK_VERT,
        fragmentShader: GI_PACK_FRAG,
        depthTest: false,
        depthWrite: false,
        toneMapped: false,
      });
      const quad = new THREE.Mesh(this.geo, this.mat);
      quad.frustumCulled = false;
      this.scene = new THREE.Scene();
      this.scene.add(quad);
      this.cam = new THREE.OrthographicCamera(-1, 1, 1, -1, 0, 1);
    }
    const tex = gi.getTextures();
    this.mat.uniforms.uSrcShR!.value = tex.shR;
    this.mat.uniforms.uSrcShG!.value = tex.shG;
    this.mat.uniforms.uSrcShB!.value = tex.shB;
    this.mat.uniforms.uSrcGeomOpacity!.value = tex.geomOpacity;
    const prevTarget = renderer.getRenderTarget();
    const prevFace = renderer.getActiveCubeFace();
    const prevMip = renderer.getActiveMipmapLevel();
    const prevAutoClear = renderer.autoClear;
    try {
      renderer.autoClear = false;
      renderer.setRenderTarget(this.target);
      renderer.render(this.scene, this.cam);
    } finally {
      renderer.autoClear = prevAutoClear;
      renderer.setRenderTarget(prevTarget, prevFace, prevMip);
    }
    return this.target;
  }

  dispose(): void {
    this.target?.dispose();
    this.target = null;
    this.geo?.dispose();
    this.geo = null;
    this.mat?.dispose();
    this.mat = null;
    this.scene = null;
    this.cam = null;
  }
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
  let hasRootMatrix = false;
  let currentTier: LookQualityTier = ctx.tier;
  let giDirty = false;
  let giNeedsBind = false;
  let giWasActive = false;
  let lastBrickCount = 0;
  let disposed = false;
  let lastSsrTex: THREE.Texture | null = null;
  let lastSsrWeight = 0;

  const giUniforms: Phase2GiUniforms = {
    uAshfoxGiPacked: { value: null },
    uAshfoxGiAtlasSize: {
      value: new THREE.Vector2(runtime.voxelGi?.atlasWidth ?? 1, runtime.voxelGi?.atlasHeight ?? 1),
    },
    uAshfoxGiReady: { value: 0 },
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
  };

  const resolveActiveGi = (): Phase2VoxelGiProducer | undefined =>
    disposed || currentTier === 'mobile'
      ? undefined
      : (getWorldVoxelGiPass(ctx.root) ?? runtime.voxelGi);

  const markGiDirty = (): void => {
    giDirty = true;
  };

  const deactivateGi = (disposePacker: boolean): void => {
    giUniforms.uAshfoxGiReady.value = 0;
    giUniforms.uAshfoxGiPacked.value = null;
    giUniforms.uAshfoxGiOrigin.value.w = 0;
    for (const mat of boundGiShaderMats) syncUniformMap(mat.uniforms, giUniforms, GI_UNIFORM_KEYS);
    if (disposePacker) packer.dispose();
    giWasActive = false;
    giDirty = false;
    giNeedsBind = false;
    lastBrickCount = 0;
  };

  const resetGiTracking = (nextReplayed?: Phase2VoxelGiProducer): void => {
    hasRootMatrix = false;
    giUniforms.uAshfoxGiOrigin.value.w = 0;
    residency.reset(nextReplayed);
  };

  const onChunkUnload = (key: string): void => {
    const gi = resolveActiveGi();
    if (!residency.unload(key, gi)) return;
    giDirty = true;
    if ((!gi || gi.activeBrickCount() === 0) && giWasActive) deactivateGi(false);
  };

  const onChunkCommit = (chunk: Phase2VoxelGiChunkInput): void => {
    const gi = resolveActiveGi();
    if (residency.commit(chunk, gi, resolveActiveGi, markGiDirty)) giDirty = true;
    if (gi && giWasActive) giNeedsBind = true;
  };

  const syncActiveGiChange = (gi: Phase2VoxelGiProducer): void => {
    if (residency.replayedGi === gi) return;
    resetGiTracking(gi);
    lastBrickCount = 0;
    giDirty = true;
    giNeedsBind = true;
    residency.replay(ctx.getResidentChunks?.(), onChunkCommit);
  };

  if (runtime.voxelGi && currentTier !== 'mobile') {
    residency.replayedGi = runtime.voxelGi;
    residency.replay(ctx.getResidentChunks?.(), onChunkCommit);
  }

  const syncGi = (scene: THREE.Scene): void => {
    const gi = resolveActiveGi();
    if (!gi) {
      if (giWasActive || residency.replayedGi) deactivateGi(true);
      residency.replayedGi = undefined;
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
    if (count === 0 || !ctx.renderer) {
      if (giWasActive) deactivateGi(false);
      return;
    }
    if (!hasRootMatrix || !sameMatrix4(lastRootMatrix, ctx.root.matrixWorld)) {
      lastRootMatrix.copy(ctx.root.matrixWorld);
      giUniforms.uAshfoxGiInvWorld.value.copy(lastRootMatrix).invert();
      hasRootMatrix = true;
    }
    if (!giDirty && !giNeedsBind && giWasActive) return;
    if (giDirty) {
      residency.writeLayout(gi, giUniforms);
      gi.propagate();
      const packed = packer.pack(gi, ctx.renderer);
      giUniforms.uAshfoxGiPacked.value = packed.texture;
      giUniforms.uAshfoxGiAtlasSize.value.set(packed.width, packed.height);
      giUniforms.uAshfoxGiReady.value = 1;
      giDirty = residency.hasPending();
      giWasActive = true;
    }
    giNeedsBind = false;
    scene.traverse((obj) => {
      if (!(obj instanceof THREE.Mesh)) return;
      const mats = Array.isArray(obj.material) ? obj.material : [obj.material];
      for (const mat of mats) {
        if (!mat || !mat.visible) continue;
        if (mat instanceof THREE.ShaderMaterial) {
          boundGiShaderMats.add(mat);
          syncUniformMap(mat.uniforms, giUniforms, GI_UNIFORM_KEYS);
        } else if (mat instanceof THREE.MeshStandardMaterial && !mat.transparent) {
          installGiHook(mat, giUniforms, hookedGiMats);
        }
      }
    });
  };

  const whenGiSettled = async (scene: THREE.Scene): Promise<void> => {
    while (true) {
      const gi = resolveActiveGi();
      if (!gi) {
        syncGi(scene);
        return;
      }
      syncActiveGiChange(gi);
      if (residency.hasInFlight(gi)) {
        await residency.wait();
        continue;
      }
      residency.throwIfFailed(gi);
      if (ctx.renderer && residency.drainAll(gi)) giDirty = true;
      syncGi(scene);
      return;
    }
  };

  const syncSun = (
    renderer: THREE.WebGLRenderer,
    scene: THREE.Scene,
    csm: ThreeCsm | null,
  ): void => {
    const sun = runtime.sunVisibility;
    if (!sun || disposed) return;
    if (csm && sun.active) sun.syncCascadeDepth(renderer, csm);
    scene.traverse((obj) => {
      if (!(obj instanceof THREE.Mesh) || obj === sun.hookObject) return;
      const mats = Array.isArray(obj.material) ? obj.material : [obj.material];
      for (const mat of mats) {
        if (mat instanceof THREE.ShaderMaterial) {
          boundSunShaderMats.add(mat);
          syncUniformMap(mat.uniforms, sun.uniforms, SUN_UNIFORM_KEYS);
        }
      }
    });
  };

  const onInvalidate = (): void => {
    lastSsrTex = null;
    lastSsrWeight = 0;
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
    setTier(tier) {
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
        lastBrickCount = 0;
        const created = runtime.replaceVoxelGi(tier);
        residency.replayedGi = created;
        giDirty = true;
        giNeedsBind = true;
        if (created) residency.replay(ctx.getResidentChunks?.(), onChunkCommit);
      } else {
        const gi = resolveActiveGi();
        if (gi && prevTier !== tier) {
          gi.setTier(tier);
          giDirty = true;
          giNeedsBind = true;
          if (prevTier === 'mobile') {
            residency.replayedGi = gi;
            residency.replay(ctx.getResidentChunks?.(), onChunkCommit);
          }
        }
      }
      runtime.replaceSunVisibility?.(tier);
      residency.wake();
    },
    onInvalidate,
    onChunkCommit,
    onChunkUnload,
    registerVoxelGi(pass) {
      if (pass) registerWorldVoxelGiPass(ctx.root, pass);
      else clearWorldVoxelGiPass(ctx.root);
      const gi = resolveActiveGi();
      if (gi) {
        syncActiveGiChange(gi);
      } else if (residency.replayedGi) {
        resetGiTracking();
        if (giWasActive) deactivateGi(true);
      }
      residency.wake();
    },
    resolveGiAtlasTexel(slot, px, py, pz) {
      const core = giUniforms.uAshfoxGiGrid.value.x;
      const halo = giUniforms.uAshfoxGiGrid.value.y;
      const cols = giUniforms.uAshfoxGiGrid.value.w;
      return resolveVoxelGiAtlasTexel(slot, px, py, pz, {
        brickStride: core + halo * 2,
        atlasCols: cols,
      });
    },
    updateAtmosphere(csm, sunDir, sunColor, sunIntensity, clouds, renderer) {
      if (disposed || !runtime.sunVisibility) return;
      runtime.sunVisibility.updateFromAtmosphere(
        csm,
        0b1111,
        sunDir,
        sunColor,
        sunIntensity,
        clouds,
        renderer,
      );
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
    dispose() {
      if (disposed) return;
      disposed = true;
      resetGiTracking();
      onInvalidate();
      deactivateGi(true);
      boundGiShaderMats.clear();
      if (hookedGiMats.size > 0) {
        const hooks = threeAdapter().materialHooks;
        for (const [mat, prior] of hookedGiMats) {
          hooks.install(mat, prior);
          delete (mat.userData as GiHookState).__ashfoxGiBound;
          mat.needsUpdate = true;
        }
        hookedGiMats.clear();
      }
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
    },
  };
}
