import type { Bindings } from '../../project/stdlib/defaults';
import type { DirectoryFile } from '../../project/directory/contract';
import { resolveWorkspaceImport } from '../../project/directory/closure';
import type { SourceImport } from '../../project/program/syntax/blockAst';
import type { SourceInputError } from '../../project/source/failure';
import { copySourceSpans } from '../../project/source/spans';

export type DirectoryFileIndex = ReadonlyMap<string, DirectoryFile> & Bindings;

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
    const resolved = resolveWorkspaceImport(files?.packages ?? [], owner, path);
    if (resolved !== null && (!files || files.has(resolved))) return resolved;
    throw new ErrorType({
      code: resolved === null ? code : missingCode,
      file: owner,
      pointer: 'import',
      expected:
        resolved === null ? 'relative .ashfox path or declared library export' : expectedFile,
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

export const recordImportUse = (
  usedImports: Map<string, Set<string>>,
  owner: string,
  alias: string,
): void => {
  const set = usedImports.get(owner) ?? new Set<string>();
  set.add(alias);
  usedImports.set(owner, set);
};

export const findUnusedImport = (
  units: ReadonlyMap<
    string,
    {
      readonly imports: readonly { readonly alias: string }[];
      readonly hookAliases?: readonly string[];
    }
  >,
  usedImports: ReadonlyMap<string, ReadonlySet<string>>,
): { readonly path: string; readonly alias: string } | undefined => {
  for (const [path, unit] of units) {
    const used = new Set(usedImports.get(path));
    for (const alias of unit.hookAliases ?? []) used.add(alias);
    const dead = unit.imports.find((i) => !used.has(i.alias));
    if (dead) return { path, alias: dead.alias };
  }
  return undefined;
};

export const substituteDesignRefs = (
  value: unknown,
  resolveField: (alias: string, designName: string, field: string) => unknown,
  options?: { readonly preserveSpans?: boolean; readonly isLeafObject?: (v: object) => boolean },
): unknown => {
  if (typeof value === 'string') {
    const parts = value.split('.');
    if (parts.length !== 3) return value;
    const resolved = resolveField(parts[0]!, parts[1]!, parts[2]!);
    return resolved === undefined ? value : resolved;
  }
  if (Array.isArray(value)) {
    return value.map((item) => substituteDesignRefs(item, resolveField, options));
  }
  if (!value || typeof value !== 'object' || options?.isLeafObject?.(value)) return value;
  const out: Record<string, unknown> = options?.preserveSpans ? copySourceSpans(value, {}) : {};
  for (const [k, v] of Object.entries(value)) {
    out[k] = substituteDesignRefs(v, resolveField, options);
  }
  return out;
};
