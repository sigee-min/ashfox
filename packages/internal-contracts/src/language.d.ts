export type DesignUnit =
  | 'plain'
  | 'second'
  | 'millisecond'
  | 'degree'
  | 'unit'
  | 'texel'
  | 'block'
  | 'hertz'
  | 'decibel'
  | 'lufs'
  | 'semitone'
  | 'cent'
  | 'ratio';

export type RefTarget = 'import' | 'export';
export type FieldType =
  | {
      readonly kind: 'number';
      readonly unit: DesignUnit | 'none';
      readonly min?: number;
      readonly max?: number;
      readonly integer?: boolean;
    }
  | { readonly kind: 'bool' | 'string' | 'color' | 'tag' }
  | { readonly kind: 'vec2' | 'vec3'; readonly unit: DesignUnit | 'none' }
  | { readonly kind: 'enum'; readonly values: readonly string[] }
  | { readonly kind: 'ref'; readonly target: RefTarget }
  | { readonly kind: 'record'; readonly schema: string }
  | {
      readonly kind: 'list';
      readonly of: FieldType;
      readonly maxItems: number;
    };
export interface DeclSchema {
  readonly id: string;
  readonly doc: string;
  readonly since: 1 | 2;
  readonly fields: Readonly<
    Record<
      string,
      {
        readonly type: FieldType;
        readonly optional: boolean;
        readonly default?: unknown;
        readonly doc: string;
      }
    >
  >;
}

export type ProgramKinds = readonly ['module', 'model', 'sprite', 'sound', 'structure', 'vfx'];
export type LanguageUnit = ProgramKinds[number] | 'world';
export interface RegisteredSchema extends DeclSchema {
  readonly kinds: readonly LanguageUnit[];
  readonly example: string;
}
export interface LanguageDeclaration extends RegisteredSchema {
  readonly parents: readonly string[];
  readonly children: readonly string[];
}

export interface LanguageDescription {
  readonly schemaVersion: 1;
  readonly units: readonly { readonly id: LanguageUnit; readonly doc: string }[];
  readonly suffixes: Readonly<Record<string, DesignUnit>>;
  readonly declarations: readonly LanguageDeclaration[];
}

export declare function describeLanguage(): LanguageDescription;
