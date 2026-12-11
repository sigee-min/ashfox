import {
  hasExactContractKeys,
  isCanonicalIsoDate,
  isClosedContractRecord,
} from '@ashfox/internal-contracts';

import {
  readCompiledModelAuthority,
  type ModelCompileProduct,
} from '../../compiler/directory/models';
import type { CompiledModel } from '../../model/compiled';
import { compileAssetWorkspaceEntryFromSnapshot } from '../../compiler/program/asset/compile';
import { deepFreeze } from '../../immutable';
import { compiledModelToProjectDocument } from '../../project/create';
import { validateProjectDocument } from '../../validation/project/validate';
import type { WorkspaceDiagnostic } from '../../project/workspace/diagnostic';
import { errorDiagnostic, sourceRefAt, type SourceRef } from '../../project/workspace/diagnostic';
import type { WorkspaceEntrySelector } from '../../project/workspace/graph/contract';
import { prepareCompilationSnapshot } from '../../project/workspace/graph';
import type { AuthoredAssetWorkspace } from '../../project/workspace/contract';
import type {
  AssetBuildIdentity,
  AssetProject,
  AssetProjectIdentitySeed,
} from '../../project/asset';
import type { ProjectDocument } from '../../model';

interface OpenAssetProjectInput {
  readonly workspace: AuthoredAssetWorkspace;
  readonly entry: WorkspaceEntrySelector;
  readonly identity: AssetProjectIdentitySeed;
}

type OpenAssetProjectResult =
  | Readonly<{ readonly ok: true; readonly project: AssetProject }>
  | Readonly<{ readonly ok: false; readonly diagnostics: readonly WorkspaceDiagnostic[] }>;

interface SealedAssetProjectAuthority {
  readonly project: AssetProject;
  readonly document: ProjectDocument;
  readonly build: AssetBuildIdentity;
}

const sealedAssetProjects = new WeakMap<AssetProject, SealedAssetProjectAuthority>();

export const readSealedAssetProjectAuthority = (
  project: AssetProject,
): SealedAssetProjectAuthority | undefined => sealedAssetProjects.get(project);

const invalidIdentity = (identity: AssetProjectIdentitySeed): string | null => {
  if (
    !isClosedContractRecord(identity) ||
    !(
      hasExactContractKeys(identity, new Set(['id', 'revision', 'createdAt'])) ||
      hasExactContractKeys(identity, new Set(['id', 'revision', 'createdAt', 'updatedAt']))
    )
  ) {
    return 'Asset project identity must be an object.';
  }
  if (
    typeof identity.id !== 'string' ||
    identity.id.trim() !== identity.id ||
    identity.id.length === 0 ||
    typeof identity.revision !== 'string' ||
    identity.revision.trim() !== identity.revision ||
    identity.revision.length === 0
  ) {
    return 'Asset project id and revision must be non-empty trimmed strings.';
  }
  if (
    typeof identity.createdAt !== 'string' ||
    !isCanonicalIsoDate(identity.createdAt) ||
    (identity.updatedAt !== undefined &&
      (typeof identity.updatedAt !== 'string' || !isCanonicalIsoDate(identity.updatedAt)))
  ) {
    return 'Asset project timestamps must be canonical ISO instants.';
  }
  return null;
};

const rootSourceRef = (
  workspace: AuthoredAssetWorkspace,
  packageName: string,
  path: string,
): SourceRef | undefined => {
  const file = workspace.files.find((candidate) => candidate.path === path);
  return file === undefined
    ? undefined
    : sourceRefAt(packageName, path, file.source, 0, Math.max(1, file.source.length));
};

const documentValidationDiagnostics = (
  document: ProjectDocument,
  workspace: AuthoredAssetWorkspace,
  packageName: string,
  path: string,
): readonly WorkspaceDiagnostic[] => {
  const report = validateProjectDocument(document);
  const errors = report.findings.filter((finding) => finding.severity === 'error');
  if (errors.length === 0) return [];
  const root = rootSourceRef(workspace, packageName, path);
  return errors.map((finding) =>
    errorDiagnostic(`asset.document.${finding.code}`, `${finding.path}: ${finding.message}`, root),
  );
};

const snapshotIdentitySeed = (
  identity: AssetProjectIdentitySeed,
): AssetProjectIdentitySeed | null => {
  if (
    !isClosedContractRecord(identity) ||
    !(
      hasExactContractKeys(identity, new Set(['id', 'revision', 'createdAt'])) ||
      hasExactContractKeys(identity, new Set(['id', 'revision', 'createdAt', 'updatedAt']))
    )
  ) {
    return null;
  }
  return Object.freeze({
    id: identity.id,
    revision: identity.revision,
    createdAt: identity.createdAt,
    ...(identity.updatedAt === undefined ? {} : { updatedAt: identity.updatedAt }),
  });
};

const sealOpenedAssetProject = (project: AssetProject): OpenAssetProjectResult => {
  const result = deepFreeze({ ok: true as const, project });
  sealedAssetProjects.set(
    project,
    Object.freeze({
      project,
      document: project.document,
      build: project.build,
    }),
  );
  return result;
};

type OpenAssetProjectFailure = Extract<OpenAssetProjectResult, { readonly ok: false }>;

const projectFailure = (code: string, message: string): OpenAssetProjectFailure =>
  deepFreeze({ ok: false as const, diagnostics: [errorDiagnostic(code, message)] });

const materializationFailure = (): OpenAssetProjectResult =>
  projectFailure('asset-project.failure', 'Asset project materialization failed closed.');

const validatedIdentity = (
  input: AssetProjectIdentitySeed,
): { readonly ok: true; readonly identity: AssetProjectIdentitySeed } | OpenAssetProjectFailure => {
  const identity = snapshotIdentitySeed(input);
  if (identity === null)
    return projectFailure(
      'asset-project.invalid-identity',
      'Asset project identity must be an object.',
    );
  const message = invalidIdentity(identity);
  if (message !== null) return projectFailure('asset-project.invalid-identity', message);
  return { ok: true, identity };
};

const materializeAssetProject = (
  workspace: AuthoredAssetWorkspace,
  model: CompiledModel,
  build: AssetBuildIdentity,
  identity: AssetProjectIdentitySeed,
): OpenAssetProjectResult => {
  const document = compiledModelToProjectDocument(model, {
    ...identity,
    sealBones: false,
    copyTextures: false,
  });
  const diagnostics = documentValidationDiagnostics(
    document,
    workspace,
    build.packageName,
    build.path,
  );
  if (diagnostics.length > 0) return deepFreeze({ ok: false as const, diagnostics });
  return sealOpenedAssetProject({
    id: identity.id,
    revision: identity.revision,
    createdAt: identity.createdAt,
    updatedAt: identity.updatedAt ?? identity.createdAt,
    workspace,
    entry: { packageName: build.packageName, entryName: build.entryName },
    build,
    document,
  });
};

/** Build one selected entry into a transient host session. */
export const openAssetProject = (input: OpenAssetProjectInput): OpenAssetProjectResult => {
  try {
    if (
      !isClosedContractRecord(input) ||
      !hasExactContractKeys(input, new Set(['workspace', 'entry', 'identity']))
    )
      return projectFailure(
        'asset-project.invalid-input',
        'Asset project input must be an object.',
      );
    const seed = validatedIdentity(input.identity);
    if (!seed.ok) return seed;
    const prepared = prepareCompilationSnapshot(input.workspace, {});
    if (!prepared.ok) return deepFreeze({ ok: false as const, diagnostics: prepared.diagnostics });
    const compiled = compileAssetWorkspaceEntryFromSnapshot(prepared.value, input.entry);
    if (!compiled.ok) return deepFreeze({ ok: false as const, diagnostics: compiled.diagnostics });
    return materializeAssetProject(
      prepared.value.workspace,
      compiled.model,
      compiled.build,
      seed.identity,
    );
  } catch {
    return materializationFailure();
  }
};

/** Materialize the exact validated compilation, without reopening or hashing its source. */
export const openCompiledModelProject = (
  product: ModelCompileProduct,
  identity: AssetProjectIdentitySeed,
): OpenAssetProjectResult => {
  try {
    const seed = validatedIdentity(identity);
    if (!seed.ok) return seed;
    const authority = readCompiledModelAuthority(product);
    if (!authority)
      return projectFailure(
        'asset-project.unsealed-product',
        'Model product was not sealed by directory compilation.',
      );
    return materializeAssetProject(
      authority.workspace,
      authority.model,
      authority.build,
      seed.identity,
    );
  } catch {
    return materializationFailure();
  }
};
