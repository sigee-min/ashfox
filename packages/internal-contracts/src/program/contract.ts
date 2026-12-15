import type { DiagnosticDetails, LineTableSpan } from '@ashfox/internal-contracts';
export type SourceSpan = LineTableSpan;
export interface SourceDiagnostic extends DiagnosticDetails {
  readonly code: string;
  readonly severity: 'error' | 'warning';
  readonly message: string;
  readonly span: SourceSpan;
  readonly hint?: string;
}
export const PROGRAM_PARSE_NESTING_LIMIT = 128;
