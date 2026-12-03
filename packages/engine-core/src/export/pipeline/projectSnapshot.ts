import { canonicalJsonString } from '../../canonicalJson';
import { readSealedAssetProjectAuthority } from '../../commands/workspace/open';
import { sealCanonicalBoneFrame, type ProjectDocument } from '../../model';
import { compileAssetWorkspaceEntry } from '../../compiler/program/asset/compile';
import { compiledModelToProjectDocument } from '../../project/create';
import type { AssetBuildIdentity, AssetProject } from '../../project/asset';
import { sha256Digest } from '../../provenance/digest';
import { snapshotExportData } from './dataSnapshot';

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

const snapshotDocument = (document: ProjectDocument): ProjectDocument => {
  const snapshot = snapshotExportData(
    document,
    'project.document',
    'Project export document snapshot failed.',
  );
  for (const node of Object.values(snapshot.scene.nodes)) {
    if (node.kind === 'bone') sealCanonicalBoneFrame(node);
  }
  return snapshot;
};

const assertProjectAuthority = (
  project: AssetProject,
  document: ProjectDocument,
  build: AssetBuildIdentity,
): void => {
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
  if (!compiled.ok || canonicalJsonString(compiled.build) !== canonicalJsonString(build)) {
    throw new TypeError('Asset project workspace, entry, and build identity do not agree.');
  }
  const expected = compiledModelToProjectDocument(compiled.model, {
    id: project.id,
    revision: project.revision,
    createdAt: project.createdAt,
    updatedAt: project.updatedAt,
    sealBones: false,
  });
  if (canonicalJsonString(expected) !== canonicalJsonString(document)) {
    throw new TypeError('Asset project workspace, entry, and document do not agree.');
  }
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
  const document = snapshotDocument(project.document);
  assertProjectAuthority(project, document, build);
  const snapshot = Object.freeze({
    document,
    build,
    documentDigest: sha256Digest(canonicalJsonString(document)),
    buildDigest: sha256Digest(canonicalJsonString(build)),
  });
  if (immutable) immutableSnapshots.set(project, snapshot);
  return snapshot;
};
