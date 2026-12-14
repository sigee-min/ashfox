export interface LineTablePosition {
  readonly offset: number;
  readonly line: number;
  readonly column: number;
}

export interface LineTableSpan {
  readonly start: LineTablePosition;
  readonly end: LineTablePosition;
}

export interface DiagnosticDetails {
  readonly docs?: string;
  readonly expected?: {
    readonly type: string;
    readonly allowed?: readonly string[];
    readonly fields?: readonly string[];
    readonly range?: readonly [number, number];
    readonly unit?: string;
  };
  readonly actual?: string;
  readonly suggestions?: readonly string[];
  readonly fix?: { readonly span: LineTableSpan; readonly replacement: string };
}
export interface DeclarationDiagnostic extends DiagnosticDetails {
  readonly severity: 'error';
  readonly code: string;
  readonly message: string;
  readonly span: LineTableSpan;
}
export interface DeclFailure {
  (
    code: string,
    summary: undefined,
    span: LineTableSpan,
    details: DiagnosticDetails & Required<Pick<DiagnosticDetails, 'expected' | 'actual'>>,
  ): DeclarationDiagnostic;
  (
    code: string,
    summary: string,
    span: LineTableSpan,
    details?: DiagnosticDetails,
  ): DeclarationDiagnostic;
}
export type ChoiceVocabulary = (
  names: readonly string[],
  type: string,
  maxDistance: number,
) => (actual: string) => DiagnosticDetails | undefined;
