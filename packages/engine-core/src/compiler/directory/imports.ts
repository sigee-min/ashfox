import type { DirectoryFile } from '../../project/directory/contract';
import { resolveWorkspaceImport } from '../../project/directory/closure';
import type { SourceImport } from '../../project/program/syntax/blockAst';
import type { SourceInputError } from '../../project/source/failure';

export type DirectoryFileIndex = ReadonlyMap<string, DirectoryFile>;

// Graph discovery has the original token. Design evaluation revisits validated specifiers.
export const assetImportResolver =
  (
    code: string,
    ErrorType: typeof SourceInputError,
    expectedFile = 'existing module file',
    missingCode = code,
  ) =>
  (owner: string, target: SourceImport | string, files?: DirectoryFileIndex): string => {
    const path = typeof target === 'string' ? target : target.path;
    const resolved = resolveWorkspaceImport([], owner, path, false);
    if (resolved !== null && (!files || files.has(resolved))) return resolved;
    throw new ErrorType({
      code: resolved === null ? code : missingCode,
      file: owner,
      pointer: 'import',
      expected: resolved === null ? 'relative .ashfox path or virtual std module' : expectedFile,
      actual: resolved === null ? path : `Missing or ignored source: ${resolved}`,
      ...(typeof target === 'string' ? {} : { span: target.pathSpan }),
    });
  };
