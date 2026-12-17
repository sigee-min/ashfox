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

const IMPORT_DEPTH_LIMIT = 32;

interface DepthBranch {
  readonly path: string;
  length: number;
  next?: DepthBranch;
}

/** One traversal. A completed unit contributes its longest suffix on every incoming edge. */
export class ImportDepth {
  private readonly active = new Set<string>();
  private readonly stack: DepthBranch[] = [];
  private readonly completed = new Map<string, DepthBranch>();

  constructor(
    private readonly cycleError: (path: string) => Error,
    private readonly depthError: (path: string, limit: number) => Error,
  ) {}

  visit(path: string, expand: () => void): void {
    if (this.active.has(path)) throw this.cycleError(path);
    const remaining = IMPORT_DEPTH_LIMIT - this.stack.length;
    if (!remaining) throw this.depthError(path, IMPORT_DEPTH_LIMIT);

    let branch = this.completed.get(path);
    if (!branch) {
      branch = { path, length: 1 };
      this.active.add(path);
      this.stack.push(branch);
      expand();
      this.stack.pop();
      this.active.delete(path);
      this.completed.set(path, branch);
    }
    if (branch.length > remaining) {
      for (let i = 0; i < remaining; i += 1) branch = branch.next!;
      throw this.depthError(branch.path, IMPORT_DEPTH_LIMIT);
    }
    const parent = this.stack.at(-1);
    if (parent && parent.length <= branch.length) {
      parent.length = branch.length + 1;
      parent.next = branch;
    }
  }
}
