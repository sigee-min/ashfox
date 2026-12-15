import {
  declFailure,
  diagnosticDetails,
  sourceSpanFromLineTable,
  type DiagnosticDetails,
} from '@ashfox/internal-contracts';

import type { SourceSpan } from '../source/contract';
import { SourceFailureError, sourceLocation } from '../source/failure';

/** Throws a located `declaration.contract` source failure for an outputs/preview declaration. */
export function failDecl(
  file: string,
  message: string,
  span?: SourceSpan,
  details?: DiagnosticDetails,
): never {
  const issue = declFailure(
    'declaration.contract',
    message,
    span ?? sourceSpanFromLineTable('', 0, 0),
    details,
  );
  throw new SourceFailureError([
    {
      ...diagnosticDetails(issue),
      code: issue.code,
      file,
      message: issue.message,
      ...(span && { location: sourceLocation(file, span)! }),
    },
  ]);
}
