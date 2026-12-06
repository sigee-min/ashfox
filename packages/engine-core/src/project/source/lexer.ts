import { sourceSpanFromLineTable } from '@ashfox/internal-contracts';
import { PROJECT_SOURCE_MAX_CODE_UNITS } from '../resources';
import type { SourceDiagnostic, SourceSpan } from './contract';

export const sourceSpan = (source: string, start: number, end: number): SourceSpan =>
  sourceSpanFromLineTable(source, start, end);

export const sourceLengthDiagnostic = (source: string): SourceDiagnostic | null =>
  source.length > PROJECT_SOURCE_MAX_CODE_UNITS
    ? Object.freeze({
        severity: 'error',
        code: 'source.too_long',
        message:
          `Authored source must not exceed ` + `${PROJECT_SOURCE_MAX_CODE_UNITS} code units.`,
        span: sourceSpan(source, PROJECT_SOURCE_MAX_CODE_UNITS, PROJECT_SOURCE_MAX_CODE_UNITS + 1),
      })
    : null;
