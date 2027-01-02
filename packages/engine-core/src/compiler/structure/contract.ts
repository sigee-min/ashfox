import type { LightEmission } from '../../project/structure/interiorKinds';
import type { BrickField } from './bricks';
import type { EntryBinding, HooksDocument } from '../../hooks/contract';
import type { CompiledModel } from '../../model/compiled';
import type { ProjectDocument } from '../../model/document';
import type { Vec3 } from '../../model/identity';
import type { StructureRoomRecord } from '../../../../library/sdk/spec/regionalIndex';
export type {
  Box16,
  RoomOpeningRecord,
  StructureRoomRecord,
} from '../../../../library/sdk/spec/regionalIndex';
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
import type { EmissionRecord } from '../../project/program/syntax/emission';
import type { RoomProgram } from '../../project/program/syntax/schemas';
import type { AshfoxBlockSettings } from '../../settings';
import type {
  AuditDeductionBase,
  AuditGateBase,
  AuditPillarReportShape,
  AuditReportShape,
} from '@ashfox/internal-contracts';
import type { AssetProfile } from '../assets/contract';
import type { blockFaces } from '../surface/surfaces';
import type { WorldSurface } from '../surface/surfaceLookup';
import type {
  CompiledInteriorRoom,
  InteriorAuditReport,
  PlayableInteriorMeta,
  StructureOpeningMeta,
  StructureStairMeta,
  SubVoxelBoxIR,
} from './interior/contract';
import type { TrimLibrary } from './trim/profile';

export * from './interior/contract';

type StructureAuditPillarId = 'architecture' | 'facade' | 'interior' | 'craft';

export type StructureAuditGate = AuditGateBase;

export type StructureAuditPillar = AuditPillarReportShape<StructureAuditPillarId>;

export type StructureAuditDeduction = AuditDeductionBase<StructureAuditPillarId>;

export interface StructureCustomPlacement {
  readonly x: number;
  readonly y: number;
  readonly z: number;
  readonly assetAlias: string;
  readonly facing: CardinalFacing;
}

/** Qualifies a structure custom-model alias by its declaring unit path to prevent collisions. */
export const qualifyCustomAssetKey = (ownerPath: string, alias: string): string =>
  `${ownerPath}#${alias}`;

export interface StructureFloorMeta {
  readonly name: string;
  readonly y: number;
  readonly height: number;
  readonly jetty?: Readonly<Partial<Record<CardinalFacing, number>>>;
}

export interface RoomShell {
  readonly program?: RoomProgram;
  readonly name: string;
  readonly kind: string;
  readonly acousticSpace: AcousticSpace;
  readonly from: IntVec3;
  readonly to: IntVec3;
  readonly shape?: 'rect' | 'octagon';
}

export interface StructureRoomMeta extends RoomShell {
  readonly enclosed: boolean;
  readonly uncovered?: readonly number[];
  readonly breaches?: { readonly count: number; readonly targets: readonly string[] };
}

export interface StructureSocketMeta {
  readonly capability?: EntryBinding;
  readonly id: string;
  readonly position: Vec3;
  readonly normal: CardinalFacing;
  readonly schema: string;
  readonly pool?: string;
  readonly target?: string;
  readonly subterranean?: boolean;
}

interface StructureSemanticStats {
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

export interface StructurePanel {
  readonly placement: string;
  readonly cell: Vec3;
  readonly facing: CardinalFacing;
  readonly rotation: number;
  readonly state: number;
  readonly pivot: Vec3;
  readonly motion: NonNullable<CompiledModel['states']>['parts'][number]['motion'];
  /** Signed endpoint in degrees or sixteenths of a block, as in the model state table. */
  readonly travel: number;
  readonly opening?: StructureOpeningMeta;
  readonly source:
    | number
    | (Pick<NonNullable<SubVoxelBoxIR['panel']>, 'profile' | 'axis' | 'offset'> & {
        readonly boxes: readonly SubVoxelBoxIR[];
      });
}

export interface StructureGrid {
  readonly panels?: readonly StructurePanel[];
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
  readonly enclosure?: StructureSourceUnit['enclosure'];
  /** Distinct canonical block states; index 0 is always air. */
  readonly states: readonly GridState[];
  /** XYZ-indexed voxel states (-1 = untouched outside air, 0 = carved air, >=1 = state index). */
  readonly voxels: BrickField;
  /** Asset alias tag per voxel index when placed via an `asset` palette entry, else null. */
  readonly customTags: ReadonlyMap<number, string>;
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
  readonly interiors?: readonly CompiledInteriorRoom[];
  /** One record per enclosed room, in authored order. */
  readonly roomRecords?: readonly StructureRoomRecord[];
}

/** Per-cell sky visibility (0..255); block and interior light are runtime light descriptors. */
export interface StructureLightingField {
  readonly size: IntVec3;
  readonly sky: {
    readonly columns: ReadonlyMap<number, readonly number[]>;
    readonly diffuse: BrickField;
    readonly openings: ReadonlyMap<number, Uint8Array>;
  };
}

export interface AtlasRepeat {
  readonly localUvs: readonly number[];
  readonly start: number;
  readonly end: number;
  readonly rect: UvRemapRect;
}

export type BatchLayer = StructureBakedBatch['layer'];

/** A voxel face, fixture, installed panel, or decoration carried by local cells. */
export type QuadOwner =
  | true
  | string
  | { readonly panel: true }
  | {
      readonly trim: readonly (readonly [number, number, number])[];
      readonly fixture?: string;
    };

export interface StructureBakedBatch {
  readonly owners?: Readonly<Record<number, QuadOwner>>;
  /** Half-open quad ranges retaining tile-local UVs separately for export subdivision. */
  readonly repeats?: readonly AtlasRepeat[];
  /** Per-vertex atlas UV rectangles, empty on untextured meshes. */
  readonly pomBounds: readonly number[];
  readonly layer: 'opaque' | 'cutout' | 'emissive' | 'translucent';
  readonly role?: 'shell' | 'interior';
  /** True when this batch emits exposed voxel leaf-block faces (`world_leaf_block`). */
  readonly isFoliage?: boolean;
  /** Leading two-sided leaf quads, before recessed backing faces. */
  readonly frondCount?: number;
  readonly textureId: string;
  readonly positions: readonly number[];
  readonly normals: readonly number[];
  readonly uvs: readonly number[];
  /** Optional anchored wind-sway stream (`TEXCOORD_1`) for voxel leaf blocks. */
  readonly uv1?: readonly number[];
  /**
   * Linear 0..1 RGB vertex colors (3 components per vertex): weather albedo tint x sky
   * visibility x voxel AO, multiplied onto the base texture in linear space. Never light.
   */
  readonly colors: readonly number[];
  readonly indices: readonly number[];
}

export interface StructurePropInstance {
  readonly collision?: import('../../model/identity').CollisionBoxes;
  readonly occurrence?: string;
  readonly assetKey: string;
  readonly translation: Vec3;
  readonly rotation: BlockRotation;
}

/** Outward direction, wall plane, row height and horizontal offset. */
export type GableCellKey = `${CardinalFacing}:${number}:${number}:${number}`;

export interface StructureBakedMesh {
  /** The crown at the middle and the far step, for the batch of fronds in `batches`. */
  readonly crownLods?: readonly [StructureBakedBatch, StructureBakedBatch];
  readonly buriedLights?: readonly string[];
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
  readonly kind?: LightEmission;
}

export interface PlayableInteractable {
  readonly id: string;
  readonly kind: NonNullable<BlockDescriptor['interact']>;
  readonly position: Vec3;
  readonly facing: CardinalFacing;
  readonly panel?: Pick<
    import('../../hooks/contract').CompiledAnchor,
    'capability' | 'placement' | 'aperture' | 'position'
  >;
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

export interface StructureAuditReport extends AuditReportShape<
  'structure' | StructureAuditProfile,
  StructureAuditGate,
  StructureAuditPillar,
  StructureAuditDeduction
> {
  readonly metrics: StructureAuditMetrics;
}

/** Audits compiled geometry, sky visibility and the emitted structure-frame light descriptors. */
export type StructureAuditEvaluator = (
  grid: StructureGrid,
  prefabUses: number,
  mesh: StructureBakedMesh,
  lights: readonly PlayableLight[],
  walkable?: BrickField,
) => StructureAuditReport;

/** A facade contributes one clipped part to the grid and a view from each enclosed side. */
export interface RoomBoundaries {
  readonly rooms: readonly StructureRoomMeta[];
  readonly byRoom: ReadonlyMap<
    string,
    {
      readonly room: StructureRoomMeta;
      readonly walls: readonly {
        readonly side: CardinalFacing;
        readonly peer: StructureRoomMeta | null;
        readonly from: IntVec3;
        readonly to: IntVec3;
      }[];
      readonly openings: readonly StructureOpeningMeta[];
    }
  >;
  readonly parts: readonly {
    readonly part: StructureOpeningMeta;
    readonly room: StructureRoomMeta | null;
    readonly peer: { readonly room: StructureRoomMeta; readonly part: StructureOpeningMeta } | null;
  }[];
}

export interface EvaluatedStructureResult {
  readonly placedAnchors: readonly import('../../hooks/contract').HookAnchorPlacement[];
  readonly boundaries: RoomBoundaries;
  readonly unit: StructureSourceUnit;
  readonly grid: StructureGrid;
  readonly prefabUses: number;
}

// A regional model never reads standalone LODs, the preview document or
// the imported model graphs. Keep those out of the worker handoff.
export type RegionalStructure = Pick<
  StructureProduct,
  'id' | 'grid' | 'lighting' | 'bakedMesh' | 'blockSettings' | 'surfaces' | 'playableMeta' | 'audit'
> & { readonly hooks?: HooksDocument };

export interface StructureProduct {
  readonly assetProfile: AssetProfile;
  readonly surfaces: readonly import('../surface/surfaces').WorldSurface[];
  readonly id: string;
  readonly grid: StructureGrid;
  readonly customModels: Readonly<Record<string, CompiledModel>>;
  readonly blocks: BlockCatalog;
  readonly blockSettings: AshfoxBlockSettings;
  readonly gridHooks: HooksDocument | undefined;
  readonly lighting: StructureLightingField;
  readonly bakedMesh: StructureBakedMesh;
  readonly lodLevels?: StructureLodLevels;
  readonly playableMeta: PlayableStructureMeta;
  readonly hooks: HooksDocument & {
    readonly colliders: import('../../model/collider').ModelColliderSet;
  };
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
export type ResolvedBlock = BlockRecord & {
  readonly contact: SurfaceMaterial;
  readonly boundary: WorldSurface['boundary'];
  readonly litEmission?: EmissionRecord;
  readonly faces: ReturnType<typeof blockFaces>;
};
export type BlockCatalog = ReadonlyMap<BlockId, ResolvedBlock>;

export type BuildingTraits = {
  readonly activities?: readonly string[];
  readonly tags: readonly string[];
  readonly policy?: RecordEntry<'structure_audit'>['value'];
};

type SurfaceMaterial = NonNullable<WorldSurface['value']['contact']>;
type BlockDefinition = BlockRecord['value'];
export type BlockShapeKind = BlockDefinition['form'] | 'air';
export interface GridState extends BlockState {
  readonly descriptor: BlockDescriptor;
}
export type BlockRenderLayer = 'opaque' | 'cutout' | 'emissive';
type BlockZoneKind = 'exterior' | 'interior';
type BlockInteractKind =
  Exclude<BlockDefinition['interact'], 'sleep' | 'repair' | undefined> | 'bed' | 'anvil' | null;

export interface BlockDescriptor extends BlockPhysicsFlags {
  readonly collision?: import('../../model/identity').CollisionBoxes;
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
  readonly emissive: EmissionRecord | null;
  readonly material?: SurfaceMaterial;
  readonly boundary?: WorldSurface['boundary'];
  readonly interact: BlockInteractKind;
  readonly framing: boolean;
  readonly glazed: boolean;
  readonly pillar: boolean;
  readonly top: string;
  readonly bottom: string;
  readonly side: string;
  readonly front: string;
  /** The sides overhang the bottom, which is what an opaque block on top leaves of them. */
  readonly capped: boolean;
  readonly paneGlow: string;
}
