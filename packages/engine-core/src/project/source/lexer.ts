import { declFailure } from '@ashfox/internal-contracts';
import { sourceSpanFromLineTable } from '@ashfox/internal-contracts';
import { PROJECT_SOURCE_MAX_CODE_UNITS } from '../limits';
import type { SourceDiagnostic, SourceSpan } from './contract';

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
