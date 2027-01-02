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
  | 'district'
  | 'terrain'
  | 'terrain_source'
  | 'surface'
  | 'structure'
  | 'prop'
  | 'block'
  | 'actor'
  | 'quality'
  | 'look'
  | 'audio'
  | 'curve'
  | 'street'
  | 'edge'
  | 'light'
  | 'square';
export type WorldLocalKind = 'terrain' | 'zone' | 'path' | 'plaza' | 'place';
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
  | 'range'
  | 'numberList'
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

export interface ParsedStatement<K extends string> {
  readonly kind: K;
  readonly name: string;
  readonly fields: Readonly<Record<string, ParsedWorldField>>;
  readonly span: SourceSpan;
}

type DistrictStatement =
  Exclude<WorldLocalKind, 'terrain'> | 'at' | 'populate' | 'volume' | 'district';

export interface WorldPackExport {
  readonly kind: WorldPackKind;
  readonly name: string;
  readonly id: string;
  readonly district?: readonly ParsedStatement<DistrictStatement>[];
  /** Of a terrain_source: a terrain block without name and priority. */
  readonly terrain?: ParsedStatement<'terrain'> & {
    readonly body?: readonly ParsedStatement<'volume' | 'district' | 'cover' | 'river'>[];
  };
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
    readonly side: CardinalFacing;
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

/** One decoration on a share of the free cells of a surface. */
export type WorldDecoration = {
  readonly use: WorldContentRef;
  /** From 0 to 1. */
  readonly density: number;
} & (
  | { readonly source: string; readonly block?: never }
  | { readonly block: string; readonly source?: never }
);

/** One material of a paving mix: `weight` is its share on a way, `edge` in its shoulder. */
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

/** Least and most, in whole blocks or items. */
export type WorldRange = readonly [number, number];

/** The share of frontage that is built on, by distance along the streets from their centre. */
export interface WorldCurve {
  readonly kind: 'curve';
  readonly distance: readonly number[];
  readonly cover: readonly number[];
  readonly between: 'linear' | 'step';
}

/** A still prop and its model or structure file. */
export type WorldPropRef = WorldContentRef & { readonly source: string };

/** A street class; lengths are whole blocks and surfaces are those of each role of its cells. */
export interface WorldStreet {
  readonly kind: 'street';
  /** One of `width` and `profile`. */
  readonly width?: number;
  readonly profile?: {
    readonly distance: readonly number[];
    readonly width: readonly number[];
  };
  readonly bands: readonly {
    readonly name: string;
    readonly offset: number;
    readonly width: number;
    readonly surface: WorldContentRef;
  }[];
  readonly bend: number;
  readonly grade: number;
  readonly headroom: number;
  readonly setback: WorldRange;
  readonly shore_limit: number;
  readonly shore_wish: number;
  readonly turn_cost: number;
  readonly span: number;
  readonly crossing_every?: number;
  readonly junction: WorldContentRef;
  readonly crossing: WorldContentRef;
  readonly stair: WorldContentRef;
  readonly edges?: readonly WorldContentRef[];
  readonly lot_edge?: WorldContentRef;
  /** The road lights of the class. */
  readonly lights?: WorldContentRef;
  readonly shoulder?: { readonly width: number; readonly surface: WorldContentRef };
  readonly verge?: { readonly width: number; readonly surface: WorldContentRef };
  readonly sidewalk?: {
    readonly width: number;
    readonly surface: WorldContentRef;
    readonly curb?: WorldContentRef;
    /** 0 or half a block. */
    readonly rise: number;
  };
  readonly waterfront?: {
    readonly surface: WorldContentRef;
    readonly wall: WorldContentRef;
    readonly coping: WorldContentRef;
    readonly reach: number;
    /** Width of the water stair beside each berth. */
    readonly steps?: number;
  };
  readonly steps: {
    readonly flight: number;
    readonly landing: WorldRange;
    readonly bank: WorldContentRef;
  };
  readonly end: { readonly square: WorldContentRef; readonly size: readonly [number, number] };
  readonly junction_square?: {
    readonly square: WorldContentRef;
    readonly size: readonly [number, number];
    readonly rank: 'access' | 'local' | 'central';
    readonly arms: number;
  };
}

/** Where along a street things stand, and how close. */
export interface WorldEdge {
  readonly kind: 'edge';
  readonly at: readonly (
    'drop' | 'stair' | 'terrace' | 'verge' | 'curb' | 'stair_foot' | 'wall_foot' | 'corner' | 'lot'
  )[];
  readonly side: 'both' | 'alternate' | 'water' | 'land';
  readonly spacing?: WorldRange;
  readonly density?: number;
  readonly group: WorldRange;
  readonly order: 'even' | 'mixed';
  /** What is set, each by its share. */
  readonly items: readonly {
    readonly name: string;
    readonly use: WorldContentRef;
    readonly weight: number;
  }[];
  readonly attach: 'ground' | 'wall';
  readonly clear: number;
  /** Of a run: the post at both ends. */
  readonly post?: WorldPropRef;
  /** Of a wall item: where it starts and how far it grows. */
  readonly from?: 'foot' | 'top';
  readonly reach?: WorldRange;
}

/** A road light: its model and the policy the streetlight planner places it by. */
export interface WorldLight {
  readonly kind: 'light';
  readonly object: string;
  /** Urban: most blocks between lamps of a run. Absent, anchors only. */
  readonly spacing?: number;
  /** Least distance to any other road light. */
  readonly separation: number;
  /** Free cells round the foot. */
  readonly clear: number;
  /** Most blocks the ground round the foot may differ; any difference takes a plinth. */
  readonly rise: number;
  readonly plinth: WorldContentRef;
}

/** The frame of a square: its field, its rings from outside to inside, its centre, what borders it. */
export interface WorldSquare {
  readonly kind: 'square';
  readonly field: WorldContentRef;
  readonly center?: WorldPropRef;
  readonly outside?: readonly WorldContentRef[];
  /** Cells kept free round the centre. */
  readonly bypass?: number;
  readonly rings: readonly {
    readonly name: string;
    readonly width: number;
    readonly surface: WorldContentRef;
    readonly edges?: readonly WorldContentRef[];
    readonly opening?: number;
  }[];
}

/** What one export holds. `sources` are the files that define it, the defining file first. */
export type WorldPackContent<G extends WorldSolvedStructure = WorldSolvedStructure> = {
  readonly sources: readonly string[];
} & (
  | {
      readonly kind: 'structure';
      readonly grid: G;
      /** Deepest plinth the structure takes under its floor, in blocks. */
      readonly plinth: number;
      /** Outer faces that may carry vines. */
      readonly vines: readonly string[];
      /** What faces the plinth and the cut or fill edge of the lot. */
      readonly foundation?: WorldContentRef;
    }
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
  | {
      readonly kind: 'quality';
      readonly profile: Extract<TypedDesign, { schema: 'quality_profile' }>['value'];
    }
  | { readonly kind: 'look'; readonly look: LookBlockSpec }
  /** `object` is what the compiler opens: a file, or `file#design` for a named design. */
  | {
      readonly kind: 'actor';
      readonly object: string;
      readonly behaviour?: WorldActorBehaviour;
    }
  | { readonly kind: 'audio'; readonly rules: readonly WorldAmbienceRule[] }
  | { readonly kind: 'prop'; readonly object: string }
  | {
      readonly kind: 'block';
      readonly file: string;
      readonly texture: Extract<TypedDesign, { schema: 'crossed_base' }>['value'] & {
        readonly petals: number;
      };
    }
  | WorldCurve
  | WorldStreet
  | WorldEdge
  | WorldLight
  | WorldSquare
);

export interface WorldPack<G extends WorldSolvedStructure = WorldSolvedStructure> {
  readonly module: WorldPackModule;
  /** By export name. A forwarding export has no entry. */
  readonly content: Readonly<Record<string, WorldPackContent<G>>>;
  /** The other pack modules that the exports of this one refer to; its caller reads them too. */
  readonly refers: readonly string[];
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
      readonly kind: 'numbers';
      readonly items: readonly ParsedWorldNumber[];
      readonly span: SourceSpan;
    }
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
