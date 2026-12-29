import { isClosedContractRecord } from '@ashfox/internal-contracts';

import { MAX_PATH_CODE_UNITS, sourceByteLength } from './path';

/** Resource ceilings applied before graph traversal or hashing. */
export interface WorkspaceLimits {
  readonly maxPathCodeUnits: number;
  readonly maxFiles: number;
  readonly maxPackages: number;
  readonly maxEntries: number;
  readonly maxModules: number;
  readonly maxDependencies: number;
  readonly maxSourceCodeUnits: number;
  readonly maxSourceBytes: number;
  readonly maxImportEdges: number;
  readonly maxImportDepth: number;
  readonly maxDiagnostics: number;
}

export const DEFAULT_WORKSPACE_LIMITS: WorkspaceLimits = Object.freeze({
  maxPathCodeUnits: MAX_PATH_CODE_UNITS,
  maxFiles: 8192,
  maxPackages: 64,
  maxEntries: 4096,
  maxModules: 8192,
  maxDependencies: 64,
  maxSourceCodeUnits: 32 * 1024 * 1024,
  maxSourceBytes: 32 * 1024 * 1024,
  maxImportEdges: 65536,
  maxImportDepth: 64,
  maxDiagnostics: 256,
});

// A directory can contain more packages than a single sealed model graph.
// Bound its declarations before slicing, without shrinking that input contract.
export const DIRECTORY_DECLARATION_LIMITS = Object.freeze({
  ...DEFAULT_WORKSPACE_LIMITS,
  maxPackages: DEFAULT_WORKSPACE_LIMITS.maxFiles,
  maxDependencies: DEFAULT_WORKSPACE_LIMITS.maxFiles,
});

export const MAX_STD_FILES = 1024;
export const MAX_DIRECTORY_CONFIG_BYTES = 4 * 1024 * 1024;
export const MAX_DIRECTORY_FILE_BYTES = 8 * 1024 * 1024;

// Per catalog slot, round the two-variant 600 ms shared foley fixture
// (57,600 output, 63,360 event, 1,825,920 weighted frames) up to powers of two.
// Only the sums are limited. Individual recipes retain the audio compiler's limits.
const slotFrames = 2 ** 16;
export const SOUND_BATCH_LIMITS = Object.freeze({ recipes: 8, outputFrames: 8 * slotFrames });
export const SOUND_WORK_LIMITS = Object.freeze({
  outputFrames: DEFAULT_WORKSPACE_LIMITS.maxEntries * slotFrames,
  eventFrames: DEFAULT_WORKSPACE_LIMITS.maxEntries * slotFrames,
  weightedFrames: DEFAULT_WORKSPACE_LIMITS.maxEntries * 2 ** 21,
});

export type WorkspaceLimitsOverride = Partial<WorkspaceLimits>;

const WORKSPACE_LIMIT_KEYS = new Set<keyof WorkspaceLimits>(
  Object.keys(DEFAULT_WORKSPACE_LIMITS) as (keyof WorkspaceLimits)[],
);

export const withWorkspaceLimits = (
  override: WorkspaceLimitsOverride | undefined,
): WorkspaceLimits => {
  if (
    override !== undefined &&
    (!isClosedContractRecord(override) ||
      Object.keys(override).some((key) => !WORKSPACE_LIMIT_KEYS.has(key as keyof WorkspaceLimits)))
  ) {
    throw new TypeError('Workspace limits must be a closed limits object.');
  }
  const candidate = {
    ...DEFAULT_WORKSPACE_LIMITS,
    ...(override ?? {}),
  };
  for (const [name, value] of Object.entries(candidate)) {
    if (!Number.isSafeInteger(value) || value < 1) {
      throw new RangeError(`Workspace limit ${name} must be a positive safe integer.`);
    }
  }
  return Object.freeze(candidate);
};

export type WorkspaceBudgetKind = 'packages' | 'entries' | 'modules' | 'files' | 'dependencies';

interface WorkspaceBudgetRule {
  readonly code: string;
  readonly message: string;
}

/** Canonical diagnostic code and message shared by workspace readers and validation. */
export const workspaceBudgetRule = (
  kind: WorkspaceBudgetKind,
  limits: WorkspaceLimits,
): WorkspaceBudgetRule => {
  switch (kind) {
    case 'packages':
      return {
        code: 'workspace.budget.packages',
        message: `Workspace contains more than ${limits.maxPackages} packages.`,
      };
    case 'entries':
      return {
        code: 'workspace.budget.entries',
        message: `Workspace contains more than ${limits.maxEntries} entries.`,
      };
    case 'modules':
      return {
        code: 'workspace.budget.modules',
        message: `Workspace contains more than ${limits.maxModules} modules.`,
      };
    case 'files':
      return {
        code: 'workspace.budget.files',
        message: `Workspace contains more than ${limits.maxFiles} files.`,
      };
    case 'dependencies':
      return {
        code: 'workspace.budget.dependencies',
        message: `Package contains more than ${limits.maxDependencies} dependencies.`,
      };
  }
};

/** Graph ingress and generated sources charge the same two independent text limits. */
export class WorkspaceSourceBudget {
  private codeUnits = 0;
  private bytes = 0;
  constructor(private readonly limits: WorkspaceLimits) {}
  charge(source: string): void {
    const bytes = sourceByteLength(source);
    this.codeUnits += source.length;
    this.bytes += bytes;
  }
  private get exceedsUnits(): boolean {
    return this.codeUnits > this.limits.maxSourceCodeUnits;
  }
  private get exceedsBytes(): boolean {
    return this.bytes > this.limits.maxSourceBytes;
  }
  get violations(): readonly WorkspaceBudgetRule[] {
    const rules: WorkspaceBudgetRule[] = [];
    if (this.exceedsUnits)
      rules.push({
        code: 'workspace.budget.source_code_units',
        message: `Workspace source exceeds ${this.limits.maxSourceCodeUnits} UTF-16 code units.`,
      });
    if (this.exceedsBytes)
      rules.push({
        code: 'workspace.budget.source_bytes',
        message: `Workspace source exceeds ${this.limits.maxSourceBytes} UTF-8 bytes.`,
      });
    return rules;
  }
  get exceeded(): boolean {
    return this.exceedsUnits || this.exceedsBytes;
  }
}
