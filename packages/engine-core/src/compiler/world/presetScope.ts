import { standardPath, standardSpecifier } from '../../project/stdlib/defaults';
import { virtualLibraryLogicalPath } from '../../project/stdlib/resolve';
import { SourceFailureError } from '../../project/source/failure';
import { createRecordScope, type RecordScope } from '../../project/stdlib/records';
import { failWorld, failWorldImport } from '../../project/world/parseSpec';

const dependencies = {
  ambient: ['fixtures', 'dressing', 'trees', 'natural', 'flora', 'habitats'],
  ambience: ['fixtures', 'themes', 'habitats'],
  water: ['habitats'],
};
const origin = { offset: 0, line: 1, column: 1 };
export const ZERO_SPAN = { start: origin, end: origin };
export const presetScope = (
  kind: 'ambient' | 'ambience' | 'water',
  entry: string,
  read: (path: string) => string | undefined,
  input?: RecordScope | Iterable<string>,
) => {
  const specifier = standardSpecifier(read, kind);
  const modulePath = virtualLibraryLogicalPath(specifier);
  const source = read(modulePath);
  if (source === undefined)
    return failWorldImport(entry, ZERO_SPAN, 'workspace ' + kind + ' module', specifier);
  if (input && 'records' in input && (kind !== 'water' || input.module(modulePath)))
    return { scope: input, modulePath };
  const paths =
    input && !('records' in input)
      ? input
      : [modulePath, ...dependencies[kind].map((ns) => standardPath(read, ns))];
  try {
    const lookup = (path: string) => (path === modulePath ? source : read(path));
    const scope = createRecordScope(paths, lookup, kind === 'water' ? undefined : failWorld);
    return { scope, modulePath };
  } catch (error) {
    if (kind !== 'ambient' || !(error instanceof SourceFailureError)) throw error;
    const span = error.diagnostics[0]?.location?.span ?? ZERO_SPAN;
    return failWorld(modulePath, span, 'valid ambient module source', error.message);
  }
};
