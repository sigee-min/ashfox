import {
  declFailure,
  type DiagnosticDetails,
  type HookLiteralType,
} from '@ashfox/internal-contracts';
import type { SourcePosition } from '../project/source/contract';
import type { ModelColliderSet } from '../model/collider';
import type { ModelDamageStateMeta } from '../model/hitzone';
import type { Vec2, Vec3 } from '../model/identity';
import type { LightEmission } from '../project/structure/interiorKinds';
import type { CardinalFacing } from '../project/structure/facings';

export const HOOKS_DOCUMENT_SCHEMA_VERSION = 1 as const;

export type HookTargetKind = 'anchor' | 'volume' | 'cue' | 'meta';

export type HookFacing = CardinalFacing | 'up' | 'down';

export type HookUnitKind = 'module' | 'structure' | 'model' | 'sprite' | 'sound' | 'vfx' | 'hooks';

export type HookNumberUnit =
  | 'plain'
  | 'second'
  | 'ms'
  | 'degree'
  | 'texel'
  | 'unit'
  | 'block'
  | 'hz'
  | 'khz'
  | 'db'
  | 'lufs'
  | 'st'
  | 'cents'
  | 'percent';

export interface HookSourceSpan {
  readonly file: string;
  readonly start: SourcePosition;
  readonly end: SourcePosition;
}

export interface HookDiagnostic extends DiagnosticDetails {
  readonly severity: 'error' | 'warning';
  readonly code: string;
  readonly message: string;
  readonly hint?: string;
  readonly file: string;
  readonly line: number;
  readonly column: number;
  readonly token: string;
  readonly span: HookSourceSpan;
}

export const createHookDiagnostic = (
  code: string,
  message: string,
  span: HookSourceSpan,
  token: string,
  options?: {
    readonly severity?: 'error' | 'warning';
    readonly hint?: string;
    readonly details?: DiagnosticDetails;
  },
): HookDiagnostic => {
  const {
    file,
    start: { line, column },
  } = span;
  return Object.freeze({
    ...declFailure(code, message, span, options?.details),
    ...(options?.severity !== undefined ? { severity: options.severity } : {}),
    file,
    line,
    column,
    token,
    span,
    ...(options?.hint !== undefined ? { hint: options.hint } : {}),
  });
};

export interface SeatProfile {
  readonly id: string;
  readonly offsetBlocks: Vec3;
  readonly rotationDegrees: Vec3;
}

export type HookFieldType = HookLiteralType & { readonly profiles?: readonly SeatProfile[] };

export const profileType = (profiles: readonly SeatProfile[]): HookFieldType => ({
  kind: 'union',
  values: profiles.map((p) => p.id),
  profiles,
});

export type HookCompiledValue = string | number | boolean | Vec2 | Vec3;

export type HookAstValue =
  | Readonly<{ kind: 'string'; value: string; span: HookSourceSpan }>
  | Readonly<{
      kind: 'number';
      value: number;
      unit: HookNumberUnit;
      raw?: string;
      span: HookSourceSpan;
    }>
  | Readonly<{ kind: 'bool'; value: boolean; span: HookSourceSpan }>
  | Readonly<{ kind: 'vec2'; value: Vec2; unit: HookNumberUnit; span: HookSourceSpan }>
  | Readonly<{ kind: 'vec3'; value: Vec3; unit: HookNumberUnit; span: HookSourceSpan }>
  | Readonly<{ kind: 'ref'; value: string; span: HookSourceSpan }>;

export interface HookSchemaField {
  readonly name: string;
  readonly type: HookFieldType;
  readonly optional: boolean;
  readonly unit?: HookNumberUnit;
  /** Numeric defaults, like `type` bounds, are expressed in `unit` when one is declared. */
  readonly defaultValue?: HookAstValue;
  readonly span: HookSourceSpan;
}

// A null binding names a field of the declaring schema. All other bindings are literals.
export const CAPABILITY_BINDINGS = {
  entry: { transform: 'at', target: 'socket', wall: null },
  hinge: { pivot: 'at', target: null, swing: null },
  slide: { pivot: 'at', target: null, travel: null },
  seat: { transform: 'at', target: 'placement', pose: null },
  hit_region: { transform: 'bounds', target: 'bone', multiplier: null },
  ownership: {
    transform: 'at',
    target: 'placement',
    emits: null,
    exclude: null,
    initial: null,
    color: null,
    intensity: null,
    radius: null,
    emission: null,
  },
} as const;

type Bindings = typeof CAPABILITY_BINDINGS;
export type HookCapability = {
  [K in keyof Bindings]: { readonly kind: K } & {
    readonly [F in keyof Bindings[K]]: Bindings[K][F] extends null ? string : Bindings[K][F];
  };
}[keyof Bindings];

export interface HookSchemaDecl {
  readonly capability?: HookCapability;
  readonly id: string;
  readonly namespace: string;
  readonly name: string;
  readonly exported: boolean;
  readonly inline: boolean;
  readonly targets: readonly HookTargetKind[];
  readonly fields: readonly HookSchemaField[];
  readonly mcBlock?: string;
  readonly span: HookSourceSpan;
}

export interface HookImportDecl {
  readonly path: string;
  readonly alias: string;
  readonly span: HookSourceSpan;
}

export type HookParentRef =
  | Readonly<{ kind: 'root' }>
  | Readonly<{ kind: 'bone'; id: string }>
  | Readonly<{ kind: 'room'; id: string }>
  | Readonly<{ kind: 'floor'; id: string }>
  | Readonly<{ kind: 'surface'; id: string }>;

export interface HookPropAssignment {
  readonly name: string;
  readonly value: HookAstValue;
  readonly span: HookSourceSpan;
}

export type HookEnclosureKind = 'enclosed' | 'semi_open' | 'open' | 'outdoor';

export interface HookEnclosure {
  readonly kind: HookEnclosureKind;
  readonly enclosed: boolean;
  readonly acousticProfile?: string;
  readonly shelterRatio?: number;
}

export interface HookAnchorPlacement {
  readonly span: HookSourceSpan;
  readonly decl?: HookAnchorDecl | HookMcBlockDecl;
  readonly instance: string;
  /** Maps the authored point of the anchor, local to its room or floor, to the grid. */
  readonly frame: {
    readonly offset: Vec3;
    readonly rotate: import('../project/structure/facings').BlockRotation;
    readonly mirrorX: boolean;
  };
  readonly kind: 'anchor' | 'target' | 'socket';
}

export interface HookAnchorDecl {
  readonly placement?: HookAnchorPlacement;
  readonly kind: 'anchor';
  readonly id: string;
  readonly schema: string;
  readonly parent?: HookParentRef;
  readonly at?: Vec3;
  readonly space: '2d' | '3d';
  readonly facing?: HookFacing;
  readonly normal?: Vec3;
  readonly rotate?: Vec3;
  readonly mcBlock?: string;
  readonly props: readonly HookPropAssignment[];
  readonly span: HookSourceSpan;
}

export interface HookVolumeDecl {
  readonly kind: 'volume';
  readonly id: string;
  readonly schema: string;
  readonly parent?: HookParentRef;
  readonly from?: Vec3;
  readonly to?: Vec3;
  readonly space: '2d' | '3d';
  readonly rotate?: Vec3;
  readonly enclosure?: HookEnclosure;
  readonly mcBlock?: string;
  readonly props: readonly HookPropAssignment[];
  readonly span: HookSourceSpan;
}

/** A volume a component declares; each use of the component places its own copy. */
export interface HookComponentVolume extends HookVolumeDecl {
  readonly component: string;
}

export interface HookCueDecl {
  readonly kind: 'cue';
  readonly id: string;
  readonly schema: string;
  readonly clip?: string;
  readonly at?: number;
  readonly from?: number;
  readonly to?: number;
  readonly frame?: number;
  readonly props: readonly HookPropAssignment[];
  readonly span: HookSourceSpan;
}

export interface HookMetaDecl {
  readonly kind: 'meta';
  readonly id: string;
  readonly schema: string;
  readonly target?: string;
  readonly props: readonly HookPropAssignment[];
  readonly span: HookSourceSpan;
}

export type HookZoneShape = 'rect' | 'octagon' | 'box';

export interface HookZoneDecl {
  readonly kind: 'zone';
  readonly id: string;
  readonly schema?: string;
  readonly parent?: HookParentRef;
  readonly from?: Vec3;
  readonly to?: Vec3;
  readonly enclosure: HookEnclosure;
  readonly shape?: HookZoneShape;
  readonly props: readonly HookPropAssignment[];
  readonly span: HookSourceSpan;
}

export interface HookMcBlockDecl {
  readonly kind: 'target';
  readonly targetId: string;
  readonly blockState: string;
  readonly span: HookSourceSpan;
}

export interface HookSourceUnit {
  readonly header: string | null;
  readonly unitKind: HookUnitKind;
  readonly id: string;
  readonly file: string;
  readonly imports: readonly HookImportDecl[];
  readonly schemas: readonly HookSchemaDecl[];
  readonly anchors: readonly HookAnchorDecl[];
  readonly volumes: readonly HookVolumeDecl[];
  readonly componentVolumes: readonly HookComponentVolume[];
  readonly cues: readonly HookCueDecl[];
  readonly meta: readonly HookMetaDecl[];
  readonly zones: readonly HookZoneDecl[];
  readonly mcBlocks: readonly HookMcBlockDecl[];
}

export interface HookParseResult {
  readonly ok: boolean;
  readonly unit: HookSourceUnit;
  readonly diagnostics: readonly HookDiagnostic[];
}

export interface CompiledVolumeObb {
  readonly center: Vec3;
  readonly halfExtents: Vec3;
  readonly axes: readonly [Vec3, Vec3, Vec3];
  readonly rotation: Vec3;
}

/** Compile-time part references. Only final element ranges belong in the delivered asset. */
export const LIGHT_PARTS = Symbol('light parts');

export type EntryBinding = Readonly<{ kind: 'entry'; target: string }>;

export interface CompiledAnchor {
  readonly placement?: string;
  readonly aperture?: string;
  readonly capability?:
    | EntryBinding
    | Readonly<{
        kind: 'ownership';
        target: string;
        initial: boolean;
        color: string;
        intensity: number;
        radius: number;
        emission?: LightEmission;
      }>
    | Readonly<{ kind: 'seat'; target: string; profile: SeatProfile }>
    | Readonly<{ kind: 'hinge'; target: string; swingDegrees: number }>
    | Readonly<{ kind: 'slide'; target: string; travelBlocks: number }>;
  readonly [LIGHT_PARTS]?: { span: HookSourceSpan; emits?: string[]; exclude?: string[] };
  readonly id: string;
  readonly schema: string;
  readonly position: Vec3;
  readonly normal: Vec3;
  readonly rotation: Vec3;
  readonly space: '2d' | '3d';
  readonly parent?: HookParentRef;
  readonly room?: string;
  readonly bone?: string;
  readonly floor?: string;
  readonly mcBlock?: string;
  readonly props: Readonly<Record<string, HookCompiledValue>>;
}

export interface CompiledVolume {
  readonly capability?: Readonly<{ kind: 'hit_region'; target: string; multiplier: number }>;
  readonly id: string;
  readonly schema: string;
  readonly min: Vec3;
  readonly max: Vec3;
  readonly obb: CompiledVolumeObb;
  readonly space: '2d' | '3d';
  readonly parent?: HookParentRef;
  readonly room?: string;
  readonly bone?: string;
  readonly floor?: string;
  readonly enclosure?: HookEnclosure;
  readonly mcBlock?: string;
  readonly props: Readonly<Record<string, HookCompiledValue>>;
}

export interface CompiledCue {
  readonly id: string;
  readonly schema: string;
  readonly clip?: string;
  readonly at?: number;
  readonly from?: number;
  readonly to?: number;
  readonly frame?: number;
  readonly props: Readonly<Record<string, HookCompiledValue>>;
}

export interface CompiledMeta {
  readonly id: string;
  readonly schema: string;
  readonly target?: string;
  readonly props: Readonly<Record<string, HookCompiledValue>>;
}

export interface CompiledZone {
  readonly id: string;
  readonly schema?: string;
  readonly min: Vec3;
  readonly max: Vec3;
  readonly obb: CompiledVolumeObb;
  readonly enclosure: HookEnclosure;
  readonly shape?: HookZoneShape;
  readonly parent?: HookParentRef;
  readonly props: Readonly<Record<string, HookCompiledValue>>;
}

export interface HooksDocument {
  readonly schemaVersion: typeof HOOKS_DOCUMENT_SCHEMA_VERSION;
  readonly assetId: string;
  readonly schemas: readonly HookSchemaDecl[];
  readonly anchors: readonly CompiledAnchor[];
  readonly volumes: readonly CompiledVolume[];
  readonly cues: readonly CompiledCue[];
  readonly meta: readonly CompiledMeta[];
  readonly zones: readonly CompiledZone[];
  readonly colliders?: ModelColliderSet;
  readonly damageState?: ModelDamageStateMeta;
}

export interface HookValidationOptions {
  readonly importedUnits?: Readonly<Record<string, HookSourceUnit>>;
  readonly validParentIds?: Readonly<{
    readonly bones?: readonly string[];
    readonly rooms?: readonly string[];
    readonly floors?: readonly string[];
  }>;
}

export interface HookValidationResult {
  readonly ok: boolean;
  readonly document: HooksDocument;
  readonly diagnostics: readonly HookDiagnostic[];
}

export interface HookBoneTransform {
  readonly id: string;
  readonly parentId?: string;
  readonly translation: Vec3;
  readonly rotation?: Vec3;
  readonly scale?: Vec3;
}

export interface HookRoomBounds {
  readonly id: string;
  readonly min: Vec3;
  readonly max: Vec3;
}

export interface HookFloorFrame {
  readonly id: string;
  readonly y: number;
  readonly height: number;
}

export type HookTransformStep =
  | Readonly<{ kind: 'translate'; offset: Vec3 }>
  | Readonly<{ kind: 'rotate'; degrees: Vec3; pivot?: Vec3 }>;

/** Component volumes placed on a model, validated with the schemas of their own source. */
export interface PlacedVolumes {
  readonly path: string;
  readonly volumes: readonly HookVolumeDecl[];
}

export interface HookTransformContext {
  readonly placedVolumes?: readonly PlacedVolumes[];
  readonly placedAnchors?: readonly HookAnchorPlacement[];
  readonly states?: import('../model/compiled').CompiledModel['states'];
  readonly bones?: Readonly<Record<string, HookBoneTransform>>;
  readonly rooms?: Readonly<Record<string, HookRoomBounds>>;
  readonly floors?: Readonly<Record<string, HookFloorFrame>>;
  readonly postTransforms?: readonly HookTransformStep[];
}
