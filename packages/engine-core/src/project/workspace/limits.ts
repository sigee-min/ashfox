import { isClosedContractRecord } from '@ashfox/internal-contracts';

import { errorMessage } from './diagnostic';
import { MAX_PATH_CODE_UNITS } from './path';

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
  maxFiles: 512,
  maxPackages: 64,
  maxEntries: 256,
  maxModules: 512,
  maxDependencies: 64,
  maxSourceCodeUnits: 4_000_000,
  maxSourceBytes: 4 * 1024 * 1024,
  maxImportEdges: 4096,
  maxImportDepth: 64,
  maxDiagnostics: 256,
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

type WorkspaceLimitsResolution =
  | { readonly ok: true; readonly limits: WorkspaceLimits }
  | { readonly ok: false; readonly message: string };

/** Non-throwing limits resolution shared by every workspace boundary. */
export const resolveWorkspaceLimits = (
  override: WorkspaceLimitsOverride | undefined,
): WorkspaceLimitsResolution => {
  try {
    return { ok: true, limits: withWorkspaceLimits(override) };
  } catch (error) {
    return { ok: false, message: errorMessage(error, 'Workspace limits are invalid.') };
  }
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
