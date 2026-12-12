import { canonicalJsonString } from '../../canonicalJson';
import { isOpenedAssetProject } from '../../commands/workspace/open';
import { isFullyFrozen } from '../../immutable';
import type { ProjectDocument } from '../../model';
import { compileAssetWorkspaceEntry } from '../../compiler/program/asset/compile';
import { compiledModelToProjectDocument } from '../../project/create';
import type { AssetBuildIdentity, AssetProject } from '../../project/asset';
import { sha256Digest } from '../../provenance/digest';
import { snapshotExportData, snapshotSealedDocument } from './dataSnapshot';

export interface AssetProjectSnapshot {
  readonly document: ProjectDocument;
  readonly build: AssetBuildIdentity;
  readonly documentDigest: string;
  readonly buildDigest: string;
}

const projectSnapshots = new WeakMap<AssetProject, AssetProjectSnapshot>();

// A shallow freeze is insufficient: mutable descendants and accessors must
// continue through authority validation on every export.
const isImmutableData = (value: unknown, seen = new WeakSet<object>()): boolean => {
  if (value === null || typeof value !== 'object') return typeof value !== 'function';
  if (seen.has(value)) return true;
  if (!Object.isFrozen(value)) return false;
  const prototype = Object.getPrototypeOf(value);
  if (prototype !== Object.prototype && prototype !== Array.prototype) return false;
  seen.add(value);
  return Reflect.ownKeys(value).every((key) => {
    const descriptor = Object.getOwnPropertyDescriptor(value, key);
    return (
      descriptor !== undefined &&
      Object.prototype.hasOwnProperty.call(descriptor, 'value') &&
      isImmutableData(descriptor.value, seen)
    );
  });
};

const validatedProjectSnapshot = (
  project: AssetProject,
  document: ProjectDocument,
  build: AssetBuildIdentity,
): AssetProjectSnapshot => {
  const workspace = snapshotExportData(
    project.workspace,
    'project.workspace',
    'Asset workspace authority snapshot failed.',
  );
  const entry = snapshotExportData(
    project.entry,
    'project.entry',
    'Asset entry authority snapshot failed.',
  );
  const compiled = compileAssetWorkspaceEntry(workspace, entry);
  const buildMismatch = 'Asset project workspace, entry, and build identity do not agree.';
  if (!compiled.ok) throw new TypeError(buildMismatch);
  const buildJson = canonicalJsonString(build);
  if (canonicalJsonString(compiled.build) !== buildJson) throw new TypeError(buildMismatch);
  const { updatedAt } = project;
  if (updatedAt !== document.updatedAt) {
    throw new TypeError('Asset project and document updatedAt values do not agree.');
  }
  const expected = compiledModelToProjectDocument(compiled.model, {
    id: project.id,
    revision: project.revision,
    createdAt: project.createdAt,
    updatedAt,
    sealBones: false,
  });
  const documentJson = canonicalJsonString(document);
  if (canonicalJsonString(expected) !== documentJson) {
    throw new TypeError('Asset project workspace, entry, and document do not agree.');
  }
  return Object.freeze({
    document,
    build,
    documentDigest: sha256Digest(documentJson),
    buildDigest: sha256Digest(buildJson),
  });
};

const sealedAuthoritySnapshot = (sealed: AssetProject): AssetProjectSnapshot =>
  Object.freeze({
    document: sealed.document,
    build: sealed.build,
    documentDigest: sha256Digest(canonicalJsonString(sealed.document)),
    buildDigest: sha256Digest(canonicalJsonString(sealed.build)),
  });

/** Copies the exact runtime project authorities before export work begins. */
export const snapshotAssetProject = (project: AssetProject): AssetProjectSnapshot => {
  if (project === null || typeof project !== 'object') {
    throw new TypeError('Asset export requires one project authority.');
  }
  const cached = projectSnapshots.get(project);
  const opened = isOpenedAssetProject(project);
  if (cached && (!opened || isFullyFrozen(project))) return cached;
  const immutable = opened ? isFullyFrozen(project) : hasImmutableAuthority(project);
  const snapshot =
    opened && immutable ? sealedAuthoritySnapshot(project) : copyProjectSnapshot(project, cached);
  if (opened || immutable) projectSnapshots.set(project, snapshot);
  return snapshot;
};

const hasImmutableAuthority = (project: AssetProject): boolean => {
  const ownAuthority = [
    'id',
    'revision',
    'createdAt',
    'updatedAt',
    'workspace',
    'entry',
    'build',
    'document',
  ].every((key) => Object.prototype.hasOwnProperty.call(project, key));
  return ownAuthority && isImmutableData(project);
};

const copyProjectSnapshot = (
  project: AssetProject,
  cached: AssetProjectSnapshot | undefined,
): AssetProjectSnapshot => {
  const build = snapshotExportData(
    project.build,
    'project.build',
    'Asset build identity snapshot failed.',
  );
  const document = snapshotSealedDocument(
    project.document,
    'project.document',
    'Project export document snapshot failed.',
  );
  // Preserve PNG cache identity only while both detached copies match the validated digest.
  // A consumer can also write through a native view in the previous snapshot.
  if (
    cached &&
    sha256Digest(canonicalJsonString(document)) === cached.documentDigest &&
    sha256Digest(canonicalJsonString(cached.document)) === cached.documentDigest
  ) {
    return cached;
  }
  return validatedProjectSnapshot(project, document, build);
};
