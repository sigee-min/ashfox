import { resolveWorkspaceImport } from '../../project/directory/closure';
import type { SourceImport } from '../../project/program/syntax/blockAst';
import type { SourceInputError } from '../../project/source/failure';

// Graph discovery has the original token. Design evaluation revisits validated specifiers.
export const assetImportResolver =
  (code: string, ErrorType: typeof SourceInputError) =>
  (owner: string, target: SourceImport | string): string => {
    const path = typeof target === 'string' ? target : target.path;
    const resolved = resolveWorkspaceImport([], owner, path, false);
    if (resolved !== null) return resolved;
    throw new ErrorType({
      code,
      file: owner,
      pointer: 'import',
      expected: 'relative .ashfox path or virtual std module',
      actual: path,
      ...(typeof target === 'string' ? {} : { span: target.pathSpan }),
    });
  };
