export declare const PROJECT_DOCUMENT_SCHEMA_VERSION: 1;
export declare const EXPORT_BUNDLE_SCHEMA_VERSION: 2;
export declare const DEFAULT_AUDIT_THRESHOLD: 75;

export type AuditQualityGrade = 'fail' | 'needs_work' | 'pass' | 'excellent';

export interface AuditSubmetricShape {
  readonly id: string;
  readonly label: string;
  readonly score: number;
  readonly maxScore: number;
  readonly value: number;
  readonly target: number;
  readonly detail: string;
}

export interface AuditDeductionRankable {
  readonly metricId: string;
  readonly lostPoints: number;
}

export interface AuditSuggestedFix {
  readonly target: string;
  readonly field: string;
  readonly delta?: readonly [number, number, number];
  readonly hint: string;
}

export interface AuditGateResultShape<TGateId extends string = string> {
  readonly id: TGateId;
  readonly passed: boolean;
  readonly message: string;
  readonly fix: string;
}

export interface AuditGateBase<
  TGateId extends string = string,
> extends AuditGateResultShape<TGateId> {
  readonly targets: readonly string[];
  readonly suggestedFix?: AuditSuggestedFix;
}

export interface AuditPillarReportShape<TPillarId extends string = string> {
  readonly id: TPillarId;
  readonly label: string;
  readonly score: number;
  readonly maxScore: number;
  readonly metrics: readonly AuditSubmetricShape[];
}

export interface AuditDeductionShape<
  TPillarId extends string = string,
> extends AuditDeductionRankable {
  readonly pillar: TPillarId | 'gate';
  readonly summary: string;
  readonly fix: string;
}

export interface AuditDeductionBase<
  TPillarId extends string = string,
> extends AuditDeductionShape<TPillarId> {
  readonly targets: readonly string[];
  readonly suggestedFix?: AuditSuggestedFix;
}

export interface AuditReportShape<
  TProfile extends string,
  TGate extends AuditGateResultShape,
  TPillar extends AuditPillarReportShape,
  TDeduction extends AuditDeductionShape,
> {
  readonly schemaVersion: 1;
  readonly profile: TProfile;
  readonly threshold: number;
  readonly passed: boolean;
  readonly score: number;
  readonly grade: AuditQualityGrade;
  readonly hardGates: readonly TGate[];
  readonly pillars: readonly TPillar[];
  readonly topDeductions: readonly TDeduction[];
}

export type ContractEasing = 'linear' | 'smooth' | 'ease_in' | 'ease_out' | 'ease_in_out' | 'snap';
export type EasingSnapMode = 'step' | 'power';

export declare const align4: (value: number) => number;
export declare const compareText: (left: string, right: string) => number;
export declare const encodeUtf8: (value: string) => Uint8Array;
export declare const decodeUtf8: (bytes: Uint8Array) => string;
export declare const clamp: (value: number, min: number, max: number) => number;
export declare const clamp01: (value: number) => number;
export declare const clampByte: (value: number) => number;
export declare const modInt: (value: number, modulus: number) => number;
export declare const lerp: (a: number, b: number, t: number) => number;
export declare const smoothstep01: (t: number) => number;
export declare const smoothstep: (edge0: number, edge1: number, x: number) => number;
export declare const applyEasing: (
  t: number,
  easing?: ContractEasing,
  snapMode?: EasingSnapMode,
) => number;
export declare const srgbChannelToLinear: (c: number) => number;
export declare const linearChannelToSrgb: (c: number) => number;
export declare const FNV1A_OFFSET: 2166136261;
export declare const FNV1A_PRIME: 16777619;
export declare const fnv1a32: (input: string | Uint8Array, seed?: number) => number;
export declare const assertClosedKeys: (
  record: Readonly<Record<string, unknown>>,
  allowed: Iterable<string>,
  pathOrOnUnknown?: string | ((key: string, allowed: ReadonlySet<string>) => never),
) => void;
export declare const nextPow2: (value: number, minSize?: number, maxSize?: number) => number;
export declare const ramp: (value: number, low: number, high: number) => number;
export declare const round2: (value: number) => number;
export declare const round4: (value: number) => number;
export declare const auditSubmetric: (
  id: string,
  label: string,
  ratio: number,
  maxScore: number,
  value: number,
  target: number,
  detail: string,
) => AuditSubmetricShape;
export declare const gradeForAudit: (
  allGates: boolean,
  score: number,
  passed: boolean,
  threshold?: number,
) => AuditQualityGrade;
export declare const rankTopAuditDeductions: <
  TGate extends AuditDeductionRankable,
  TPillar extends AuditDeductionRankable,
>(
  gateDeductions: readonly TGate[],
  pillarDeductions: readonly TPillar[],
  limit?: number,
) => readonly (TGate | TPillar)[];

export declare const isClosedContractRecord: (
  value: unknown,
) => value is Readonly<Record<string, unknown>>;
export declare const isDenseContractArray: (
  value: unknown,
  expectedLength?: number,
) => value is readonly unknown[];
export declare const hasExactContractKeys: (value: object, keys: ReadonlySet<string>) => boolean;
export declare const isCanonicalIsoDate: (value: unknown) => value is string;
export declare const isNonEmptyContractText: (value: unknown) => value is string;
export declare const utf8ContractByteLength: (value: string, maxBytes?: number) => number;
export declare const exceedsUtf8ByteLimit: (value: string, maxBytes: number) => boolean;
export declare const damerauLevenshtein: (a: string, b: string, limit?: number) => number;
export declare const toSnakeCaseTrap: (raw: string) => string | null;
export declare const suggestClosest: (
  input: string,
  candidates: Iterable<string>,
  maxDistance?: number,
) => string | null;

export declare const ASHFOX_TOP_KINDS: import('./language').ProgramKinds;
export declare const ASHFOX_UNIT_SUFFIXES: readonly string[];
export declare const ASHFOX_LANGUAGE_KEYWORDS: readonly string[];

type ProgramTokenKind = 'identifier' | 'number' | 'string' | 'color' | 'symbol' | 'eof';

export interface ProgramToken {
  readonly kind: ProgramTokenKind;
  readonly value: string;
  readonly span: LineTableSpan;
}

export interface LineTable {
  readonly length: number;
  readonly starts: readonly number[];
}

import type { LineTableSpan } from './diagnostic';
export declare const createLineTable: (source: string) => LineTable;
export declare const spanInLineTable: (
  table: LineTable,
  start: number,
  end: number,
) => LineTableSpan;
export declare const sourceSpanFromLineTable: (
  source: string,
  start: number,
  end: number,
) => LineTableSpan;

export declare const skipAshfoxSpace: (
  source: string,
  offset: number,
) => { readonly next: number; readonly unclosedComment: boolean };
export declare const readAshfoxIdent: (source: string, offset: number) => string | null;
export declare const readAshfoxString: (
  source: string,
  offset: number,
) => { readonly value: string; readonly next: number } | null;
export declare const readAshfoxUnitSuffix: (
  source: string,
  offset: number,
) => { readonly unit: string; readonly next: number } | null;

import type { DeclSchema, DesignUnit, FieldType } from './language';
export type {
  DeclSchema,
  DesignUnit,
  FieldType,
  HookLiteralType,
  RefTarget,
  LanguageDescription,
  LanguageUnit,
  LanguageDeclaration,
  RegisteredSchema,
} from './language';

export type DesignValue =
  | { readonly kind: 'bool'; readonly value: boolean }
  | { readonly kind: 'string'; readonly value: string }
  | { readonly kind: 'color'; readonly value: string }
  | {
      readonly kind: 'number';
      readonly numerator: bigint;
      readonly denominator: bigint;
      readonly unit: DesignUnit;
    }
  | { readonly kind: 'tuple'; readonly items: readonly DesignValue[] };

export type DesignAstExpr =
  | {
      readonly kind: 'boolean';
      readonly value: boolean;
      readonly span: LineTableSpan;
    }
  | {
      readonly kind: 'string';
      readonly value: string;
      readonly span: LineTableSpan;
    }
  | {
      readonly kind: 'color';
      readonly value: string;
      readonly span: LineTableSpan;
    }
  | {
      readonly kind: 'number';
      readonly numerator: bigint;
      readonly denominator: bigint;
      readonly text: string;
      readonly unit: DesignUnit;
      readonly rawUnit: string;
      readonly span: LineTableSpan;
    }
  | {
      readonly kind: 'path';
      readonly segments: readonly string[];
      readonly value: string;
      readonly span: LineTableSpan;
    }
  | {
      readonly kind: 'unary';
      readonly operator: '+' | '-';
      readonly operand: DesignAstExpr;
      readonly span: LineTableSpan;
    }
  | {
      readonly kind: 'binary';
      readonly operator: string;
      readonly left: DesignAstExpr;
      readonly right: DesignAstExpr;
      readonly span: LineTableSpan;
    }
  | {
      readonly kind: 'tuple';
      readonly elements: readonly DesignAstExpr[];
      readonly span: LineTableSpan;
    }
  | {
      readonly kind: 'call';
      readonly callee: string;
      readonly args: readonly DesignAstExpr[];
      readonly span: LineTableSpan;
    }
  | {
      readonly kind: 'member';
      readonly object: DesignAstExpr;
      readonly member: string;
      readonly span: LineTableSpan;
    };

export interface DesignCheckEntry<TSpan = LineTableSpan> {
  readonly name: string;
  readonly expr: DesignAstExpr;
  readonly span: TSpan;
}

export interface DesignEvalContext {
  readonly onLimit?: (file: string, offset: number) => never;
  readonly deferUnresolvedChecks?: boolean;
  readonly external?: (path: string) => DesignValue | null;
  readonly unitKey?: string;
}

export interface CrossDesignModuleInput<TSpan = LineTableSpan> {
  readonly imports: readonly {
    readonly path: string;
    readonly alias: string;
  }[];
  readonly rawDesigns?: Readonly<Record<string, Readonly<Record<string, DesignAstExpr>>>>;
  readonly designChecks?: Readonly<Record<string, readonly DesignCheckEntry<TSpan>[]>>;
}

export type ExactErrorCode =
  | 'invalid-number'
  | 'invalid-vector'
  | 'invalid-type'
  | 'unit-mismatch'
  | 'unknown-call'
  | 'invalid-call'
  | 'invalid-operator'
  | 'division-by-zero'
  | 'rational-limit';

export type ExactResult<T> =
  | { readonly ok: true; readonly value: T }
  | { readonly ok: false; readonly error: ExactErrorCode; readonly message: string };

export type DesignNumberValue = Extract<DesignValue, { readonly kind: 'number' }>;

export declare const NUMERIC_DESIGN_BUILTINS: ReadonlySet<string>;
export declare const DECLARED_DESIGN_UNITS: Readonly<Record<string, DesignUnit>>;
export declare const DESIGN_UNIT_TO_SHORT: Readonly<Record<DesignUnit, string>>;
export declare const SHORT_TO_DESIGN_UNIT: Readonly<Record<string, DesignUnit>>;

type Rational = { readonly numerator: bigint; readonly denominator: bigint };
export declare function exactDecimalParts(text: string, maxExponent?: number): Rational | null;
export declare const ashfoxNumberRatio: (value: Rational) => number;
export declare const isExactWithinBudget: (numerator: bigint, denominator: bigint) => boolean;
export declare const normalizeDesignUnit: (
  unit: DesignUnit,
  rawUnit?: string,
) => {
  readonly unit: DesignUnit;
  readonly numFactor: bigint;
  readonly denFactor: bigint;
};
export declare const exactNumber: (
  numerator: bigint,
  denominator: bigint,
  unit: DesignUnit,
  rawUnit?: string,
) => ExactResult<DesignNumberValue>;
export declare const exactQuotient: (
  left: Rational,
  right: Rational,
  unit: DesignUnit,
) => ExactResult<DesignNumberValue>;
export declare const mulUnit: <U extends DesignUnit>(left: U, right: U) => U | null;
export declare const exactScalarBinary: (
  operator: string,
  left: Rational & { readonly unit: DesignUnit },
  right: Rational & { readonly unit: DesignUnit },
) => ExactResult<DesignNumberValue | Extract<DesignValue, { readonly kind: 'bool' }>>;
export declare const evalDesignBuiltin: (
  callee: string,
  args: readonly DesignValue[],
) => ExactResult<DesignValue>;
export declare const compareDesignNums: (a: Rational, b: Rational) => number;
export declare const makeDesignNumber: (
  numerator: bigint,
  denominator: bigint,
  unit: DesignUnit,
  rawUnit?: string,
) => DesignNumberValue | null;

export declare const evalDesignExpr: (
  expr: DesignAstExpr,
  designName: string,
  allDesigns: ReadonlyMap<string, ReadonlyMap<string, DesignAstExpr>>,
  cache: Map<string, DesignValue | null>,
  active: Set<string>,
  ctx?: DesignEvalContext,
) => DesignValue | null;

export declare const coerceDesignExprUnit: <T extends { readonly kind: string }>(
  expr: T,
  unit: DesignUnit | null,
) => T;

export declare const resolveDesignFields: (
  designs: Map<string, ReadonlyMap<string, DesignAstExpr>>,
  cache: Map<string, DesignValue | null>,
  active: Set<string>,
  ctx?: DesignEvalContext,
) => void;

export declare const verifyDesignChecks: <TSpan>(
  out: ReadonlyMap<string, ReadonlyMap<string, DesignAstExpr>>,
  checksByDesign: readonly {
    readonly designName: string;
    readonly checks: readonly DesignCheckEntry<TSpan>[];
  }[],
  cache: Map<string, DesignValue | null>,
  active: Set<string>,
  onFailure?: (designName: string, checkName: string, span: TSpan) => never,
  ctx?: DesignEvalContext,
) => void;

export declare const resolveCrossModuleDesigns: <TSpan = LineTableSpan>(
  units: ReadonlyMap<string, CrossDesignModuleInput<TSpan>>,
  resolveImport: (ownerPath: string, specifier: string) => string,
  onImportUsed?: (ownerPath: string, alias: string) => void,
  onCheckFailure?: (filePath: string, designName: string, checkName: string, span: TSpan) => never,
  onLimit?: DesignEvalContext['onLimit'],
) => ReadonlyMap<string, Readonly<Record<string, Readonly<Record<string, DesignAstExpr>>>>>;

export declare const numberParts: (token: ProgramToken) => {
  text: string;
  rawUnit: string;
};
export declare const parseDesignExpr: (tokens: readonly ProgramToken[]) => DesignAstExpr | null;

export declare const escapeHtml: (value: unknown) => string;
export declare const MIME_BY_EXT: Readonly<Record<string, string>>;
export declare const mimeTypeForPath: (filePath: string) => string;

export interface WaveformBar {
  readonly index: number;
  readonly ratio: number;
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
}
export interface WaveformBarOptions {
  readonly width: number;
  readonly height: number;
  readonly paddingY?: number;
  readonly minBarHeight?: number;
  readonly barWidthRatio?: number;
  readonly minBarWidth?: number;
  readonly minCeiling?: number;
}
export interface WaveformSvgOptions {
  readonly color?: string;
  readonly barStep?: number;
  readonly barWidth?: number;
  readonly height?: number;
  readonly maxBarHeight?: number;
  readonly minBarHeight?: number;
  readonly rx?: number;
}
export declare const computeWaveformBars: (
  peaks: readonly number[],
  options: WaveformBarOptions,
) => WaveformBar[];
export declare const renderWaveformSvg: (
  peaks: readonly number[],
  options?: WaveformSvgOptions,
) => string;

export interface DocsTopicEntry {
  readonly topic: string;
  readonly title: string;
  readonly description: string;
  readonly source: string;
}

export declare const DOCS_TOPICS: readonly DocsTopicEntry[];
export declare const DOCS_TOPIC_IDS: readonly string[];
export declare const findDocsTopic: (topic: string) => DocsTopicEntry | undefined;

export interface SkillInstallTarget {
  readonly client: string;
  readonly project: string;
  readonly user: string;
}

export declare const SKILL_INSTALL_TARGETS: readonly SkillInstallTarget[];

export declare const encodeBase64Bytes: (bytes: Uint8Array) => string;
/** Unsigned IEEE 802.3 CRC-32 of `bytes[start..end)`. */
export declare const crc32: (bytes: Uint8Array, start?: number, end?: number) => number;
/** Visits every lit `(column, row)` cell of `text` in the shared 5x7 pixel font (6-cell advance). */
export declare const forEachPixelFontDot: (
  text: string,
  visit: (column: number, row: number) => void,
) => void;
export declare const encodeTransportJson: (value: unknown) => string;
export declare const reviveTransportBytes: (raw: unknown, expectedLength?: number) => Uint8Array;
export interface DeterministicZipOptions {
  readonly level?: 0 | 1 | 2 | 3 | 4 | 5 | 6 | 7 | 8 | 9;
  readonly os?: number;
  readonly attrs?: number;
}
export declare const deterministicZipEntries: (
  entries: Iterable<readonly [string, Uint8Array]>,
  options?: DeterministicZipOptions,
) => Record<string, [Uint8Array, DeterministicZipOptions & { readonly mtime: Date }]>;

import type { DiagnosticDetails, DeclarationDiagnostic } from './diagnostic';
export * from './diagnostic';
export declare function suggestionText(
  actual: string,
  names: Iterable<string>,
  limit?: number,
): string;
export declare const choiceVocabulary: import('./diagnostic').ChoiceVocabulary;
export declare function choices(
  actual: string,
  candidates: Iterable<string>,
  type?: string,
  maxDistance?: number,
): DiagnosticDetails;
export declare function diagnosticDetails(details: DiagnosticDetails): DiagnosticDetails;
export declare const declFailure: import('./diagnostic').DeclFailure;
export declare function rootDiagnostics<
  T extends { readonly code: string; readonly span: LineTableSpan },
>(diagnostics: readonly T[]): T[];

export type DeclarationExpression = { readonly span: LineTableSpan } & (
  | Extract<DesignAstExpr, { kind: 'number' }>
  | { readonly kind: 'string' | 'color' | 'path'; readonly value: string }
  | { readonly kind: 'boolean'; readonly value: boolean }
  | {
      readonly kind: 'unary';
      readonly operator: '+' | '-';
      readonly operand: DeclarationExpression;
    }
  | {
      readonly kind: 'tuple' | 'list';
      readonly elements: readonly DeclarationExpression[];
    }
  | { readonly kind: 'map'; readonly entries: readonly DeclarationEntry[] }
  | { readonly kind: 'binary' | 'call' | 'member' }
  | { readonly kind: 'child'; readonly key: string }
  | { readonly kind: 'invalid' }
  | { readonly kind: 'scalar'; readonly value: number }
  | {
      readonly kind: 'range';
      readonly min: DeclarationExpression;
      readonly max: DeclarationExpression;
    }
  | {
      readonly kind: 'transition';
      readonly steps: readonly { readonly value: DeclarationExpression }[];
    }
);
interface DeclarationEntry {
  readonly key: string;
  readonly value: DeclarationExpression;
  readonly span: LineTableSpan;
}
export declare function createDeclarationImports(): ReadonlySet<string> & {
  add(name: string): void;
};
interface DeclarationScope {
  readonly schemas: Readonly<Record<string, DeclSchema>>;
  readonly imports: ReadonlySet<string>;
}
interface DeclarationResult {
  readonly value: Readonly<Record<string, unknown>> | null;
  readonly diagnostics: readonly DeclarationDiagnostic[];
}
/** Source expressions participate in field validation but stay in the caller's AST. */
export declare function readDeclaration<T extends { readonly span: LineTableSpan }>(
  schema: DeclSchema,
  block: {
    readonly entries: readonly T[];
    readonly span: LineTableSpan;
  },
  scope: DeclarationScope,
  source: {
    readonly keyOf: (entry: T) => string;
    readonly isExpression: (key: string) => boolean;
    readonly input: (entry: T, key: string) => DeclarationExpression;
  },
): DeclarationResult;
export declare function readDeclaration(
  schema: DeclSchema | string,
  block: {
    readonly entries: readonly DeclarationEntry[];
    readonly span: LineTableSpan;
  },
  scope: DeclarationScope,
): DeclarationResult;
export declare function blockSchema(
  id: string,
  required: readonly string[],
  optional?: readonly string[],
): DeclSchema;
export declare function loweredBlock(
  record: Readonly<Record<string, unknown>>,
): Parameters<typeof readDeclaration>[1];
export declare function literalExpression(value: unknown): DeclarationExpression;
export declare function readLiteral(
  type: FieldType,
  value: DeclarationExpression,
): ReturnType<typeof readDeclaration>;
