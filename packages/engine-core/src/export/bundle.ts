import { compareText } from '@ashfox/internal-contracts';
import type {
  AnimationExportAdaptation,
  ProjectAnimationCapabilityReport,
} from '../animation/capability/types';
import { canonicalJsonString } from '../canonicalJson';
import { deepFreeze } from '../immutable';
import type { ProjectDocument, TextureAsset } from '../model';
import type { AssetBuildIdentity } from '../project/asset';
import { sha256ByteDigest, sha256Utf8Summary } from '../provenance/digest';
import { encodeCanonicalPng, encodeCanonicalPngWithDigest } from '../textures/textureRecipe/png';
import { rasterizeTexture } from '../textures/textureRecipe/raster';
import type { InvariantFinding } from '../validation/contract';
import type { BaseTextureBinding, ExportAdaptedDocument, ExportTextureAsset } from './adapter';
import {
  EXPORT_BUNDLE_SCHEMA_VERSION,
  type BinaryExportFile,
  type BlobCopyExportFile,
  type ExportAdaptation,
  type ExportAdaptationReceipt,
  type ExportBundle,
  type ExportFile,
  type ExportFileRole,
  type ExportTargetId,
  type JsonExportFile,
} from './contract';
import { minecraftActorAnimationNames } from './minecraft/names';
import type {
  BoundGltf,
  CompiledGltf,
  GltfDocument,
  MaterialImageBinding,
  MaterialImages,
} from './targets/gltf/contract';
import { materialImages, sameMaterialImages } from './targets/gltf/material/textureCompile';
import { buildGlb, parseGlbContainer } from './targets/gltf/mesh/glb';

const LINEAGE_PATH = 'ashfox-lineage.json';
const encoderKey = Symbol();

export const createCompactJsonExportFile = (
  role: ExportFileRole,
  path: string,
  data: unknown,
  contentType: JsonExportFile['contentType'] = 'application/json',
): JsonExportFile =>
  Object.freeze({
    kind: 'json',
    role,
    path,
    contentType,
    text: canonicalJsonString(data, { wireJson: true }),
  });

/** Primary files take their shape from a descriptor compatible with the JSON serializer. */
export const createCompactJsonPrimaryExportFile = (
  artifact: Readonly<{
    primaryKind: JsonExportFile['kind'];
    primaryRole: JsonExportFile['role'];
    primaryContentType: JsonExportFile['contentType'];
  }>,
  path: string,
  data: unknown,
): JsonExportFile =>
  createCompactJsonExportFile(artifact.primaryRole, path, data, artifact.primaryContentType);

// Only encoder results may enter this handoff. No factory accepts finished bytes.
class OwnedBinaryFile<Kind extends 'owned-png' | 'owned-glb'> {
  #bytes: Uint8Array | undefined;

  private constructor(
    key: typeof encoderKey,
    readonly kind: Kind,
    readonly path: string,
    readonly role: BinaryExportFile['role'],
    readonly contentType: BinaryExportFile['contentType'],
    bytes: Uint8Array,
    readonly textureBinding: Kind extends 'owned-png' ? BaseTextureBinding : null,
  ) {
    if (key !== encoderKey) throw new TypeError('Only encoders may create owned files.');
    this.#bytes = bytes;
    Object.freeze(this);
  }

  static png(
    document: ExportAdaptedDocument,
    texture: ExportTextureAsset,
    path: string,
    binding: BaseTextureBinding,
  ) {
    const { bytes, digest } = encodeCanonicalPngWithDigest(rasterizeTexture(document, texture));
    if (texture.source.contentHash !== digest || texture.source.byteLength !== bytes.byteLength) {
      throw new Error(`Texture "${texture.id}" failed canonical PNG lineage validation.`);
    }
    return new OwnedBinaryFile(
      encoderKey,
      'owned-png',
      path,
      'texture',
      'image/png',
      bytes,
      binding,
    );
  }

  static glb(
    file: Pick<BinaryExportFile, 'path' | 'role' | 'contentType'>,
    compiled: CompiledGltf,
  ) {
    return new OwnedBinaryFile(
      encoderKey,
      'owned-glb',
      file.path,
      file.role,
      file.contentType,
      buildGlb(compiled.document, compiled.binary),
      null,
    );
  }

  #requireBytes(): Uint8Array {
    if (!this.#bytes) throw new TypeError('Owned binary file has already been transferred.');
    return this.#bytes;
  }

  digest(): string {
    return sha256ByteDigest(this.#requireBytes());
  }

  static take(file: OwnedExportFile): BinaryExportFile {
    const data = file.#requireBytes();
    file.#bytes = undefined;
    return Object.freeze({
      kind: 'binary',
      role: file.role,
      path: file.path,
      contentType: file.contentType,
      data,
    });
  }
}

const encodeOwnedPng = OwnedBinaryFile.png;
export const encodeOwnedGlb = OwnedBinaryFile.glb;
const takeOwnedFile = OwnedBinaryFile.take;
type OwnedExportFile = ReturnType<typeof encodeOwnedPng | typeof encodeOwnedGlb>;

type MaterializedTextureFile =
  | (BlobCopyExportFile & { readonly textureBinding: BaseTextureBinding })
  | ReturnType<typeof encodeOwnedPng>;

export const canonicalTextureBytes = (
  document: ProjectDocument,
  texture: TextureAsset,
): Uint8Array => encodeCanonicalPng(rasterizeTexture(document, texture));

const createTextureExportFile = (
  document: ExportAdaptedDocument,
  texture: ExportTextureAsset,
  path: string,
  binding: BaseTextureBinding,
): MaterializedTextureFile =>
  texture.raster !== undefined
    ? encodeOwnedPng(document, texture, path, binding)
    : {
        kind: 'blob-copy',
        textureBinding: binding,
        role: 'texture',
        path,
        contentType: texture.source.contentType,
        source: texture.source,
      };

type MinecraftTexturePathLayout = 'bedrock' | 'java';

export const minecraftTextureBinding = (
  texture: ExportTextureAsset,
): NonNullable<ExportTextureAsset['minecraft']> => {
  if (!texture.minecraft) {
    throw new Error(`Texture "${texture.id}" has no Minecraft binding.`);
  }
  if (texture.minecraft.mapRole !== 'baseColor' || texture.minecraft.sourceId !== texture.id) {
    throw new TypeError(`Invalid Minecraft texture binding for ${texture.id}`);
  }
  return texture.minecraft;
};

const minecraftTexturePath = (
  binding: NonNullable<ExportTextureAsset['minecraft']>,
  layout: MinecraftTexturePathLayout,
): string => {
  const prefix = layout === 'bedrock' ? '' : `assets/${binding.resource.namespace}/`;
  return `${prefix}textures/${binding.resource.path}.${binding.extension}`;
};

export const createTextureCopy = (
  document: ExportAdaptedDocument,
  texture: ExportTextureAsset,
  layout: MinecraftTexturePathLayout = 'java',
): MaterializedTextureFile => {
  const binding = minecraftTextureBinding(texture);
  return createTextureExportFile(document, texture, minecraftTexturePath(binding, layout), binding);
};

const toExportAdaptation = (adaptation: AnimationExportAdaptation): ExportAdaptation => ({
  code: adaptation.code,
  path: adaptation.path,
  message: adaptation.message,
  clipId: adaptation.clipId,
  ...(adaptation.channelId ? { channelId: adaptation.channelId } : {}),
  ...(adaptation.triggerId ? { triggerId: adaptation.triggerId } : {}),
  ...(adaptation.keyframeId ? { keyframeId: adaptation.keyframeId } : {}),
});

const sceneOmitted = (document: ExportAdaptedDocument): readonly ExportAdaptation[] =>
  document.formatProfile.id === 'minecraft.java_block'
    ? Object.values(document.scene.nodes)
        .filter((node) => node.kind === 'locator')
        .sort((left, right) => compareText(left.id, right.id))
        .map((node) => ({
          code: 'scene.locator_unsupported',
          path: `scene.nodes.${node.id}`,
          message:
            'Java block models have no locator contract, so this export omits the locator while the ashfox project keeps it.',
        }))
    : [];

const sceneConverted = (document: ExportAdaptedDocument): readonly ExportAdaptation[] => {
  const mirrored = (document.deliveryAdaptation?.mirroredBoneIds ?? []).map((id) => ({
    code: 'scene.mirror_baked_for_actor',
    path: `scene.nodes.${id}`,
    message:
      "Minecraft actor bones cannot carry a mirror scale, so this export reflects the bone's descendants instead; world geometry is unchanged.",
  }));
  const translation = document.deliveryAdaptation?.sceneTranslation;
  if (!translation || translation.every((value) => Math.abs(value) < 1e-9)) return mirrored;
  return [
    ...mirrored,
    {
      code: 'scene.java_block_origin',
      path: 'scene',
      message: `Java block delivery maps the model origin to the block corner by ${translation
        .map((value) => Number(value.toFixed(6)))
        .join(', ')} (x/z +8, y +0) without changing the canonical project.`,
    },
  ];
};

const minecraftNameConversions = (document: ExportAdaptedDocument): readonly ExportAdaptation[] => {
  if (
    document.formatProfile.id !== 'minecraft.bedrock' &&
    document.formatProfile.id !== 'minecraft.java.geckolib5'
  ) {
    return [];
  }
  const names = minecraftActorAnimationNames(document);
  return Object.values(document.animations)
    .sort((left, right) => compareText(left.id, right.id))
    .flatMap((clip) => {
      const exportedName = names.get(clip.id);
      return exportedName && exportedName !== clip.name
        ? [
            {
              code: 'animation.name_normalized',
              path: `animations.${clip.id}.name`,
              message:
                `The export converts animation name "${clip.name}" to ` +
                `Minecraft identifier "${exportedName}" without changing the ashfox project.`,
              clipId: clip.id,
            },
          ]
        : [];
    });
};

const createExportAdaptationReceipt = (
  document: ExportAdaptedDocument,
  animationCapabilities: ProjectAnimationCapabilityReport,
): ExportAdaptationReceipt => {
  if (animationCapabilities.targetId !== document.formatProfile.id) {
    throw new TypeError(
      `Animation capability report target "${animationCapabilities.targetId}" does not match export profile "${document.formatProfile.id}".`,
    );
  }
  const adaptations = animationCapabilities.clips.flatMap((clip) => clip.exportAdaptations);
  return {
    omitted: [
      ...adaptations
        .filter((adaptation) => adaptation.disposition === 'omitted')
        .map(toExportAdaptation),
      ...sceneOmitted(document),
    ],
    converted: [
      ...adaptations
        .filter((adaptation) => adaptation.disposition === 'converted')
        .map(toExportAdaptation),
      ...sceneConverted(document),
      ...minecraftNameConversions(document),
    ],
  };
};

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
  ) {
    throw new TypeError('Invalid base image bounds');
  }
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
    if (!digests.has(index)) digests.set(index, baseImageDigest(gltf, binChunk, index));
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
    if (!actual || !sameMaterialImages(actual, binding)) {
      throw new TypeError(`Invalid GLB material binding for ${id}`);
    }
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
  if (!bindings || bindings.size !== ids.length || materials?.size !== ids.length) {
    throw new TypeError('Missing GLB source bindings');
  }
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
    ) {
      throw new TypeError(`Invalid GLB source binding for ${id}`);
    }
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
  if (file.kind === 'blob-copy') {
    return Object.freeze({
      kind: file.kind,
      role: file.role,
      path: file.path,
      contentType: file.contentType,
      sha256: file.source.contentHash,
      byteLength: file.source.byteLength ?? null,
    });
  }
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
  if (file.kind === 'binary') {
    return Object.freeze({
      kind: file.kind,
      role: file.role,
      path,
      contentType: file.contentType,
      data: new Uint8Array(file.data),
    });
  }
  if (file.kind === 'blob-copy') {
    return Object.freeze({
      kind: file.kind,
      role: file.role,
      path,
      contentType: file.contentType,
      source: Object.freeze({ ...file.source }),
    });
  }
  return Object.freeze({
    kind: file.kind,
    role: file.role,
    path,
    contentType: file.contentType,
    text: file.text,
  });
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
  ) {
    throw new TypeError(`Invalid texture resource binding for ${sourceId}`);
  }
  paths.set(sourceId, path);
};

const snapshotContentFiles = (
  document: ExportAdaptedDocument,
  content: ExportBundleContent<ExportContentFile>,
) => {
  const paths = new Map<string, string>();
  const byPath = new Map<string, ExportContentFile>();
  for (const file of content.files) {
    const path = file.path;
    if (path === LINEAGE_PATH || byPath.has(path)) {
      throw new TypeError(
        'Export content paths must be unique and cannot claim the lineage manifest.',
      );
    }
    if (file.role === 'texture') {
      bindTexturePath(document, paths, path, 'textureBinding' in file ? file.textureBinding : null);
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
      if (face.enabled && face.textureId !== null)
        coverage.get(face.textureId)?.add(node.coverageId);
    }
  }
  return coverage;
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
  const lineage = Object.freeze({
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
    textures: buildTextureLineageEntries(document, { ...content, files: contentFiles }, paths),
    files: Object.freeze(contentFiles.map(emittedFileLineage)),
  });
  const files = Object.freeze([
    ...contentFiles,
    createCompactJsonExportFile('manifest', LINEAGE_PATH, lineage),
  ]);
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
