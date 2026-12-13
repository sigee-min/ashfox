import type { CardinalFacing } from './facings';
import type { AssetTraits } from '../program/syntax/schemas';
import { SourceInputError, type SourceInputDetail } from '../source/failure';
import type { AshfoxExpr, SourceImport } from '../program/syntax/blockAst';
import type { DesignCheck } from '../program/syntax/designExtract';
import type { ProgramToken } from '../program/syntax/lex';
import type { RawDeclaredOutput } from '../directory/declarations';
import type { LookBlockSpec } from '../directory/lookDecl';
import type { RawDeclaredPreview } from '../directory/previewDecl';
import type { InteriorRoomOp } from './interiorDef';

export const MAX_STRUCTURE_DIM = 96;
export const MAX_STRUCTURE_VOLUME = 131_072;
export const MAX_STRUCTURE_OPS = 16_384;
export const DEFAULT_DATA_VERSION = 3955;

export const STRUCTURE_BOUNDS_EXPECTED = `size within 1..${MAX_STRUCTURE_DIM} and volume <= ${MAX_STRUCTURE_VOLUME}`;

const isValidStructureDim = (n: number): boolean =>
  Number.isSafeInteger(n) && n >= 1 && n <= MAX_STRUCTURE_DIM;

export const computeValidatedStructureVolume = (size: IntVec3): number | null => {
  const [w, h, d] = size;
  if (!isValidStructureDim(w) || !isValidStructureDim(h) || !isValidStructureDim(d)) return null;
  const volume = w * h * d;
  return Number.isSafeInteger(volume) && volume <= MAX_STRUCTURE_VOLUME ? volume : null;
};

/** Declared civic role of a building, the one authority settlements plan placement from. */
export const STRUCTURE_ROLES = [
  'dwelling',
  'row_house',
  'farmhouse',
  'shop',
  'inn',
  'chapel',
  'hall',
  'keep',
  'forge',
  'barn',
  'mill',
  'watchtower',
  'gate',
  'camp',
  'tree',
  'prop',
] as const;
export type StructureRole = (typeof STRUCTURE_ROLES)[number];

const SOCKET_SCHEMAS = ['std.entry', 'std.road', 'std.wall_join', 'std.courtyard'] as const;
type SocketSchema = (typeof SOCKET_SCHEMAS)[number];
const socketSchemas: ReadonlySet<string> = new Set(SOCKET_SCHEMAS);
export const isSocketSchema = (schema: string): schema is SocketSchema => socketSchemas.has(schema);

export type { CardinalFacing };
export type BlockRotation = 0 | 90 | 180 | 270;
export type MirrorAxis = 'x' | 'z';
export type RepeatAxis = 'x' | 'y' | 'z';
export const DECK_ROOF_STYLES = ['flat_parapet', 'cantilever', 'armored_bulkhead'] as const;
export type DeckRoofStyle = (typeof DECK_ROOF_STYLES)[number];
export type RoofStyle = 'gable' | 'hip' | 'pyramid' | 'spire' | DeckRoofStyle;
export type RoofPitch = 'shallow' | 'standard' | 'steep';
export type StairStyle = 'straight' | 'l_turn' | 'u_turn' | 'spiral';
export type AcousticSpace = 'stone_hall' | 'timber_room' | 'small_chamber' | 'outdoor';
export type StructureDensity = 1 | 2;
export const DEFAULT_STRUCTURE_DENSITY: StructureDensity = 2;

export type IntVec3 = readonly [number, number, number];
export type IntVec2 = readonly [number, number];
export type StructureScalarExpr = number | string;
export type ExprVec2 = readonly [StructureScalarExpr, StructureScalarExpr];
export type ExprVec3 = readonly [StructureScalarExpr, StructureScalarExpr, StructureScalarExpr];
export type StructureParamValue = number | boolean | string;

export type StructureImport = SourceImport;

export type StructurePaletteEntry =
  | Readonly<{ kind: 'block'; state: string }>
  | Readonly<{ kind: 'asset'; alias: string; fallback: string }>
  | Readonly<{
      kind: 'mix';
      entries: readonly Readonly<{ readonly state: string; readonly weight: number }>[];
    }>;

export interface PorchSpec {
  readonly depth: number;
  readonly floor: string;
  readonly pillars?: string;
  readonly lamps?: string;
  readonly steps?: string;
}

export type OpeningPlacement =
  | Readonly<{ mode: 'at'; at: 'center' | number; offset?: number }>
  | Readonly<{ mode: 'repeat'; count: number; margin: number }>
  | Readonly<{ mode: 'symmetric'; offset: number }>;

export const OPTIONAL_ROOF_MATERIALS = ['trim', 'gable'] as const;
export const ROOM_MATERIALS = ['plinth', 'floor', 'wall', 'frame', 'ceiling'] as const;
export const OPENING_MATERIALS = ['block', 'glass', 'frame', 'sill', 'shutter', 'lintel'] as const;

export type MaterialFields<Key extends string, Ref extends StructureDesignRef = never> = Readonly<
  Partial<Record<Key, string | Ref>>
>;

export interface FacadeOpeningSpec<Ref extends StructureDesignRef = never> extends MaterialFields<
  (typeof OPENING_MATERIALS)[number],
  Ref
> {
  readonly kind: 'door' | 'window' | 'arch' | 'bay_window' | 'arcade';
  readonly placement: OpeningPlacement;
  readonly width: number;
  readonly height: number;
  readonly yOffset?: number;
  readonly recess?: number;
  readonly stainedGlassColor?: string;
  readonly hinge?: 'left' | 'right';
  readonly porch?: PorchSpec;
}

export interface RoofChimneySpec<Ref extends StructureDesignRef = never> {
  readonly room?: string;
  readonly corner: 'nw' | 'ne' | 'sw' | 'se' | 'center';
  readonly offset: IntVec2;
  readonly width: number;
  readonly rise: number;
  readonly block: string | Ref;
  readonly cap?: boolean;
}

export interface RoofDormerSpec<Ref extends StructureDesignRef = never> {
  readonly wall: CardinalFacing;
  readonly offset: number;
  readonly width: number;
  readonly height: number;
  readonly windowBlock?: string | Ref;
}

export type WeatheringRule =
  | Readonly<{ kind: 'ground_moss'; height: number; target: string; into: string; rate: number }>
  | Readonly<{ kind: 'corner_quoin'; target: string; corners: string }>
  | Readonly<{ kind: 'chimney_soot'; radius: number; rate: number }>
  | Readonly<{
      kind: 'rust_streak';
      target?: string;
      into?: string;
      rate: number;
      length: number;
    }>
  | Readonly<{
      kind: 'wall_breach';
      target?: string;
      rubble?: string;
      rate: number;
      maxWidth: number;
      height: number;
    }>
  | Readonly<{ kind: 'shattered_glass'; target?: string; shard?: string; rate: number }>
  | Readonly<{
      kind: 'vine_overgrowth';
      target?: string;
      into?: string;
      rate: number;
      height: number;
    }>;

/** Tapered integer voxel trunk/bough segment, optionally bent through a quadratic `mid` point. */
export type StructureLimbOp = Readonly<{
  op: 'limb';
  from: ExprVec3;
  to: ExprVec3;
  mid?: ExprVec3;
  radius: StructureScalarExpr;
  endRadius?: StructureScalarExpr;
  block: string;
}>;

/** Seeded organic leaf cluster that only fills air (never overwrites bark or other solids). */
export type StructureCanopyOp = Readonly<{
  op: 'canopy';
  center: ExprVec3;
  radii: ExprVec3;
  block: string;
  /** Percent `1..100` of shell cells kept (surface irregularity). */
  density?: StructureScalarExpr;
  /** Percent `0..95` of the inner radius left as negative-space air pockets. */
  hollow?: StructureScalarExpr;
  /** Maximum hanging curtain length in blocks below the crown rim (weeping willows). */
  droop?: StructureScalarExpr;
}>;

export interface StructureDesignRef {
  readonly kind: 'design-ref';
  readonly alias: string;
  readonly design: string;
  readonly field: string;
  readonly span: AshfoxExpr['span'];
}

export type StructureSourceOp = StructureOp<StructureDesignRef>;
export type ResolvedStructureUnit = StructureSourceUnit<never>;

export type StructureOp<Ref extends StructureDesignRef = never> =
  | StructureLimbOp
  | StructureCanopyOp
  | Readonly<{
      op: 'set';
      at: ExprVec3;
      block: string | Ref;
      facing?: CardinalFacing;
    }>
  | Readonly<{
      op: 'box' | 'hollow' | 'walls' | 'frame';
      from: ExprVec3;
      to: ExprVec3;
      block: string | Ref;
    }>
  | Readonly<{
      op: 'carve';
      from: ExprVec3;
      to: ExprVec3;
    }>
  | Readonly<
      {
        op: 'roof';
        on?: string;
        style: RoofStyle | Ref;
        axis: MirrorAxis;
        from?: ExprVec3;
        to?: ExprVec3;
        overhang?: number;
        pitch?: RoofPitch;
        stair: string | Ref;
        ridge: string | Ref;
        underEave?: boolean;
        readonly battlement?: boolean;
        dormers?: readonly RoofDormerSpec<Ref>[];
        chimneys?: readonly RoofChimneySpec<Ref>[];
      } & MaterialFields<(typeof OPTIONAL_ROOF_MATERIALS)[number], Ref>
    >
  | Readonly<{
      op: 'repeat';
      axis: RepeatAxis;
      /** Literal or param expression in `0..64`; `0` emits nothing (per-design gating). */
      count: StructureScalarExpr;
      step: number;
      ops: readonly StructureOp<Ref>[];
    }>
  | Readonly<{
      op: 'mirror';
      axis: MirrorAxis;
      center: number;
      ops: readonly StructureOp<Ref>[];
    }>
  | Readonly<{
      op: 'place';
      prefab: string;
      at: ExprVec3;
      rotate: BlockRotation;
    }>
  | Readonly<{
      op: 'floor';
      name: string;
      y: StructureScalarExpr;
      height: StructureScalarExpr;
      jetty?: Readonly<Partial<Record<CardinalFacing, number>>>;
      ops: readonly StructureOp<Ref>[];
    }>
  | Readonly<
      {
        op: 'room';
        name: string;
        from: ExprVec2;
        size: ExprVec2;
        kind: string;
        schema?: string;
        shape?: 'rect' | 'octagon';
        interior?: InteriorRoomOp;
      } & MaterialFields<(typeof ROOM_MATERIALS)[number], Ref>
    >
  | Readonly<{
      op: 'facade';
      targets: readonly Readonly<{ readonly room: string; readonly wall: CardinalFacing }>[];
      openings: readonly FacadeOpeningSpec<Ref>[];
    }>
  | Readonly<{
      op: 'staircase';
      inRoom?: string;
      style: StairStyle;
      at: ExprVec2;
      yFrom?: StructureScalarExpr;
      yTo?: StructureScalarExpr;
      facing: CardinalFacing;
      width?: number;
      stair: string;
      landing?: string;
      rail?: string;
      headroom?: number;
    }>
  | Readonly<{
      op: 'weathering';
      rules: readonly WeatheringRule[];
    }>
  | Readonly<{
      op: 'anchor';
      name: string;
      schema: SocketSchema;
      at?: ExprVec3;
      room?: string;
      wall?: CardinalFacing;
      facing?: CardinalFacing;
      pool?: string;
      target?: string;
    }>
  | Readonly<{
      op: 'hook_decl';
    }>;

export interface StructurePrefab<Ref extends StructureDesignRef = never> {
  readonly id: string;
  readonly exported: boolean;
  readonly ops: readonly StructureOp<Ref>[];
}

export interface StructureSourceUnit<Ref extends StructureDesignRef = StructureDesignRef> {
  readonly kind: 'structure' | 'module';
  readonly id: string;
  readonly imports: readonly StructureImport[];
  readonly hookAliases?: readonly string[];
  readonly outputs: readonly RawDeclaredOutput[];
  readonly previews: readonly RawDeclaredPreview[];
  readonly traits: AssetTraits;
  readonly look?: LookBlockSpec;
  readonly params: Readonly<Record<string, StructureParamValue | Ref>>;
  /** Source expression of every scalar param, re-evaluated in order for `designs` variants. */
  readonly paramSources?: Readonly<Record<string, StructureScalarExpr>>;
  readonly rawDesigns?: Readonly<Record<string, Readonly<Record<string, AshfoxExpr>>>>;
  readonly designChecks?: Readonly<Record<string, readonly DesignCheck[]>>;
  readonly density: StructureDensity;
  readonly seed: number;
  readonly size: IntVec3 | null;
  readonly role?: StructureRole;
  /** Authored grid floor `origin_y <= 0`: author `y = origin_y` maps to grid `y = 0` (buried roots). */
  readonly originY?: number;
  readonly dataVersion: number;
  readonly palette: Readonly<Record<string, StructurePaletteEntry | Ref>>;
  readonly prefabs: readonly StructurePrefab<Ref>[];
  readonly ops: readonly StructureOp<Ref>[];
}

export class StructureInputError extends SourceInputError {
  constructor(detail: SourceInputDetail) {
    super(detail);
    this.name = 'StructureInputError';
  }
}

export interface Cursor {
  readonly tokens: readonly ProgramToken[];
  readonly file: string;
  offset: number;
}
