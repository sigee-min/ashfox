import { declFailure, sourceSpanFromLineTable } from '@ashfox/internal-contracts';
import type { SourceDiagnostic, SourceSpan } from './contract';

const PROJECT_SOURCE_MAX_CODE_UNITS = 20_000;

export const sourceSpan = (source: string, start: number, end: number): SourceSpan =>
  sourceSpanFromLineTable(source, start, end);

export const sourceLengthDiagnostic = (source: string): SourceDiagnostic | null =>
  source.length > PROJECT_SOURCE_MAX_CODE_UNITS
    ? declFailure(
        'source.too_long',
        `Authored source must not exceed ${PROJECT_SOURCE_MAX_CODE_UNITS} code units.`,
        sourceSpan(source, PROJECT_SOURCE_MAX_CODE_UNITS, PROJECT_SOURCE_MAX_CODE_UNITS + 1),
      )
    : null;
