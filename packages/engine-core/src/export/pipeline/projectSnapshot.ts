import { canonicalJsonString } from '../../canonicalJson';
import { readSealedAssetProjectAuthority } from '../../commands/workspace/open';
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

const immutableSnapshots = new WeakMap<AssetProject, AssetProjectSnapshot>();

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

const sealedAuthoritySnapshot = (project: AssetProject): AssetProjectSnapshot | undefined => {
  const sealed = readSealedAssetProjectAuthority(project);
  if (
    sealed === undefined ||
    sealed.project !== project ||
    !Object.isFrozen(project) ||
    project.document !== sealed.document ||
    project.build !== sealed.build
  ) {
    return undefined;
  }
  const snapshot = Object.freeze({
    document: sealed.document,
    build: sealed.build,
    documentDigest: sha256Digest(canonicalJsonString(sealed.document)),
    buildDigest: sha256Digest(canonicalJsonString(sealed.build)),
  });
  immutableSnapshots.set(project, snapshot);
  return snapshot;
};

/** Copies the exact runtime project authorities before export work begins. */
export const snapshotAssetProject = (project: AssetProject): AssetProjectSnapshot => {
  if (project === null || typeof project !== 'object') {
    throw new TypeError('Asset export requires one project authority.');
  }
  const cached = immutableSnapshots.get(project);
  if (cached !== undefined) return cached;
  const sealed = sealedAuthoritySnapshot(project);
  if (sealed !== undefined) return sealed;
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
  const immutable = ownAuthority && isImmutableData(project);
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
  const snapshot = validatedProjectSnapshot(project, document, build);
  if (immutable) immutableSnapshots.set(project, snapshot);
  return snapshot;
};
