import { canonicalJsonString } from '../../canonicalJson';
import { openedDocumentDigest } from '../../commands/workspace/open';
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

const openedProjectSnapshot = (
  project: AssetProject,
  documentDigest: string,
  cached: AssetProjectSnapshot | undefined,
): AssetProjectSnapshot => {
  const immutable = isFullyFrozen(project);
  if (immutable && cached) return cached;
  const document = immutable ? project.document : copyDocument(project);
  if (!immutable && sha256Digest(canonicalJsonString(document)) !== documentDigest) {
    throw new TypeError('Asset project workspace, entry, and document do not agree.');
  }
  if (cached && sha256Digest(canonicalJsonString(cached.document)) === documentDigest)
    return cached;
  return Object.freeze({
    document,
    build: project.build,
    documentDigest,
    buildDigest: sha256Digest(canonicalJsonString(project.build)),
  });
};

/** Copies the exact runtime project authorities before export work begins. */
export const snapshotAssetProject = (project: AssetProject): AssetProjectSnapshot => {
  if (project === null || typeof project !== 'object') {
    throw new TypeError('Asset export requires one project authority.');
  }
  const cached = projectSnapshots.get(project);
  const digest = openedDocumentDigest(project);
  if (digest !== undefined) {
    const snapshot = openedProjectSnapshot(project, digest, cached);
    projectSnapshots.set(project, snapshot);
    return snapshot;
  }
  if (cached) return cached;
  const immutable = hasImmutableAuthority(project);
  const snapshot = copyProjectSnapshot(project);
  if (immutable) projectSnapshots.set(project, snapshot);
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

const copyDocument = (project: AssetProject): ProjectDocument =>
  snapshotSealedDocument(
    project.document,
    'project.document',
    'Project export document snapshot failed.',
  );

const copyProjectSnapshot = (project: AssetProject): AssetProjectSnapshot => {
  const build = snapshotExportData(
    project.build,
    'project.build',
    'Asset build identity snapshot failed.',
  );
  return validatedProjectSnapshot(project, copyDocument(project), build);
};
