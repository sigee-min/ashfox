import { compareText } from '@ashfox/internal-contracts';
import type { ProjectAnimationCapabilityReport } from '../../animation/capability/types';
import type { ExportAdaptedDocument } from '../adapter';
import type { AssetBuildIdentity } from '../../project/asset';
import type { InvariantFinding } from '../../validation/contract';
import { createExportAdaptationReceipt } from '../adaptations/receipt';
import { deepFreeze } from '../../immutable';
import { createCompactJsonExportFile } from '../json';
import type { ExportBundle, ExportFile, ExportTargetId } from '../contract';
import { EXPORT_BUNDLE_SCHEMA_VERSION } from '../contract';
import { sha256ByteDigest, sha256Utf8Summary } from '../../provenance/digest';
import type { BaseTextureBinding } from '../adapter/contract';
import { minecraftTextureBinding, minecraftTexturePath } from '../minecraft/texture';
import { materialImages, sameMaterialImages } from '../targets/gltf/bindings';
import type { BoundGltf, MaterialImageBinding, MaterialImages } from '../targets/gltf/build';
import type { GltfDocument } from '../targets/gltf/contract';
import { parseGlbContainer } from '../targets/gltf/mesh/glb';
import { takeOwnedFile, type OwnedExportFile } from '../owned';

const lineagePath = 'ashfox-lineage.json';

const baseImageDigest = (gltf: GltfDocument, binChunk: Uint8Array, index: number) => {
  const image = gltf.images?.[index];
  const view =
    image && 'bufferView' in image && Number.isSafeInteger(image.bufferView)
      ? gltf.bufferViews?.[image.bufferView]
      : undefined;
  if (!view || view.buffer !== 0) throw new TypeError('Invalid base image view');
  const start = view.byteOffset ?? 0;
  const length = view.byteLength;
  if (
    !Number.isSafeInteger(start) ||
    start < 0 ||
    !Number.isSafeInteger(length) ||
    length <= 0 ||
    length > binChunk.length - start
  )
    throw new TypeError('Invalid base image bounds');
  return sha256ByteDigest(binChunk.subarray(start, start + length));
};

const readBaseImages = (file: ExportFile) => {
  if (file.kind !== 'binary') throw new TypeError('Expected binary GLB');
  const parsed = parseGlbContainer<GltfDocument>(file.data);
  if (!parsed) throw new TypeError('Invalid GLB');
  const { gltf, binChunk } = parsed;
  const digests = new Map<number, string>();
  const sources = new Map<number, MaterialImages>();
  for (const [i, material] of (gltf.materials ?? []).entries()) {
    if (!material.pbrMetallicRoughness.baseColorTexture) continue;
    const slots = materialImages(gltf, material);
    sources.set(i, slots);
    const index = slots.baseColor.imageIndex;
    if (digests.has(index)) continue;
    digests.set(index, baseImageDigest(gltf, binChunk, index));
  }
  return { sources, digests };
};

const isGlbModel = (file: ExportFile): boolean =>
  file.kind === 'binary' && file.role === 'model' && file.contentType === 'model/gltf-binary';

const checkMaterialBindings = (
  id: string,
  binding: MaterialImageBinding,
  sources: ReadonlyMap<number, MaterialImages>,
  covered: Set<number>,
): void => {
  for (const index of binding.materialIndices) {
    const actual = sources.get(index);
    if (!actual || !sameMaterialImages(actual, binding))
      throw new TypeError(`Invalid GLB material binding for ${id}`);
    covered.add(index);
  }
};

const embeddedImages = (content: ExportBundleContent, ids: readonly string[]) => {
  const file = content.files.find(isGlbModel);
  if (!file) {
    if (content.target.id === 'gltf.2') throw new TypeError('Missing GLB file');
    return null;
  }
  const bindings = content.imageBindings;
  const materials = content.materialByTextureId;
  if (!bindings || bindings.size !== ids.length || materials?.size !== ids.length)
    throw new TypeError('Missing GLB source bindings');
  const { sources, digests } = readBaseImages(file);
  const result = new Map<string, { index: number; digest: string }>();
  const covered = new Set<number>();
  for (const id of ids) {
    const primary = materials.get(id);
    const binding = bindings.get(id);
    if (
      !binding ||
      primary === undefined ||
      !binding.materialIndices.includes(primary) ||
      result.has(id)
    )
      throw new TypeError(`Invalid GLB source binding for ${id}`);
    checkMaterialBindings(id, binding, sources, covered);
    result.set(id, {
      index: binding.baseColor.imageIndex,
      digest: digests.get(binding.baseColor.imageIndex)!,
    });
  }
  if (covered.size !== sources.size) throw new TypeError('Incomplete GLB source bindings');
  return result;
};

type ExportContentFile =
  ExportFile | OwnedExportFile | (ExportFile & { readonly textureBinding: BaseTextureBinding });

interface ExportBundleContent<File = ExportFile> {
  target: { id: ExportTargetId; version: string };
  rootPath: string;
  entrypoints: readonly string[];
  files: readonly File[];
  readonly materialByTextureId?: BoundGltf['materialByTextureId'];
  readonly imageBindings?: BoundGltf['imageBindings'];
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

const snapshotContentFiles = (
  document: ExportAdaptedDocument,
  content: ExportBundleContent<ExportContentFile>,
) => {
  const paths = new Map<string, string>();
  // Keep the validated paths in input order before copying bytes or taking single-use encoder outputs.
  const byPath = new Map<string, ExportContentFile>();
  for (const file of content.files) {
    const path = file.path;
    if (path === lineagePath || byPath.has(path)) {
      throw new TypeError(
        'Export content paths must be unique and cannot claim the lineage manifest.',
      );
    }
    if (file.role === 'texture') {
      const binding = 'textureBinding' in file ? file.textureBinding : null;
      bindTexturePath(document, paths, path, binding);
    }
    byPath.set(path, file);
  }
  const expected = content.target.id === 'gltf.2' ? 0 : Object.keys(document.textures).length;
  if (paths.size !== expected) throw new TypeError('Incomplete texture resource bindings');
  const snapshots: ExportFile[] = [];
  byPath.forEach((file, path) => snapshots.push(snapshotExportFile(file, path)));
  return { files: snapshots, paths };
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

const bindTexturePath = (
  document: ExportAdaptedDocument,
  paths: Map<string, string>,
  path: string,
  binding: BaseTextureBinding | null,
): void => {
  if (binding?.mapRole !== 'baseColor') throw new TypeError('Invalid texture map role');
  const { sourceId } = binding;
  const texture = document.textures[sourceId];
  const layout = document.formatProfile.id === 'minecraft.bedrock' ? 'bedrock' : 'java';
  if (
    !texture ||
    texture.id !== sourceId ||
    paths.has(sourceId) ||
    minecraftTexturePath(minecraftTextureBinding(texture), layout) !== path
  )
    throw new TypeError(`Invalid texture resource binding for ${sourceId}`);
  paths.set(sourceId, path);
};

const buildTextureLineageEntries = (
  document: ExportAdaptedDocument,
  content: ExportBundleContent,
  pathById: ReadonlyMap<string, string>,
) => {
  const orderedTextures = Object.values(document.textures).sort((left, right) =>
    compareText(left.id, right.id),
  );
  const embedded = embeddedImages(
    content,
    orderedTextures.map((texture) => texture.id),
  );
  const coverageById = textureCoverageById(document, orderedTextures);
  return Object.freeze(
    orderedTextures.map((texture) =>
      Object.freeze({
        id: texture.id,
        path: pathById.get(texture.id) ?? null,
        coverageIds: Object.freeze([...(coverageById.get(texture.id) ?? [])].sort(compareText)),
        embeddedImageIndex: embedded?.get(texture.id)?.index ?? null,
        embeddedSha256: embedded?.get(texture.id)?.digest ?? null,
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
  paths: ReadonlyMap<string, string>,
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
    textures: buildTextureLineageEntries(document, content, paths),
    files: Object.freeze(content.files.map(emittedFileLineage)),
  });

export const createExportBundle = (
  document: ExportAdaptedDocument,
  build: AssetBuildIdentity,
  findings: readonly InvariantFinding[],
  content: ExportBundleContent<ExportContentFile>,
  animationCapabilities: ProjectAnimationCapabilityReport,
): ExportBundle => {
  const { files: contentFiles, paths } = snapshotContentFiles(document, content);
  const target = Object.isFrozen(content.target)
    ? content.target
    : Object.freeze({ ...content.target });
  const lineage = buildBundleLineage(
    document,
    build,
    { ...content, files: contentFiles },
    target,
    paths,
  );
  const lineageFile = createCompactJsonExportFile('manifest', lineagePath, lineage);
  const files = Object.freeze([...contentFiles, lineageFile]);
  return Object.freeze({
    schemaVersion: EXPORT_BUNDLE_SCHEMA_VERSION,
    projectId: document.id,
    revision: document.revision,
    target,
    rootPath: content.rootPath,
    entrypoints: Object.freeze([...content.entrypoints]),
    files,
    lineage,
    findings: deepFreeze(structuredClone(findings)),
    adaptations: deepFreeze(createExportAdaptationReceipt(document, animationCapabilities)),
  });
};
