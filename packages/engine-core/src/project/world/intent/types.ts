/**
 * Owner: #3715 (domain-neutral world intent contracts).
 * Guarantees: immutable, span-carrying records; integer block X/Z and half-block Y ticks.
 * #3719 imports the pack records from here.
 */
import type { LookBlockSpec } from '../../directory/lookDecl';
import type { TypedDesign } from '../../program/syntax/schemas';
import type { SourceDiagnostic, SourceSpan } from '../../source/contract';
import type { CardinalFacing } from '../../structure/facings';

export type WorldPackKind =
  'terrain' | 'surface' | 'structure' | 'prop' | 'actor' | 'look' | 'audio';
export type WorldLocalKind = 'terrain' | 'zone' | 'path' | 'plaza';
export type WorldUnitKind = 'plain' | 'metre' | 'block';
export type WorldFieldValueKind =
  | 'int'
  | 'number'
  | 'length'
  | 'height'
  | 'dist'
  | 'size2'
  | 'coord2'
  | 'coord3'
  | 'enum'
  | 'enumList'
  | 'ref'
  | 'refList'
  | 'refOrList';

export interface WorldFieldSpec {
  readonly valueKind: WorldFieldValueKind;
  readonly units?: readonly WorldUnitKind[];
  readonly packRefs?: readonly WorldPackKind[];
  readonly localRefs?: readonly WorldLocalKind[];
  readonly enumValues?: readonly string[];
  readonly min?: number;
  readonly minExclusive?: boolean;
  readonly max?: number;
  readonly required?: boolean;
  /** A literal, or the name of another field of the same block whose value is taken. */
  readonly defaultText?: string;
  /** Fields that must be written when this one is. */
  readonly needs?: readonly string[];
  /** Top kinds of the file that a referenced file export must name. */
  readonly files?: readonly string[];
  readonly help: string;
}

export interface WorldIntentDiagnostic extends SourceDiagnostic {
  readonly path: string;
}

export type DiagSink = (code: string, message: string, span: SourceSpan, hint: string) => void;

export interface CardinalDir {
  readonly dx: -1 | 0 | 1;
  readonly dz: -1 | 0 | 1;
}

/**
 * One door of a structure. `cell` is [x block, y tick of the walking surface, z block] in the
 * doorway, from the minimum corner of the grid. `outward` points out, and `widthBlocks` run from
 * `cell` along outward turned by a quarter, (-outward.dz, outward.dx). An exterior door has no
 * room behind it.
 */
export interface WorldExteriorPort {
  readonly id: string;
  readonly cell: readonly [number, number, number];
  readonly outward: CardinalDir;
  readonly widthBlocks: number;
  readonly heightTicks: number;
  readonly exterior: boolean;
}

export interface WorldPackExport {
  readonly kind: WorldPackKind;
  readonly name: string;
  readonly id: string;
  /** The export that this one forwards, as written: `alias.name`, or a bare name of this pack. */
  readonly ref?: string;
  readonly ports?: readonly WorldExteriorPort[];
  /** Written only on a flying actor; the resolver converts it with the world's block size. */
  readonly flightClearance?: ParsedWorldNumber;
  /** Written ground thresholds of a terrain; the resolver converts them like the flight height. */
  readonly thresholds?: Readonly<Partial<Record<WorldThreshold, ParsedWorldNumber>>>;
}

export type WorldThreshold = 'soil_depth' | 'rock_slope' | 'shore_width';

export interface WorldPackModule {
  readonly path: string;
  /** Alias to logical path, resolved from this module. */
  readonly imports?: Readonly<Record<string, string>>;
  readonly exports: readonly WorldPackExport[];
}

/** What the reader needs of a solved structure grid; `StructureGrid` satisfies it. */
export interface WorldSolvedStructure {
  readonly openings: readonly {
    readonly kind: string;
    readonly room: string;
    readonly wall: CardinalFacing;
    readonly from: readonly [number, number, number];
    readonly to: readonly [number, number, number];
    readonly connectsRooms?: readonly string[];
  }[];
}

/** Heights and radii in metres; the regional terrain converts them to blocks and ticks. */
export interface WorldTerrainPreset {
  readonly seaLevelMeters: number;
  readonly baseElevationMeters: number;
  readonly reliefMeters: number;
  readonly maxBuildSlopeTicks: number;
  readonly landforms: readonly {
    readonly kind: 'basin' | 'ridge';
    readonly xMeters: number;
    readonly zMeters: number;
    readonly radiusMeters: number;
    readonly deltaMeters: number;
    /** False lets a basin drain: no lake stands in it above sea level. */
    readonly retainWater: boolean;
  }[];
}

export type WorldActorBehaviour = Extract<
  TypedDesign,
  { schema: 'resident' | 'vehicle' | 'animal' }
>;

/** What another module defines under a name. */
export interface WorldContentRef {
  readonly path: string;
  readonly name: string;
}

/** A `block` or `surface` design of another module. */
export interface WorldBlockRef extends WorldContentRef {
  readonly schema: 'block' | 'surface';
}

/**
 * The surface of each geometric role of the ground: surface exports or surface designs, which
 * `readWorldPack` of `path` gives as content `name` of kind surface.
 */
export type WorldGround = Readonly<
  Record<'top' | 'soil' | 'rock' | 'shore' | 'bed', WorldContentRef>
>;

/** One still prop on a share of the free cells of a surface. */
export interface WorldDecoration {
  readonly use: WorldContentRef;
  /** The model file of the prop. */
  readonly source: string;
  /** From 0 to 1. */
  readonly density: number;
}

/** One material of a paving mix: `weight` is its share in the middle, `edge` at the border. */
export interface WorldSurfaceLayer {
  readonly name: string;
  readonly block: WorldBlockRef;
  readonly weight: number;
  readonly edge: number;
}

/** A sound bed that plays where every fact written here holds. */
export interface WorldAmbienceRule {
  readonly name: string;
  /** A `design : ambience_preset` of another module. */
  readonly preset: WorldContentRef;
  readonly nearWaterMeters?: number;
  /** Heights above sea level. */
  readonly aboveMeters?: number;
  readonly belowMeters?: number;
  /** Times of day; every time when left out. */
  readonly stages?: readonly string[];
  readonly space?: 'inside' | 'outside';
}

/** What one export holds. `sources` are the files that define it, the defining file first. */
export type WorldPackContent<G extends WorldSolvedStructure = WorldSolvedStructure> = {
  readonly sources: readonly string[];
} & (
  | { readonly kind: 'structure'; readonly grid: G }
  | {
      readonly kind: 'terrain';
      readonly preset: WorldTerrainPreset;
      readonly ground: WorldGround;
    }
  | {
      readonly kind: 'surface';
      /** Size of the noise patches in whole blocks. */
      readonly patchBlocks: number;
      /** In source order. */
      readonly layers: readonly WorldSurfaceLayer[];
      readonly decoration?: WorldDecoration;
    }
  | { readonly kind: 'look'; readonly look: LookBlockSpec }
  | { readonly kind: 'actor'; readonly behaviour?: WorldActorBehaviour }
  | { readonly kind: 'audio'; readonly rules: readonly WorldAmbienceRule[] }
  | { readonly kind: 'prop' }
);

export interface WorldPack<G extends WorldSolvedStructure = WorldSolvedStructure> {
  readonly module: WorldPackModule;
  /** By export name. A forwarding export has no entry. */
  readonly content: Readonly<Record<string, WorldPackContent<G>>>;
}

export interface WorldResolvedRef {
  readonly kind: WorldPackKind;
  /** As written; `name` and `packPath` are those of the export that defines the content. */
  readonly alias: string;
  readonly name: string;
  readonly packPath: string;
  readonly id: string;
  readonly ports?: readonly WorldExteriorPort[];
  /** A flyer: half-block ticks above the highest obstacle on its way. */
  readonly flightClearanceTicks?: number;
  /**
   * Of a terrain: `soil_depth` in half-block ticks, `shore_width` in blocks and `rock_slope` as
   * rise over run.
   */
  readonly thresholds?: Readonly<Partial<Record<WorldThreshold, number>>>;
}

export interface WorldImportSpec {
  readonly path: string;
  readonly alias: string;
  readonly span: SourceSpan;
}

export interface ParsedWorldNumber {
  readonly kind: 'number';
  readonly numerator: bigint;
  readonly denominator: bigint;
  readonly unit: WorldUnitKind;
  readonly rawUnit: string;
  readonly span: SourceSpan;
}

export interface ParsedWorldRef {
  readonly parts: readonly string[];
  readonly span: SourceSpan;
}

export type ParsedWorldValue =
  | ParsedWorldNumber
  | ({ readonly kind: 'ref' } & ParsedWorldRef)
  | {
      readonly kind: 'tuple';
      readonly items: readonly ParsedWorldNumber[];
      readonly span: SourceSpan;
    }
  | {
      readonly kind: 'list';
      readonly items: readonly ParsedWorldRef[];
      readonly span: SourceSpan;
    };

export interface ParsedWorldField {
  readonly value: ParsedWorldValue;
  readonly span: SourceSpan;
}
