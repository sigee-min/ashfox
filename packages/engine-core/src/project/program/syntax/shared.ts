import { type DiagnosticDetails } from '@ashfox/internal-contracts';
import type { SourceSpan } from '../../source/contract';
import type { MaskPrimitive } from '../../../textures/shape/contract';
import type { ProgramToken as Token } from './lex';

/**
 * The source-level scalar vocabulary shared by asset programs.  These types
 * deliberately contain no model, component, or runtime concepts.
 */
export type ProgramUnit = 'plain' | 'unit' | 'texel' | 'degree' | 'second' | 'ratio';

interface ProgramExprBase {
  readonly span: SourceSpan;
}

export interface ProgramNumberExpr extends ProgramExprBase {
  readonly kind: 'number';
  /** Exact source value. Floating point exists only at target lowering. */
  readonly numerator: bigint;
  readonly denominator: bigint;
  readonly text: string;
  readonly unit: ProgramUnit;
  readonly rawUnit: string;
}

export interface ProgramStringExpr extends ProgramExprBase {
  readonly kind: 'string';
  readonly value: string;
}

export interface ProgramBooleanExpr extends ProgramExprBase {
  readonly kind: 'boolean';
  readonly value: boolean;
}

export interface ProgramColorExpr extends ProgramExprBase {
  readonly kind: 'color';
  readonly value: string;
}

export interface ProgramNameExpr extends ProgramExprBase {
  readonly kind: 'name';
  readonly value: string;
}

export interface ProgramUnaryExpr extends ProgramExprBase {
  readonly kind: 'unary';
  readonly operator: '+' | '-';
  readonly operand: ProgramExpr;
}

export type ProgramBinaryOperator =
  '+' | '-' | '*' | '/' | '%' | '==' | '!=' | '<' | '<=' | '>' | '>=';

interface ProgramBinaryExpr extends ProgramExprBase {
  readonly kind: 'binary';
  readonly operator: ProgramBinaryOperator;
  readonly left: ProgramExpr;
  readonly right: ProgramExpr;
}

export interface ProgramVectorExpr extends ProgramExprBase {
  readonly kind: 'vector';
  readonly values: readonly ProgramExpr[];
}

export interface ProgramCallExpr extends ProgramExprBase {
  readonly kind: 'call';
  readonly name: string;
  readonly args: readonly ProgramExpr[];
}

/** Member access is intentionally closed to the three vector components. */
export interface ProgramMemberExpr extends ProgramExprBase {
  readonly kind: 'member';
  readonly object: ProgramExpr;
  readonly member: 'x' | 'y' | 'z';
}

export type ProgramExpr =
  | ProgramNumberExpr
  | ProgramStringExpr
  | ProgramBooleanExpr
  | ProgramColorExpr
  | ProgramNameExpr
  | ProgramUnaryExpr
  | ProgramBinaryExpr
  | ProgramVectorExpr
  | ProgramCallExpr
  | ProgramMemberExpr;

export interface ProgramProperty {
  readonly kind: 'property';
  readonly name: string;
  readonly value: ProgramExpr;
  readonly span: SourceSpan;
}

export interface AssetQualifiedName {
  readonly kind: 'qualified-name';
  readonly segments: readonly string[];
  readonly span: SourceSpan;
}

export interface ProgramTextureMask {
  readonly kind: 'mask';
  readonly source:
    | {
        readonly kind: 'inline';
        readonly shapes: readonly MaskPrimitive[];
      }
    | AssetQualifiedName;

  readonly span: SourceSpan;
}

export interface ProgramTextureReader {
  readonly source: string;
  readonly failSpan: (
    code: string,
    message: string,
    span: SourceSpan,
    hint?: string,
    details?: DiagnosticDetails,
  ) => void;
  readonly mask: (this: ProgramTextureReader) => ProgramTextureMask;
  readonly qualified: () => AssetQualifiedName;
  readonly current: () => Token;
  readonly take: () => Token;
  readonly checkWord: (value: string) => boolean;
  readonly expect: (value: string, message: string) => Token;
  readonly fail: (
    code: string,
    message: string,
    token?: Token,
    hint?: string,
    details?: DiagnosticDetails,
  ) => void;
  readonly abort: () => never;
  readonly name: (message?: string) => string;
  readonly word: (message: string) => string;
  readonly expression: () => ProgramExpr;
  readonly finish: () => void;
  readonly finishEnd: () => SourceSpan;
  readonly block: <T>(read: () => T) => T[];
  readonly blockEnd: () => SourceSpan;
  readonly property: (scope: string) => ProgramProperty;
}
