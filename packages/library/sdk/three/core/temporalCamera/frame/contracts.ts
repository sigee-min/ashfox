/**
 * Pure leaf type contracts and constants for Phase 2 producer bindings.
 */
import * as THREE from 'three';
import type { LookQualityTier } from '../../../../spec/look';
import type { VoxelRayChunkPayload, VoxelRayTier } from '../../../../spec/voxelGi';
import type { ThreeCsm } from '../../adapter';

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
  readonly rayBinPath?: string;
  readonly rayBrickCount?: number;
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
  readonly rayBinPath?: string;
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

export interface VoxelGiVolumeDiagnostics {
  readonly format: string;
  readonly reason: string;
  readonly width: number;
  readonly height: number;
  readonly depth: number;
  readonly mipLevels: number;
  readonly bounces: number;
  readonly estimatedBytes: number;
  readonly byteCeiling: number;
  readonly activeBricks: number;
  readonly lastSolveMs: number;
  readonly solveCount: number;
  readonly originBrick: readonly number[];
}

/** The point the window of ray bricks stands at, in the frame the bricks are stated in. */
export interface VoxelRayEye {
  readonly x: number;
  readonly y: number;
  readonly z: number;
}

export interface VoxelRayGridDiagnostics {
  readonly tier: VoxelRayTier;
  readonly enabled: boolean;
  readonly maxSteps: number;
  readonly maxReachM: number;
  readonly giRays: number;
  readonly areaShadowRays: number;
  readonly maxBricks: number;
  readonly activeBricks: number;
  readonly emptyBricks: number;
  readonly pendingBricks: number;
  /** Occupied bricks without a place: outside the window, and past the places of the tier. */
  readonly outsideBricks: number;
  readonly unplacedBricks: number;
  readonly pendingBytes: number;
  readonly residentBytes: number;
  readonly dirtyBricksPerFrame: number;
  readonly lastFrameWrites: number;
  readonly textureUploadBytes: number;
  readonly lastTextureUploadBytes: number;
  readonly originBrick: readonly [number, number, number];
  readonly uploadCount: number;
  readonly peakDirtyBatch: number;
}

export interface Phase2VoxelGiProducer {
  readonly atlasWidth: number;
  readonly atlasHeight: number;
  readonly estimatedBytes: number;
  readonly activeBrickCount: () => number;
  readonly getTextures: () => {
    readonly shR: THREE.Texture;
    readonly shG: THREE.Texture;
    readonly shB: THREE.Texture;
    readonly geomOpacity: THREE.Texture;
  };
  readonly getPackedTexture?: () => THREE.Texture | null;
  readonly getPackedRadianceDecode?: () => number;
  readonly getVolumeDiagnostics?: () => VoxelGiVolumeDiagnostics;
  readonly setBounceCount?: (bounces: number) => void;
  readonly uploadBrick?: (brick: Phase2VoxelGiBrick) => number;
  readonly evictBrick?: (cx: number, cy: number, cz: number) => boolean;
  readonly getAtlasLayout?: () => Partial<Phase2VoxelGiAtlasLayout>;
  readonly decodeChunk?: Phase2VoxelGiChunkDecoder;
  readonly decodeRayChunk?: (
    input: Phase2VoxelGiChunkInput,
  ) => Promise<VoxelRayChunkPayload | null>;
  readonly commitRayChunk?: (
    owner: string,
    payload: VoxelRayChunkPayload,
    chunkSpanM: number,
    originX: number,
    originZ: number,
  ) => void;
  readonly flushRayBricks?: (eye?: VoxelRayEye) => number;
  readonly unloadRayChunk?: (owner: string) => boolean;
  readonly markRayRestored?: () => void;
  readonly syncRayUniforms?: (uniforms: Phase2RayUniforms) => void;
  readonly getRayDiagnostics?: () => VoxelRayGridDiagnostics;
  readonly propagate: () => void;
  readonly setTier: (tier: 'balanced' | 'high' | 'ultra') => void;
  readonly dispose: () => void;
}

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
  readonly compileOpaque: (renderer: THREE.WebGLRenderer) => Iterable<THREE.Material>;
  readonly presentOpaque: (renderer: THREE.WebGLRenderer) => void;
  readonly dispose: () => void;
}

export interface Phase2ProducerFactoryContext {
  readonly roomField?: {
    readonly texture: THREE.DataTexture | null;
    readonly cell: number;
    readonly frame: THREE.Matrix4;
  };
  readonly root: THREE.Group;
  readonly renderer?: THREE.WebGLRenderer;
  readonly tier: LookQualityTier;
  readonly getResidentChunks?: () => readonly Phase2VoxelGiChunkInput[];
  /** Where the eye stands in the frame of `root`, read each frame; the ray bricks follow it. */
  readonly eye?: VoxelRayEye;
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

export interface Phase2GiUniforms {
  readonly uAshfoxGiPacked: { value: THREE.Texture | null };
  readonly uAshfoxGiAtlasSize: { value: THREE.Vector2 };
  readonly uAshfoxGiReady: { value: number };
  readonly uAshfoxGiRadianceDecode: { value: number };
  readonly uAshfoxGiGrid: { value: THREE.Vector4 };
  readonly uAshfoxGiOrigin: { value: THREE.Vector4 };
  readonly uAshfoxGiInvWorld: { value: THREE.Matrix4 };
  readonly uAshfoxGiBrickKeys: { value: THREE.Vector4[] };
}

export interface Phase2RayUniforms {
  readonly uAshfoxRayIndirection3D: { value: THREE.Data3DTexture };
  readonly uAshfoxRayGeom3D: { value: THREE.Data3DTexture };
  readonly uAshfoxRayEmissive3D: { value: THREE.Data3DTexture };
  readonly uAshfoxRayOriginBrick: { value: THREE.Vector3 };
  readonly uAshfoxRayIndirSize: { value: THREE.Vector3 };
  readonly uAshfoxRayPoolBricks: { value: THREE.Vector3 };
  readonly uAshfoxRayReady: { value: number };
  readonly uAshfoxRayMaxSteps: { value: number };
  readonly uAshfoxRayMaxReach: { value: number };
  readonly uAshfoxRayGiRays: { value: number };
  readonly uAshfoxRayShadowRays: { value: number };
  readonly uAshfoxRaySkyBounce: { value: THREE.Vector3 };
  readonly uAshfoxRayGroundBounce: { value: THREE.Vector3 };
  readonly uAshfoxAreaLightCount: { value: number };
  readonly uAshfoxAreaLightPosRadius: { value: THREE.Vector4[] };
  readonly uAshfoxAreaLightColorExt: { value: THREE.Vector4[] };
}

export interface Phase2AreaLightInput {
  readonly x: number;
  readonly y: number;
  readonly z: number;
  readonly r: number;
  readonly g: number;
  readonly b: number;
  readonly intensity: number;
  readonly radiusM: number;
  readonly extentM: number;
  readonly shadow: boolean;
}

export interface PreparedBricks {
  readonly light: Awaited<ReturnType<Phase2VoxelGiChunkDecoder>>;
  readonly ray: VoxelRayChunkPayload | null | undefined;
}

export interface Phase2ProducerBundle {
  readonly roomField?: Phase2ProducerFactoryContext['roomField'];
  readonly ids: readonly string[];
  readonly voxelGi?: Phase2VoxelGiProducer;
  readonly sunVisibility?: Phase2SunVisibilityProducer;
  readonly depthSurface?: Phase2DepthSurfaceProducer;
  readonly giUniforms: Phase2GiUniforms;
  readonly rayUniforms: Phase2RayUniforms;
  readonly setRayBounce: (
    skyLinear: readonly [number, number, number],
    groundLinear: readonly [number, number, number],
  ) => void;
  readonly setAreaLights: (lights: readonly Phase2AreaLightInput[]) => void;
  readonly isDisposed: () => boolean;
  readonly setTier: (tier: LookQualityTier) => void;
  readonly onInvalidate: () => void;
  readonly onChunkCommit: (chunk: Phase2VoxelGiChunkInput, prepared?: PreparedBricks) => void;
  readonly flushChanges: () => void;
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
  /** Hooks GI into new materials at once, so that they compile with it before their first draw. */
  readonly hookGi: (object: THREE.Object3D) => void;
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

export const VOXEL_GI_DEFAULT_ATLAS_LAYOUT: Phase2VoxelGiAtlasLayout = Object.freeze({
  brickCore: 8,
  brickHalo: 1,
  brickStride: 10,
  atlasCols: 8,
  atlasRows: 8,
  cellScaleM: 1,
  origin: Object.freeze([0, 0, 0] as const),
});

export const GI_MAX_BRICKS = 64;
export const GI_DIRTY_BRICKS_PER_FRAME: Readonly<
  Record<Exclude<LookQualityTier, 'mobile'>, number>
> = {
  balanced: 4,
  high: 8,
  ultra: 16,
};

/** Resolves the 2D tiled slice atlas texel for a padded brick cell `(px, py, pz)`. */
export function resolveVoxelGiAtlasTexel(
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

export const giBrickKey = (cx: number, cy: number, cz: number): string =>
  `${Math.trunc(cx)}:${Math.trunc(cy)}:${Math.trunc(cz)}`;

export const MAX_AREA_LIGHTS = 8;

export const makeNearest3DTex = (
  data: Uint8Array,
  w: number,
  h: number,
  d: number,
): THREE.Data3DTexture => {
  const tex = new THREE.Data3DTexture(data, w, h, d);
  tex.format = THREE.RGBAFormat;
  tex.type = THREE.UnsignedByteType;
  tex.minFilter = THREE.NearestFilter;
  tex.magFilter = THREE.NearestFilter;
  tex.wrapS = THREE.ClampToEdgeWrapping;
  tex.wrapT = THREE.ClampToEdgeWrapping;
  tex.wrapR = THREE.ClampToEdgeWrapping;
  tex.generateMipmaps = false;
  tex.unpackAlignment = 1;
  tex.needsUpdate = true;
  return tex;
};

export const createEmptyRay3DTex = (): THREE.Data3DTexture =>
  makeNearest3DTex(new Uint8Array(4), 1, 1, 1);

export const createVoxelRayUniforms = (fallback3D: THREE.Data3DTexture): Phase2RayUniforms => ({
  uAshfoxRayIndirection3D: { value: fallback3D },
  uAshfoxRayGeom3D: { value: fallback3D },
  uAshfoxRayEmissive3D: { value: fallback3D },
  uAshfoxRayOriginBrick: { value: new THREE.Vector3(0, 0, 0) },
  uAshfoxRayIndirSize: { value: new THREE.Vector3(1, 1, 1) },
  uAshfoxRayPoolBricks: { value: new THREE.Vector3(1, 1, 1) },
  uAshfoxRayReady: { value: 0 },
  uAshfoxRayMaxSteps: { value: 0 },
  uAshfoxRayMaxReach: { value: 0 },
  uAshfoxRayGiRays: { value: 0 },
  uAshfoxRayShadowRays: { value: 0 },
  uAshfoxRaySkyBounce: { value: new THREE.Vector3(0.36, 0.42, 0.56) },
  uAshfoxRayGroundBounce: { value: new THREE.Vector3(0.22, 0.2, 0.18) },
  uAshfoxAreaLightCount: { value: 0 },
  uAshfoxAreaLightPosRadius: {
    value: Array.from({ length: MAX_AREA_LIGHTS }, () => new THREE.Vector4()),
  },
  uAshfoxAreaLightColorExt: {
    value: Array.from({ length: MAX_AREA_LIGHTS }, () => new THREE.Vector4()),
  },
});

/** Zero-alloc sync of 1 m voxel DDA uniforms onto a material; resets 3D samplers to `fallback3D` when inactive. */
export const syncRayTraceUniforms = (
  dst: Record<string, THREE.IUniform>,
  ray: Phase2RayUniforms | undefined,
  fallback3D: THREE.Data3DTexture,
): void => {
  if (!ray || ray.uAshfoxRayReady.value <= 0.5) {
    dst.uAshfoxRayIndirection3D!.value = fallback3D;
    dst.uAshfoxRayGeom3D!.value = fallback3D;
    dst.uAshfoxRayEmissive3D!.value = fallback3D;
    dst.uAshfoxRayReady!.value = 0;
    if (dst.uAshfoxAreaLightCount) dst.uAshfoxAreaLightCount.value = 0;
    return;
  }
  dst.uAshfoxRayIndirection3D!.value = ray.uAshfoxRayIndirection3D.value;
  dst.uAshfoxRayGeom3D!.value = ray.uAshfoxRayGeom3D.value;
  dst.uAshfoxRayEmissive3D!.value = ray.uAshfoxRayEmissive3D.value;
  (dst.uAshfoxRayOriginBrick!.value as THREE.Vector3).copy(ray.uAshfoxRayOriginBrick.value);
  (dst.uAshfoxRayIndirSize!.value as THREE.Vector3).copy(ray.uAshfoxRayIndirSize.value);
  (dst.uAshfoxRayPoolBricks!.value as THREE.Vector3).copy(ray.uAshfoxRayPoolBricks.value);
  dst.uAshfoxRayReady!.value = ray.uAshfoxRayReady.value;
  dst.uAshfoxRayMaxSteps!.value = ray.uAshfoxRayMaxSteps.value;
  dst.uAshfoxRayMaxReach!.value = ray.uAshfoxRayMaxReach.value;
  if (dst.uAshfoxRayGiRays) dst.uAshfoxRayGiRays.value = ray.uAshfoxRayGiRays.value;
  if (dst.uAshfoxRayShadowRays) dst.uAshfoxRayShadowRays.value = ray.uAshfoxRayShadowRays.value;
  (dst.uAshfoxRaySkyBounce!.value as THREE.Vector3).copy(ray.uAshfoxRaySkyBounce.value);
  (dst.uAshfoxRayGroundBounce!.value as THREE.Vector3).copy(ray.uAshfoxRayGroundBounce.value);
  if (dst.uAshfoxAreaLightCount) {
    dst.uAshfoxAreaLightCount.value = ray.uAshfoxAreaLightCount.value;
    dst.uAshfoxAreaLightPosRadius!.value = ray.uAshfoxAreaLightPosRadius.value;
    dst.uAshfoxAreaLightColorExt!.value = ray.uAshfoxAreaLightColorExt.value;
  }
};
