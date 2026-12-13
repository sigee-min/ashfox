import type { DirectoryFile } from '../../project/directory/contract';
import { resolveWorkspaceImport } from '../../project/directory/closure';
import type { SourceImport } from '../../project/program/syntax/blockAst';
import type { SourceInputError } from '../../project/source/failure';

// Graph discovery has the original token. Design evaluation revisits validated specifiers.
export const assetImportResolver =
  (
    code: string,
    ErrorType: typeof SourceInputError,
    expectedFile = 'existing module file',
    missingCode = code,
  ) =>
  (
    owner: string,
    target: SourceImport | string,
    files?: ReadonlyMap<string, DirectoryFile>,
  ): string => {
    const path = typeof target === 'string' ? target : target.path;
    const resolved = resolveWorkspaceImport([], owner, path, false);
    if (resolved !== null && (!files || files.has(resolved))) return resolved;
    throw new ErrorType({
      code: resolved === null ? code : missingCode,
      file: owner,
      pointer: 'import',
      expected: resolved === null ? 'relative .ashfox path or virtual std module' : expectedFile,
      actual: path,
      ...(typeof target === 'string' ? {} : { span: target.pathSpan }),
    });
  };
