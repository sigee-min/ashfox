import { capabilityPath } from '../../project/stdlib/defaults';

import { SourceFailureError } from '../../project/source/failure';
import { createRecordScope, type RecordScope } from '../../project/stdlib/records';
import { failWorld, failWorldImport } from '../../project/world/failure';

const dependencies = {
  ambient: ['fixtures' as const],
  ambience: [],
  water: [],
};
const origin = { offset: 0, line: 1, column: 1 };
export const ZERO_SPAN = { start: origin, end: origin };
export const presetScope = (
  kind: 'ambient' | 'ambience' | 'water',
  entry: string,
  read: (path: string) => string | undefined,
  input?: RecordScope | Iterable<string>,
  chosen?: { readonly path: string; readonly span: typeof ZERO_SPAN },
) => {
  const modulePath = chosen?.path ?? capabilityPath(read, kind, entry);
  const source = read(modulePath);
  if (source === undefined)
    return failWorldImport(
      entry,
      chosen?.span ?? ZERO_SPAN,
      'workspace ' + kind + ' module',
      modulePath,
    );
  if (input && 'records' in input && (kind !== 'water' || input.module(modulePath)))
    return { scope: input, modulePath };
  const paths =
    input && !('records' in input)
      ? input
      : [modulePath, ...dependencies[kind].map((ns) => capabilityPath(read, ns, entry))];
  try {
    const scope = createRecordScope(paths, read, kind === 'water' ? undefined : failWorld);
    return { scope, modulePath };
  } catch (error) {
    if (kind !== 'ambient' || !(error instanceof SourceFailureError)) throw error;
    const span = error.diagnostics[0]?.location?.span ?? ZERO_SPAN;
    return failWorld(modulePath, span, 'valid ambient module source', error.message);
  }
};
