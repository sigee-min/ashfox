import { compareText } from '@ashfox/internal-contracts';
import type { ProjectAnimationCapabilityReport } from '../../animation/capability/types';
import type { ExportAdaptedDocument } from '../adapter';
import type { AssetBuildIdentity } from '../../project/asset';
import type { InvariantFinding } from '../../validation/contract';
import { createExportAdaptationReceipt } from '../adaptations/receipt';
import { canonicalJsonString } from '../../canonicalJson';
import { createCompactJsonExportFile } from '../json';
import type { ExportBundle, ExportFile, ExportTargetId } from '../contract';
import { EXPORT_BUNDLE_SCHEMA_VERSION } from '../contract';
import { sha256ByteDigest, sha256Utf8Summary } from '../../provenance/digest';
import { snapshotExportData } from './dataSnapshot';
import { parseGlbContainer } from '../targets/gltf/mesh/glb';
import { takeOwnedFile, type OwnedExportFile } from '../owned';

const lineagePath = 'ashfox-lineage.json';
const sealedLineages = new WeakMap<object, ExportBundle['lineage']>();
const sealedEnvelopes = new WeakMap<object, string>();

const bundleEnvelope = (bundle: ExportBundle): string =>
  JSON.stringify({
    schemaVersion: bundle.schemaVersion,
    projectId: bundle.projectId,
    revision: bundle.revision,
    target: bundle.target,
    rootPath: bundle.rootPath,
    entrypoints: bundle.entrypoints,
    files: bundle.files.map((file) => ({
      kind: file.kind,
      role: file.role,
      path: file.path,
      contentType: file.contentType,
    })),
    findings: bundle.findings,
    adaptations: bundle.adaptations,
  });

interface GlbJsonImages {
  images?: readonly { bufferView?: number; name?: string }[];
  bufferViews?: readonly { byteOffset?: number; byteLength?: number }[];
}

const glbImageDigest = (
  image: { bufferView?: number },
  bufferViews: readonly { byteOffset?: number; byteLength?: number }[],
  binary: Uint8Array,
): string => {
  const view = typeof image.bufferView === 'number' ? bufferViews[image.bufferView] : undefined;
  if (view === undefined || !Number.isSafeInteger(view.byteLength)) return '';
  const start = Number.isSafeInteger(view.byteOffset) ? view.byteOffset! : 0;
  return sha256ByteDigest(binary.subarray(start, start + view.byteLength!));
};

const isAuxPbrImageName = (name: string | undefined): boolean =>
  typeof name === 'string' && (name.endsWith('_mr') || name.endsWith('_normal'));

const embeddedGlbImageDigests = (file: ExportFile | undefined): readonly string[] => {
  if (file?.kind !== 'binary' || !file.path.toLowerCase().endsWith('.glb')) {
    return [];
  }
  try {
    const parsed = parseGlbContainer<GlbJsonImages>(file.data);
    if (
      parsed === null ||
      !Array.isArray(parsed.gltf.images) ||
      !Array.isArray(parsed.gltf.bufferViews)
    ) {
      return [];
    }
    const { gltf: json, binChunk: binary } = parsed;
    return json
      .images!.filter((image) => !isAuxPbrImageName(image.name))
      .map((image) => glbImageDigest(image, json.bufferViews!, binary))
      .filter((digest) => digest.length > 0);
  } catch {
    return [];
  }
};

type ExportContentFile = ExportFile | OwnedExportFile;

interface ExportBundleContent<File = ExportFile> {
  target: { id: ExportTargetId; version: string };
  rootPath: string;
  entrypoints: readonly string[];
  files: readonly File[];
}

const emittedFileLineage = (file: ExportFile) => {
  if (file.kind === 'blob-copy')
    return Object.freeze({
      kind: file.kind,
      role: file.role,
      path: file.path,
      contentType: file.contentType,
      sha256: file.source.contentHash,
      byteLength: file.source.byteLength ?? null,
    });
  const { sha256, byteLength } =
    file.kind === 'binary'
      ? { sha256: sha256ByteDigest(file.data), byteLength: file.data.byteLength }
      : sha256Utf8Summary(file.text);
  return Object.freeze({
    kind: file.kind,
    role: file.role,
    path: file.path,
    contentType: file.contentType,
    sha256,
    byteLength,
  });
};

const snapshotExportFile = (file: ExportContentFile, path: string): ExportFile => {
  if (file.kind === 'owned-png' || file.kind === 'owned-glb') return takeOwnedFile(file);
  if (file.kind === 'binary')
    return Object.freeze({
      kind: file.kind,
      role: file.role,
      path,
      contentType: file.contentType,
      data: new Uint8Array(file.data),
    });
  if (file.kind === 'blob-copy')
    return Object.freeze({
      kind: file.kind,
      role: file.role,
      path,
      contentType: file.contentType,
      source: Object.freeze({ ...file.source }),
    });
  return Object.freeze({
    kind: file.kind,
    role: file.role,
    path,
    contentType: file.contentType,
    text: file.text,
  });
};

const snapshotContentFiles = (files: readonly ExportContentFile[]): ExportFile[] => {
  // Keep the validated paths in input order before copying bytes or taking single-use encoder outputs.
  const byPath = new Map<string, ExportContentFile>();
  for (const file of files) {
    const path = file.path;
    if (path === lineagePath || byPath.has(path)) {
      throw new TypeError(
        'Export content paths must be unique and cannot claim the lineage manifest.',
      );
    }
    byPath.set(path, file);
  }
  const snapshots: ExportFile[] = [];
  byPath.forEach((file, path) => snapshots.push(snapshotExportFile(file, path)));
  return snapshots;
};

const textureCoverageById = (
  document: ExportAdaptedDocument,
  orderedTextures: readonly ExportAdaptedDocument['textures'][string][],
): ReadonlyMap<string, Set<string>> => {
  const coverage = new Map<string, Set<string>>();
  for (const texture of orderedTextures) coverage.set(texture.id, new Set());
  for (const node of Object.values(document.scene.nodes)) {
    if (node.kind !== 'plane') continue;
    for (const face of Object.values(node.faces)) {
      if (face.enabled && face.textureId !== null) {
        coverage.get(face.textureId)?.add(node.coverageId);
      }
    }
  }
  return coverage;
};

const texturePathLookup = (
  orderedTextures: readonly ExportAdaptedDocument['textures'][string][],
  contentFiles: readonly ExportFile[],
): ReadonlyMap<string, string | null> => {
  const textureFiles = contentFiles.filter(
    (file) =>
      file.role === 'texture' &&
      !file.path.endsWith('_mr.png') &&
      !file.path.endsWith('_normal.png'),
  );
  if (textureFiles.length !== orderedTextures.length) {
    return new Map(orderedTextures.map((texture) => [texture.id, null]));
  }
  return new Map(
    orderedTextures.map((texture, index) => [texture.id, textureFiles[index]?.path ?? null]),
  );
};

const buildTextureLineageEntries = (
  document: ExportAdaptedDocument,
  contentFiles: readonly ExportFile[],
) => {
  const orderedTextures = Object.values(document.textures).sort((left, right) =>
    compareText(left.id, right.id),
  );
  const embeddedDigests = embeddedGlbImageDigests(
    contentFiles.find((file) => file.kind === 'binary' && file.path.toLowerCase().endsWith('.glb')),
  );
  const pathById = texturePathLookup(orderedTextures, contentFiles);
  const coverageById = textureCoverageById(document, orderedTextures);
  return Object.freeze(
    orderedTextures.map((texture, index) =>
      Object.freeze({
        id: texture.id,
        path: pathById.get(texture.id) ?? null,
        coverageIds: Object.freeze([...(coverageById.get(texture.id) ?? [])].sort(compareText)),
        embeddedSha256: embeddedDigests[index] ?? null,
        pngSha256: texture.source.contentType === 'image/png' ? texture.source.contentHash : null,
        byteLength: Number.isSafeInteger(texture.source.byteLength)
          ? texture.source.byteLength!
          : null,
      }),
    ),
  );
};

const buildBundleLineage = (
  document: ExportAdaptedDocument,
  build: AssetBuildIdentity,
  content: ExportBundleContent,
  target: ExportBundleContent['target'],
) =>
  Object.freeze({
    policy: 'ashfox-export-lineage' as const,
    target,
    projectId: document.id,
    revision: document.revision,
    rootPath: content.rootPath,
    entrypoints: Object.freeze([...content.entrypoints]),
    packageName: build.packageName,
    entryName: build.entryName,
    entryPath: build.path,
    workspaceHash: build.workspaceHash,
    closureHash: build.closureHash,
    buildKey: build.buildKey,
    compilerFingerprint: build.compilerFingerprint,
    productHash: build.productHash,
    textures: buildTextureLineageEntries(document, content.files),
    files: Object.freeze(content.files.map(emittedFileLineage)),
  });

export const createExportBundle = (
  document: ExportAdaptedDocument,
  build: AssetBuildIdentity,
  findings: readonly InvariantFinding[],
  content: ExportBundleContent<ExportContentFile>,
  animationCapabilities: ProjectAnimationCapabilityReport,
): ExportBundle => {
  const contentFiles = snapshotContentFiles(content.files);
  const target = Object.isFrozen(content.target)
    ? content.target
    : Object.freeze({ ...content.target });
  const lineage = buildBundleLineage(document, build, { ...content, files: contentFiles }, target);
  const lineageFile = createCompactJsonExportFile('manifest', lineagePath, lineage);
  const files = Object.freeze([...contentFiles, lineageFile]);
  const bundle: ExportBundle = Object.freeze({
    schemaVersion: EXPORT_BUNDLE_SCHEMA_VERSION,
    projectId: document.id,
    revision: document.revision,
    target,
    rootPath: content.rootPath,
    entrypoints: Object.freeze([...content.entrypoints]),
    files,
    lineage,
    findings: snapshotExportData(findings, 'export.findings', 'Export findings snapshot failed.'),
    adaptations: snapshotExportData(
      createExportAdaptationReceipt(document, animationCapabilities),
      'export.adaptations',
      'Export adaptation snapshot failed.',
    ),
  });
  sealedLineages.set(bundle, lineage);
  sealedEnvelopes.set(bundle, bundleEnvelope(bundle));
  return bundle;
};

const hasValidBundleHeader = (bundle: ExportBundle): boolean => {
  if (
    bundle.schemaVersion !== EXPORT_BUNDLE_SCHEMA_VERSION ||
    sealedLineages.get(bundle) !== bundle.lineage ||
    sealedEnvelopes.get(bundle) !== bundleEnvelope(bundle)
  ) {
    return false;
  }
  const lineage = bundle.lineage;
  return (
    lineage.target.id === bundle.target.id &&
    lineage.target.version === bundle.target.version &&
    lineage.projectId === bundle.projectId &&
    lineage.revision === bundle.revision &&
    lineage.rootPath === bundle.rootPath &&
    JSON.stringify(lineage.entrypoints) === JSON.stringify(bundle.entrypoints)
  );
};

const hasValidLineageManifest = (bundle: ExportBundle): boolean => {
  const manifests = bundle.files.filter((file) => file.path === lineagePath);
  return (
    manifests.length === 1 &&
    manifests[0]?.kind === 'json' &&
    manifests[0].text === canonicalJsonString(bundle.lineage)
  );
};

const contentFileMatchesLineage = (
  file: ExportFile,
  entry: ExportBundle['lineage']['files'][number] | undefined,
): boolean => {
  if (
    entry === undefined ||
    entry.kind !== file.kind ||
    entry.role !== file.role ||
    entry.contentType !== file.contentType
  ) {
    return false;
  }
  if (file.kind === 'blob-copy') {
    return (
      entry.sha256 === file.source.contentHash &&
      entry.byteLength === (file.source.byteLength ?? null)
    );
  }
  if (file.kind === 'json') {
    const { sha256, byteLength } = sha256Utf8Summary(file.text);
    return entry.sha256 === sha256 && entry.byteLength === byteLength;
  }
  return entry.sha256 === sha256ByteDigest(file.data) && entry.byteLength === file.data.byteLength;
};

const hasValidContentFiles = (bundle: ExportBundle): boolean => {
  const contentFiles = bundle.files.filter((file) => file.path !== lineagePath);
  if (
    contentFiles.length !== bundle.lineage.files.length ||
    new Set(contentFiles.map((file) => file.path)).size !== contentFiles.length
  ) {
    return false;
  }
  const expected = new Map(bundle.lineage.files.map((entry) => [entry.path, entry]));
  if (expected.size !== bundle.lineage.files.length) return false;
  return contentFiles.every((file) => contentFileMatchesLineage(file, expected.get(file.path)));
};

const hasValidEmbeddedGlbTextures = (bundle: ExportBundle): boolean => {
  const textures = bundle.lineage.textures;
  if (
    new Set(textures.map((entry) => entry.id)).size !== textures.length ||
    textures.some((entry) => new Set(entry.coverageIds).size !== entry.coverageIds.length)
  ) {
    return false;
  }
  const embeddedFile = bundle.files.find(
    (file) => file.kind === 'binary' && file.path.toLowerCase().endsWith('.glb'),
  );
  if (embeddedFile === undefined) return true;
  const embeddedDigests = embeddedGlbImageDigests(embeddedFile);
  return (
    embeddedDigests.length === textures.length &&
    textures.every((entry, index) => entry.embeddedSha256 === embeddedDigests[index])
  );
};

const hasValidExternalTexturePaths = (bundle: ExportBundle): boolean => {
  const filesByPath = new Map(bundle.files.map((file) => [file.path, file]));
  const lineageFilesByPath = new Map(bundle.lineage.files.map((entry) => [entry.path, entry]));
  const paths = new Set<string>();
  for (const texture of bundle.lineage.textures) {
    if (texture.path === null) continue;
    if (paths.has(texture.path)) return false;
    paths.add(texture.path);
    const file = filesByPath.get(texture.path);
    const fileEntry = lineageFilesByPath.get(texture.path);
    if (
      file?.role !== 'texture' ||
      fileEntry === undefined ||
      texture.pngSha256 !== fileEntry.sha256 ||
      texture.byteLength !== fileEntry.byteLength
    ) {
      return false;
    }
  }
  return true;
};

/** Verifies the target envelope and every emitted non-manifest byte. */
export const verifyExportBundleLineage = (bundle: ExportBundle): boolean =>
  hasValidBundleHeader(bundle) &&
  hasValidLineageManifest(bundle) &&
  hasValidContentFiles(bundle) &&
  hasValidEmbeddedGlbTextures(bundle) &&
  hasValidExternalTexturePaths(bundle);
