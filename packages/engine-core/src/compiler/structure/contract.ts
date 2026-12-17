import { type AuthoredCanopyLobe } from './tree/crownLobes';
import { type TreeHierarchy } from './tree/limbSample';
import type { AuditSuggestedFix } from '../../audit/contract';
import type { HooksDocument } from '../../hooks/contract';
import type { CompiledModel } from '../../model/compiled';
import type { ProjectDocument } from '../../model/document';
import type { Vec3 } from '../../model/identity';
import type { TextureAsset } from '../../model/texture';
import type { RecordEntry } from '../../project/stdlib/records';
import type { BlockId, BlockState } from '../../project/structure/block';
import type {
  BlockRotation,
  CardinalFacing,
  IntVec3,
  AcousticSpace,
  StructureDensity,
  StructureSourceUnit,
} from '../../project/structure/contract';
import type { RoomProgram } from '../../project/program/syntax/schemas';
import type { ReadonlyInt32Array } from '../../readonlyBuffer';
import type { AuditQualityGrade, AuditSubmetricShape } from '@ashfox/internal-contracts';
import type { AssetProfile } from '../assets/contract';
import type { WorldSurface } from '../surface/surfaceLookup';
import type {
  CompiledInteriorRoom,
  InteriorAuditReport,
  PlayableCollider,
  PlayableInteriorMeta,
} from './interior/contract';
import type { TrimLibrary } from './trim/profile';

export * from './interior/contract';

type StructureAuditPillarId = 'architecture' | 'facade' | 'interior' | 'craft';

export interface StructureAuditGate {
  readonly id: string;
  readonly passed: boolean;
  readonly message: string;
  readonly targets: readonly string[];
  readonly fix: string;
  readonly suggestedFix?: AuditSuggestedFix;
}

export interface StructureAuditPillar {
  readonly id: StructureAuditPillarId;
  readonly label: string;
  readonly score: number;
  readonly maxScore: number;
  readonly metrics: readonly AuditSubmetricShape[];
}

export interface StructureAuditDeduction {
  readonly metricId: string;
  readonly pillar: StructureAuditPillarId | 'gate';
  readonly lostPoints: number;
  readonly summary: string;
  readonly targets: readonly string[];
  readonly fix: string;
  readonly suggestedFix?: AuditSuggestedFix;
}

export interface StructureCustomPlacement {
  readonly x: number;
  readonly y: number;
  readonly z: number;
  readonly assetAlias: string;
  readonly fallbackState: string;
  readonly facing: CardinalFacing;
}

/** JSON-safe membership index keyed by the qualified custom asset alias. */
export type EmissiveAliases = Readonly<Record<string, true>>;

/** Qualifies a structure custom-model alias by its declaring unit path to prevent collisions. */
export const qualifyCustomAssetKey = (ownerPath: string, alias: string): string =>
  `${ownerPath}#${alias}`;

export interface StructureFloorMeta {
  readonly name: string;
  readonly y: number;
  readonly height: number;
  readonly jetty?: Readonly<Partial<Record<CardinalFacing, number>>>;
}

export interface StructureRoomMeta {
  readonly program?: RoomProgram;
  readonly name: string;
  readonly kind: string;
  readonly acousticSpace: AcousticSpace;
  readonly from: IntVec3;
  readonly to: IntVec3;
  readonly enclosed: boolean;
  readonly shape?: 'rect' | 'octagon';
}

export interface BayGlazingFootprint {
  readonly role: 'front' | 'side';
  readonly from: IntVec3;
  readonly to: IntVec3;
}

export interface StructureOpeningMeta {
  readonly kind: 'door' | 'window' | 'arch' | 'bay_window' | 'arcade';
  readonly room: string;
  readonly wall: CardinalFacing;
  readonly from: IntVec3;
  readonly to: IntVec3;
  readonly hinge?: 'left' | 'right';
  readonly stainedGlassColor?: string;
  readonly bayGlazingFootprint?: readonly BayGlazingFootprint[];
  readonly connectsRooms?: readonly [string, string];
}

export interface StructureSocketMeta {
  readonly id: string;
  readonly position: Vec3;
  readonly normal: CardinalFacing;
  readonly schema: string;
  readonly pool?: string;
  readonly target?: string;
  readonly subterranean?: boolean;
}

export interface StructureStairMeta {
  readonly id: string;
  readonly inRoom?: string;
  readonly style: 'straight' | 'l_turn' | 'u_turn' | 'spiral';
  readonly yFrom: number;
  readonly yTo: number;
  readonly facing: CardinalFacing;
  readonly exitFacing: CardinalFacing;
  readonly stepCells: readonly IntVec3[];
  readonly entryCells: readonly IntVec3[];
  readonly exitCells: readonly IntVec3[];
  readonly railCells?: readonly IntVec3[];
}

export interface StructureSemanticStats {
  readonly roomCount: number;
  readonly facadeCount: number;
  readonly stairCount: number;
  readonly weatheringCount: number;
  readonly rawSetCount: number;
}

export interface NbtSuspension {
  readonly light: number;
  readonly ceiling: number;
  readonly trussState?: number;
}

export interface StructureGrid {
  readonly trim: TrimLibrary;
  readonly nbtSuspensions?: readonly NbtSuspension[];
  readonly id: string;
  readonly dataVersion: number;
  readonly density: StructureDensity;
  readonly seed: number;
  readonly size: IntVec3;
  /** Signed ground-relative Y origin (`< 0` when structure includes subterranean basement floors). */
  readonly originY?: number;
  /** Audit profile selected by the structure audit record (`tree` skips building-only checks). */
  readonly auditProfile?: StructureAuditProfile;
  /** Distinct canonical block states; index 0 is always air. */
  readonly states: readonly GridState[];
  /** Dense XYZ-indexed voxel buffer (-1 = untouched outside air, 0 = carved air, >=1 = state index). */
  readonly voxels: ReadonlyInt32Array;
  /** Asset alias tag per voxel index when placed via an `asset` palette entry, else null. */
  readonly customTags: readonly (string | null)[];
  readonly customPlacements: readonly StructureCustomPlacement[];
  readonly floors: readonly StructureFloorMeta[];
  readonly rooms: readonly StructureRoomMeta[];
  readonly openings: readonly StructureOpeningMeta[];
  readonly sockets: readonly StructureSocketMeta[];
  readonly hasRoofTrim: boolean;
  readonly roofCount: number;
  readonly dormerCount: number;
  readonly chimneyCount: number;
  /** Highest full block of each chimney stack, at one cell of it. */
  readonly chimneyTops?: readonly IntVec3[];
  readonly semanticStats: StructureSemanticStats;
  readonly stairs?: readonly StructureStairMeta[];
  readonly intentionalBreaches?: readonly IntVec3[];
  readonly interiors?: readonly CompiledInteriorRoom[];
  /** Authored crown lobes recorded from `canopy` ops (empty/omitted for non-foliage structures). */
  readonly crownLobes?: readonly AuthoredCanopyLobe[];
  /** Deterministic subvoxel tapered tree hierarchy built from `limb` and `canopy` ops. */
  readonly treeHierarchy?: TreeHierarchy;
  /** Sparse linear voxel indices reserved as carved/protected air (honored by `.nbt` rasterization). */
  readonly protectedAirIndices?: readonly number[];
}

export interface DecodedStructureNbt {
  readonly dataVersion: number;
  readonly size: IntVec3;
  readonly palette: readonly {
    readonly Name: string;
    readonly Properties?: Readonly<Record<string, string>>;
  }[];
  readonly blocks: readonly { readonly pos: IntVec3; readonly state: number }[];
}

/** Per-cell sky visibility (0..255); block and interior light are runtime light descriptors. */
export interface StructureLightingField {
  readonly size: IntVec3;
  readonly sky: Uint8Array;
}

export interface AtlasRepeat {
  readonly localUvs: readonly number[];
  readonly start: number;
  readonly end: number;
  readonly rect: UvRemapRect;
}

export type BatchLayer = StructureBakedBatch['layer'];

export interface StructureBakedBatch {
  /** Half-open quad ranges retaining tile-local UVs separately for export subdivision. */
  readonly repeats?: readonly AtlasRepeat[];
  /** Per-vertex atlas UV rectangles, empty on untextured meshes. */
  readonly pomBounds: readonly number[];
  readonly layer: 'opaque' | 'cutout' | 'emissive' | 'translucent';
  readonly role?: 'shell' | 'interior';
  /** True when this batch emits intersecting crown-lobe leaf clusters (`world_leaf_block`). */
  readonly isFoliage?: boolean;
  readonly textureId: string;
  readonly positions: readonly number[];
  readonly normals: readonly number[];
  readonly uvs: readonly number[];
  /** Optional continuous wind-sway stream (`TEXCOORD_1`) for foliage clusters. */
  readonly uv1?: readonly number[];
  /**
   * Linear 0..1 RGB vertex colors (3 components per vertex): weather albedo tint x sky
   * visibility x voxel AO, multiplied onto the base texture in linear space. Never light.
   */
  readonly colors: readonly number[];
  readonly indices: readonly number[];
}

export interface StructurePropInstance {
  readonly assetKey: string;
  readonly translation: Vec3;
  readonly rotation: BlockRotation;
}

/** Outward direction, wall plane, row height and horizontal offset. */
export type GableCellKey = `${CardinalFacing}:${number}:${number}:${number}`;

export interface StructureBakedMesh {
  readonly batches: readonly StructureBakedBatch[];
  readonly textures: Readonly<Record<string, TextureAsset>>;
  readonly instances: readonly StructurePropInstance[];
  readonly rawFaceCount: number;
  readonly mergedQuadCount: number;
  readonly trimCount?: number;
  readonly articulatedGables?: readonly GableCellKey[];
}

export interface StructureLodLevels {
  readonly lod1: StructureBakedMesh;
  readonly lod2: StructureBakedMesh;
}

export interface PlayableZone {
  readonly id: string;
  readonly kind: string;
  readonly from: Vec3;
  readonly to: Vec3;
  readonly enclosed: boolean;
  readonly acousticSpace: AcousticSpace;
}

export interface PlayableLight {
  readonly id: string;
  readonly position: Vec3;
  readonly color: string;
  readonly intensity: number;
  readonly radius: number;
  readonly kind: import('../../../../library/sdk/language/interior').LightEmission;
}

export interface PlayableInteractable {
  readonly id: string;
  readonly kind: NonNullable<BlockDescriptor['interact']>;
  readonly position: Vec3;
  readonly facing: CardinalFacing;
  readonly hingePivot?: Vec3;
  readonly connectsZones?: readonly [string, string];
}

interface PlayableSubterraneanVolume {
  readonly id: string;
  readonly min: Vec3;
  readonly max: Vec3;
}

export interface PlayableStructureMeta {
  readonly schemaVersion: 1;
  readonly id: string;
  readonly unitsPerBlock: 1;
  readonly bounds: { readonly min: Vec3; readonly max: Vec3 };
  readonly subterraneanVolumes?: readonly PlayableSubterraneanVolume[];
  readonly colliders: readonly PlayableCollider[];
  readonly zones: readonly PlayableZone[];
  readonly lights: readonly PlayableLight[];
  readonly interactables: readonly PlayableInteractable[];
  readonly sockets: readonly StructureSocketMeta[];
  readonly navigation: {
    readonly entryCells: readonly IntVec3[];
    readonly walkableCellCount: number;
    readonly floorLevels: readonly number[];
  };
  readonly interiors?: readonly PlayableInteriorMeta[];
}

export interface StructureAuditMetrics {
  readonly blockCount: number;
  readonly interiorCells: number;
  readonly walkableCells: number;
  readonly walkableReachRatio: number;
  readonly avgInteriorHeadroom: number;
  readonly skyLeakRate: number;
  readonly litInteriorRatio: number;
  readonly facadeReliefRatio: number;
  readonly openingRatio: number;
  readonly accessibleDoorways: number;
  readonly lightSources: number;
  readonly furnitureCount: number;
  readonly distinctMaterials: number;
  readonly shapeKinds: number;
  readonly prefabUses: number;
  readonly customAssetCount: number;
  readonly greedyCompressionRatio: number;
  readonly semanticRatio: number;
}

/** Non-default structure audit profiles; absent means the building `structure` profile. */
export type StructureAuditProfile = 'tree';

export interface StructureAuditReport {
  readonly schemaVersion: 1;
  readonly profile: 'structure' | StructureAuditProfile;
  readonly threshold: number;
  readonly passed: boolean;
  readonly score: number;
  readonly grade: AuditQualityGrade;
  readonly hardGates: readonly StructureAuditGate[];
  readonly pillars: readonly StructureAuditPillar[];
  readonly topDeductions: readonly StructureAuditDeduction[];
  readonly metrics: StructureAuditMetrics;
}

/** Audits compiled geometry, sky visibility and the emitted structure-frame light descriptors. */
export type StructureAuditEvaluator = (
  grid: StructureGrid,
  prefabUses: number,
  lighting: StructureLightingField,
  mesh: StructureBakedMesh,
  lights: readonly PlayableLight[],
) => StructureAuditReport;

export interface EvaluatedStructureResult {
  readonly unit: StructureSourceUnit;
  readonly grid: StructureGrid;
  readonly prefabUses: number;
}

export interface StructureProduct {
  readonly assetProfile: AssetProfile;
  readonly surfaces: readonly import('../surface/surfaces').WorldSurface[];
  readonly id: string;
  readonly grid: StructureGrid;
  readonly customModels: Readonly<Record<string, CompiledModel>>;
  readonly blocks: BlockCatalog;
  readonly gridHooks: HooksDocument | undefined;
  readonly lighting: StructureLightingField;
  readonly bakedMesh: StructureBakedMesh;
  readonly lodLevels?: StructureLodLevels;
  readonly playableMeta: PlayableStructureMeta;
  readonly hooks?: HooksDocument;
  readonly document: ProjectDocument;
  readonly audit: StructureAuditReport;
  readonly interiorAudits?: readonly InteriorAuditReport[];
}

export interface UvRemapRect {
  readonly u0: number;
  readonly v0: number;
  readonly uSpan: number;
  readonly vSpan: number;
}

export interface DoorParts {
  readonly panel: string;
  readonly window: string;
  readonly handle: string;
  readonly trim: string | null;
}

export interface BlockPhysicsFlags {
  readonly passable: boolean;
  readonly climbable: boolean;
  readonly standable: boolean;
}

export type BlockRecord = RecordEntry<'block'>;
export type BlockCatalog = ReadonlyMap<BlockId, BlockRecord>;

export type BuildingTraits = {
  readonly activities?: readonly string[];
  readonly tags: readonly string[];
  readonly policy?: RecordEntry<'structure_audit'>['value'];
};

export type SurfaceMaterial = NonNullable<WorldSurface['value']['contact']>;
type BlockDefinition = BlockRecord['value'];
export type BlockShapeKind = BlockDefinition['form'] | 'air';
export interface GridState extends BlockState {
  readonly descriptor: BlockDescriptor;
}
export type BlockRenderLayer = 'opaque' | 'cutout' | 'emissive';
type BlockZoneKind = 'exterior' | 'interior';
type BlockEmissiveKind = 'soul' | 'lantern' | 'hearth' | 'furnace' | 'torch';
export type BlockInteractKind =
  Exclude<BlockDefinition['interact'], 'sleep' | 'repair' | undefined> | 'bed' | 'anvil' | null;

export interface BlockDescriptor extends BlockPhysicsFlags {
  readonly boxes: BlockDefinition['boxes'];
  readonly overlay: boolean;
  readonly clinging: boolean;
  readonly masonry: boolean;
  readonly plank: boolean;
  readonly plaster: boolean;
  readonly chimney: boolean;
  readonly lightWall: boolean;
  readonly wallGroup: string | null;
  readonly bark: boolean;
  readonly deadwood: boolean;
  readonly foliage: boolean;
  readonly hanging: boolean;
  readonly keys: readonly string[];
  readonly shape: BlockShapeKind;
  readonly layer: BlockRenderLayer;
  readonly zone: BlockZoneKind;
  readonly solidOpaque: boolean;
  readonly doorParts: DoorParts | null;
  readonly doorOpen: boolean | null;
  readonly furniture: boolean;
  readonly light: boolean;
  readonly emissive: BlockEmissiveKind | null;
  readonly material: SurfaceMaterial;
  readonly interact: BlockInteractKind;
  readonly framing: boolean;
  readonly glazed: boolean;
  readonly pillar: boolean;
  readonly top: string;
  readonly bottom: string;
  readonly side: string;
  readonly front: string;
  readonly paneGlow: string;
}
