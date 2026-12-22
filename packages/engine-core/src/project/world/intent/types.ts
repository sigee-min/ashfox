/**
 * Owner: #3715 (domain-neutral world intent contracts).
 * Guarantees: immutable, span-carrying records; integer block X/Z and half-block Y ticks.
 * WorldExteriorPort, WorldPackModule, and CardinalDir align with #3716-#3718 for #3719.
 */
import type { SourceDiagnostic, SourceSpan } from '../../source/contract';

export type WorldPackKind =
  | 'terrain'
  | 'water'
  | 'surface'
  | 'structure'
  | 'prop'
  | 'actor'
  | 'look'
  | 'navigation'
  | 'interaction'
  | 'life'
  | 'audio';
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
  | 'ref'
  | 'refList';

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
  readonly defaultText?: string;
  readonly help: string;
}

export interface WorldIntentDiagnostic extends SourceDiagnostic {
  readonly path: string;
}

export type DiagSink = (code: string, message: string, span: SourceSpan, hint: string) => void;

// Stub aligned with #3718 (access).
export interface CardinalDir {
  readonly dx: -1 | 0 | 1;
  readonly dz: -1 | 0 | 1;
}

// Stub aligned with #3718 (access).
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
  readonly ref?: string;
  readonly ports?: readonly WorldExteriorPort[];
  readonly tags?: readonly string[];
}

export interface WorldPackModule {
  readonly path: string;
  readonly imports?: Readonly<Record<string, string>>;
  readonly exports: readonly WorldPackExport[];
}

export interface WorldResolvedRef {
  readonly kind: WorldPackKind;
  readonly alias: string;
  readonly name: string;
  readonly packPath: string;
  readonly id: string;
  readonly ports?: readonly WorldExteriorPort[];
  readonly tags?: readonly string[];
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

export type ParsedWorldValue =
  | ParsedWorldNumber
  | { readonly kind: 'ref'; readonly parts: readonly string[]; readonly span: SourceSpan }
  | {
      readonly kind: 'tuple';
      readonly items: readonly ParsedWorldNumber[];
      readonly span: SourceSpan;
    }
  | {
      readonly kind: 'list';
      readonly items: readonly (readonly string[])[];
      readonly span: SourceSpan;
    };

export interface ParsedWorldField {
  readonly value: ParsedWorldValue;
  readonly span: SourceSpan;
}
