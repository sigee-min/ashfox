import type { RegionalMaterialExtras } from '../../../../../../packages/library/sdk/spec/regionalIndex';
import { CHANNEL_ENTRY_ATTRIBUTE } from '../../../../../library/sdk/spec/channels';
import type { ResolvedCamera } from '../../../../../../packages/library/sdk/spec/camera';
import type { ResolvedLook } from '../../../../../../packages/library/sdk/spec/look';
import { POM_BOUNDS_ATTRIBUTE } from '../../../../../../packages/library/sdk/spec/surface';
import {
  WORLD_LIGHT_ST_ATTRIBUTE,
  WORLD_SKY_EDGE_ATTRIBUTE,
} from '../../../../../../packages/library/sdk/spec/lightBake';
import type { LodMandatory } from '../../../model/compiled';
import type { HooksDocument } from '../../../hooks/contract';
import type { ModelArmorMeta, ModelRigMeta } from '../../../hooks/armor/contract';
import type { JointBinding } from '../../../model/joint';
import type { AnimationClip, BoneNode, AssetId } from '../../../model';
import type { TextureMapRole } from '../../../model/texture';
import type { ResolvedBlob } from '../../contract';
import type { MeshoptViewSpec } from './mesh/meshoptSpec';

export interface MegaAtlasRect {
  readonly u0: number;
  readonly v0: number;
  readonly uSpan: number;
  readonly vSpan: number;
}
import type { Gltf2ExportProfile } from '../../../model/exportFormat';
import type { TextureMagFilter, TextureMinFilter } from '../../../model/textureFilter';

export type GltfExtensionName =
  | 'EXT_meshopt_compression'
  | 'KHR_mesh_quantization'
  | 'EXT_mesh_gpu_instancing'
  | 'KHR_texture_transform'
  | 'KHR_materials_specular'
  | 'KHR_materials_unlit';

type AshfoxRenderRole =
  | 'terrain'
  | 'water'
  | NonNullable<RegionalMaterialExtras['ashfoxRole']>
  | 'structure_shell'
  | 'window_backing'
  | 'interior_props'
  | 'horizon';

interface GltfAsset {
  version: Gltf2ExportProfile['version'];
  generator: string;
  copyright?: string;
}

interface GltfBuffer {
  byteLength: number;
  uri?: string;
}

export interface GltfBufferView {
  buffer: number;
  byteOffset?: number;
  byteLength: number;
  byteStride?: number;
  target?: 34962 | 34963;
  extensions?: {
    EXT_meshopt_compression: MeshoptViewSpec & {
      buffer: number;
      byteOffset: number;
      byteLength: number;
    };
  };
}

export interface GltfAccessor {
  bufferView: number;
  byteOffset?: number;
  componentType: 5120 | 5121 | 5122 | 5123 | 5125 | 5126;
  normalized?: boolean;
  count: number;
  type: 'SCALAR' | 'VEC2' | 'VEC3' | 'VEC4' | 'MAT4';
  min?: number[];
  max?: number[];
}

/** Compiler-only provenance. Symbol keys cannot become glTF properties. */
export const TRIANGLE_OWNERS = Symbol('triangleOwners');
export interface FaceOwner {
  readonly trim?: readonly (readonly [number, number, number])[];
  readonly key: string;
  readonly emits: boolean;
  readonly exclude: boolean;
  readonly joints?: readonly number[];
}
export type TriangleOwners = (FaceOwner | undefined)[];

export interface GltfPrimitive {
  [TRIANGLE_OWNERS]?: TriangleOwners;
  attributes: {
    POSITION: number;
    NORMAL?: number;
    TANGENT?: number;
    TEXCOORD_0?: number;
    TEXCOORD_1?: number;
    [POM_BOUNDS_ATTRIBUTE]?: number;
    [WORLD_LIGHT_ST_ATTRIBUTE]?: number;
    [WORLD_SKY_EDGE_ATTRIBUTE]?: number;
    _WATER_DEPTH?: number;
    _WATER_CASCADE?: number;
    COLOR_0?: number;
    [CHANNEL_ENTRY_ATTRIBUTE]?: number;
    JOINTS_0?: number;
    WEIGHTS_0?: number;
  };
  indices?: number;
  material?: number;
  mode?: 4;
}

interface GltfMeshExtras {
  ashfoxTrim?: string;
  ashfoxRole?: AshfoxRenderRole;
  ashfoxCastShadow?: boolean;
}

export interface GltfMesh {
  name?: string;
  primitives: GltfPrimitive[];
  extras?: GltfMeshExtras;
}

interface GltfExtMeshGpuInstancing {
  attributes: {
    TRANSLATION: number;
    ROTATION?: number;
    SCALE?: number;
  };
}

export interface GltfAshfoxLodExtras {
  distances: readonly number[];
  sphere: readonly [number, number, number, number];
  hysteresis: number;
}

interface GltfNodeExtensions {
  EXT_mesh_gpu_instancing?: GltfExtMeshGpuInstancing;
}

interface GltfNodeExtras {
  ashfoxId?: string;
  ashfoxKind?:
    | 'bone'
    | 'cube'
    | 'plane'
    | 'taper'
    | 'wedge'
    | 'cylinder'
    | 'locator'
    | 'vfx_element'
    | 'vfx_burst';
  visible?: boolean;
  ashfoxTags?: string[];
  ashfoxPatch?: { mask: number; value: number };
  ashfoxTier?: 0 | 1 | 2;
  ashfoxRole?: AshfoxRenderRole;
  ashfoxCastShadow?: boolean;
  ashfoxLod?: GltfAshfoxLodExtras;
  ashfoxMandatory?: LodMandatory;
  cullDistanceM?: number;
  castShadowInWorld?: boolean;
  ashfoxCanonicalFrame?: BoneNode['canonicalFrame'];
  ashfox?: JointBinding & {
    readonly limits?: BoneNode['limits'];
    readonly id?: string;
    readonly parentId?: string | null;
    readonly hook?: Readonly<Record<string, unknown>>;
    readonly hooks?: HooksDocument;
    readonly hitzone?: Readonly<Record<string, unknown>>;
    readonly weapon?: Readonly<Record<string, unknown>>;
    readonly rig?: ModelRigMeta;
    readonly armor?: ModelArmorMeta;
  };
}

export interface GltfNode {
  name?: string;
  mesh?: number;
  skin?: number;
  children?: number[];
  translation?: [number, number, number];
  rotation?: readonly [number, number, number, number];
  scale?: [number, number, number];
  extensions?: GltfNodeExtensions;
  extras?: GltfNodeExtras;
}

export interface GltfSkin {
  name?: string;
  inverseBindMatrices?: number;
  skeleton?: number;
  joints: number[];
}

interface GltfExternalImage {
  uri: string;
  mimeType?: string;
  name?: string;
}

interface GltfEmbeddedImage {
  bufferView: number;
  mimeType: 'image/png' | 'image/jpeg';
  name?: string;
}

export type GltfImage = GltfExternalImage | GltfEmbeddedImage;

export interface GltfTexture {
  sampler?: number;
  source: number;
  name?: string;
}

export interface GltfSampler {
  magFilter: TextureMagFilter;
  /** 9728/9729 NEAREST/LINEAR; 9986 NEAREST_MIPMAP_LINEAR (crisp texels, blended mip levels). */
  minFilter: TextureMinFilter | 9986;
  /** 10497 REPEAT; 33071 CLAMP_TO_EDGE (a texture covering exactly one mesh, such as a chunk macro). */
  wrapS: 10497 | 33071;
  wrapT: 10497 | 33071;
}

export interface GltfKhrTextureTransform {
  offset?: [number, number];
  rotation?: number;
  scale?: [number, number];
  texCoord?: number;
}

export interface GltfTextureInfo {
  index: number;
  texCoord?: number;
  extensions?: {
    KHR_texture_transform?: GltfKhrTextureTransform;
  };
}

export interface GltfMaterial {
  name?: string;
  pbrMetallicRoughness: {
    baseColorTexture?: GltfTextureInfo;
    baseColorFactor?: [number, number, number, number];
    metallicRoughnessTexture?: GltfTextureInfo;
    metallicFactor: number;
    roughnessFactor: number;
  };
  normalTexture?: GltfTextureInfo & { scale?: number };
  occlusionTexture?: GltfTextureInfo & { strength?: number };
  emissiveTexture?: GltfTextureInfo;
  emissiveFactor?: [number, number, number];
  alphaMode?: 'MASK' | 'BLEND';
  alphaCutoff?: number;
  doubleSided?: boolean;
  extensions?: {
    KHR_materials_specular?: { specularFactor: number };
    KHR_materials_unlit?: Record<string, never>;
  };
  extras?: {
    ashfoxPatches?: {
      mask: number;
      value: number;
      rect: readonly number[];
      offset: readonly number[];
    }[];
    ashfoxBlendMode?: 'additive' | 'blend';
    ashfoxChannels?: { index: number; size: readonly [number, number] };
  } & RegionalMaterialExtras &
    Readonly<Record<string, unknown>>;
}

interface GltfAnimationSampler {
  input: number;
  output: number;
  interpolation?: 'LINEAR' | 'STEP';
}

interface GltfAnimationChannel {
  sampler: number;
  target: {
    node: number;
    path: 'translation' | 'rotation' | 'scale';
  };
}

export interface GltfAnimation {
  name?: string;
  samplers: GltfAnimationSampler[];
  channels: GltfAnimationChannel[];
  extras?: {
    ashfoxActions?: readonly string[];
    ashfoxLabel?: string;
    ashfoxPurpose?: AnimationClip['purpose'];
    ashfoxLoop: 'once' | 'loop' | 'hold_on_last_frame';
    ashfoxDurationSeconds: number;
    ashfoxTravel?: import('../../../../../library/sdk/language/motion').TravelCurve;
    ashfoxFps: number;
    ashfoxCues?: readonly import('../../../../../library/sdk/language/motion').CueBoundary[];
  };
}

export interface GltfDocument {
  asset: GltfAsset;
  extensionsUsed?: GltfExtensionName[];
  extensionsRequired?: GltfExtensionName[];
  scene: 0;
  scenes: Array<{
    name?: string;
    nodes: number[];
    extras?: {
      readonly ashfox?: {
        readonly rig?: ModelRigMeta;
        readonly armor?: ModelArmorMeta;
      };
    };
  }>;
  nodes: GltfNode[];
  buffers?: GltfBuffer[];
  bufferViews?: GltfBufferView[];
  accessors?: GltfAccessor[];
  meshes?: GltfMesh[];
  skins?: GltfSkin[];
  images?: GltfImage[];
  samplers?: GltfSampler[];
  textures?: GltfTexture[];
  materials?: GltfMaterial[];
  animations?: GltfAnimation[];
  extras?: {
    readonly ashfox?: {
      readonly states?: import('../../../model/compiled').CompiledModel['states'];
      readonly channels?: import('../../../../../library/sdk/spec/channels').ChannelLayout;
      readonly camera?: ResolvedCamera;
      readonly look?: ResolvedLook;
      readonly hooks?: HooksDocument;
      readonly weapon?: Readonly<Record<string, unknown>>;
      readonly rig?: ModelRigMeta;
      readonly armor?: ModelArmorMeta;
    };
  };
}

/** One target-local primitive batch before scene assembly. */
export interface GltfPrimitiveData {
  colors?: ArrayLike<number>;
  positions: ArrayLike<number>;
  normals: ArrayLike<number>;
  uvs?: ArrayLike<number>;
  joints?: ArrayLike<number>;
  material?: number;
  indices: ArrayLike<number>;
  owner?: FaceOwner;
  sourceNodeId?: string;
}

export interface GltfBuildOptions {
  readonly budget?: import('../../../model/compiled').ModelBudget;
  readonly owners?: ReadonlyMap<string, FaceOwner>;
  readonly preservePartNodes?: boolean;
  readonly deferVertexCache?: boolean;
  resolvedTextures?: ReadonlyMap<AssetId, ResolvedBlob>;
}

interface GltfAtlasMeta {
  readonly materialByTextureId: ReadonlyMap<string, number>;
  readonly singleSidedMaterialByTextureId: ReadonlyMap<string, number>;
  readonly uvRectByTextureId: ReadonlyMap<string, MegaAtlasRect>;
}

export interface CompiledGltf {
  document: GltfDocument;
  binary: Uint8Array;
  atlasMeta?: GltfAtlasMeta;
}

interface ImageReference {
  readonly textureIndex: number;
  readonly imageIndex: number;
}

export type MaterialImages = {
  readonly [Role in TextureMapRole]: Role extends 'baseColor'
    ? ImageReference
    : ImageReference | null;
};

export interface MaterialImageBinding extends MaterialImages {
  readonly materialIndices: readonly number[];
}

export interface BoundGltf extends CompiledGltf {
  readonly materialByTextureId: ReadonlyMap<string, number>;
  readonly imageBindings: ReadonlyMap<string, MaterialImageBinding>;
}
