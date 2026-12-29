import {
  hasExactContractKeys,
  isCanonicalIsoDate,
  isClosedContractRecord,
  isNonEmptyContractText,
} from '@ashfox/internal-contracts';

import {
  readCompiledModelAuthority,
  type ModelCompileProduct,
} from '../../compiler/directory/models';
import { resolveModelBudget, type CompiledModel, type ModelBudget } from '../../model/compiled';
import { compileAssetWorkspaceEntryFromSnapshot } from '../../compiler/program/asset/compile';
import { canonicalJsonString } from '../../canonicalJson';
import { sha256Digest } from '../../provenance/digest';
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

const identityKeys = new Set(['id', 'revision', 'createdAt']);
const identityKeysWithUpdate = new Set([...identityKeys, 'updatedAt']);
const openedProjects = new WeakMap<
  AssetProject,
  Readonly<{ digest: string; budget: ModelBudget }>
>();

export const openedModel = (project: AssetProject) => openedProjects.get(project);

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

const sealOpenedAssetProject = (
  project: AssetProject,
  budget: ModelBudget,
): OpenAssetProjectResult => {
  const result = deepFreeze({ ok: true as const, project });
  // Bind mutable native pixel views to their validated contents before publication.
  openedProjects.set(
    project,
    Object.freeze({
      digest: sha256Digest(canonicalJsonString(project.document)),
      budget,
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
  if (
    !isClosedContractRecord(input) ||
    !hasExactContractKeys(
      input,
      Object.hasOwn(input, 'updatedAt') ? identityKeysWithUpdate : identityKeys,
    )
  ) {
    return projectFailure(
      'asset-project.invalid-identity',
      'Asset project identity must be an object.',
    );
  }
  const { id, revision, createdAt, updatedAt } = input;
  if (!isNonEmptyContractText(id) || !isNonEmptyContractText(revision)) {
    return projectFailure(
      'asset-project.invalid-identity',
      'Asset project id and revision must be non-empty trimmed strings.',
    );
  }
  if (
    !isCanonicalIsoDate(createdAt) ||
    (updatedAt !== undefined && !isCanonicalIsoDate(updatedAt))
  ) {
    return projectFailure(
      'asset-project.invalid-identity',
      'Asset project timestamps must be canonical ISO instants.',
    );
  }
  const identity = Object.freeze({
    id,
    revision,
    createdAt,
    ...(updatedAt === undefined ? {} : { updatedAt }),
  });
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
  return sealOpenedAssetProject(
    {
      id: document.id,
      revision: document.revision,
      createdAt: document.createdAt,
      updatedAt: document.updatedAt,
      workspace,
      entry: { packageName: build.packageName, entryName: build.entryName },
      build,
      document,
    },
    resolveModelBudget(model),
  );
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
