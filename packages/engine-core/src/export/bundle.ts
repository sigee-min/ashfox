import { compareText } from '@ashfox/internal-contracts';
import type {
  AnimationExportAdaptation,
  ProjectAnimationCapabilityReport,
} from '../animation/capability/types';
import { canonicalJsonString } from '../canonicalJson';
import { deepFreeze } from '../immutable';
import type { ProjectDocument, TextureAsset } from '../model';
import { sha256ByteDigest, sha256Utf8Summary } from '../provenance/digest';
import { encodeCanonicalPng, encodeCanonicalPngWithDigest } from '../textures/textureRecipe/png';
import { rasterizeTexture } from '../textures/textureRecipe/raster';
import type { ExportTargetBinding, ValidatedExportPlan } from './targetPlan';
import {
  EXPORT_BUNDLE_SCHEMA_VERSION,
  type BaseTextureBinding,
  type BinaryExportFile,
  type BlobCopyExportFile,
  type ExportAdaptation,
  type ExportAdaptationReceipt,
  type ExportAdaptedDocument,
  type ExportBundle,
  type ExportFile,
  type ExportFileRole,
  type ExportTextureAsset,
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

// Only encoder results bypass the defensive copy in snapshotExportFile.
const ownedBinaryBuffers = new WeakMap<OwnedExportFile, Uint8Array>();

interface OwnedPngFile {
  readonly kind: 'owned-png';
  readonly path: string;
  readonly role: 'texture';
  readonly contentType: 'image/png';
  readonly textureBinding: BaseTextureBinding;
}

interface OwnedGlbFile {
  readonly kind: 'owned-glb';
  readonly path: string;
  readonly role: BinaryExportFile['role'];
  readonly contentType: BinaryExportFile['contentType'];
  readonly textureBinding: null;
  digest(): string;
}

type OwnedExportFile = OwnedPngFile | OwnedGlbFile;

const requireOwnedBytes = (file: OwnedExportFile): Uint8Array => {
  const data = ownedBinaryBuffers.get(file);
  if (!data) throw new TypeError('Owned binary file has already been transferred.');
  return data;
};

const encodeOwnedPng = (
  document: ExportAdaptedDocument,
  texture: ExportTextureAsset,
  path: string,
  binding: BaseTextureBinding,
): OwnedPngFile => {
  const { bytes, digest } = encodeCanonicalPngWithDigest(rasterizeTexture(document, texture));
  if (texture.source.contentHash !== digest || texture.source.byteLength !== bytes.byteLength) {
    throw new Error(`Texture "${texture.id}" failed canonical PNG lineage validation.`);
  }
  const owned: OwnedPngFile = Object.freeze({
    kind: 'owned-png',
    path,
    role: 'texture',
    contentType: 'image/png',
    textureBinding: binding,
  });
  ownedBinaryBuffers.set(owned, bytes);
  return owned;
};

export const encodeOwnedGlb = (
  file: Pick<BinaryExportFile, 'path' | 'role' | 'contentType'>,
  compiled: CompiledGltf,
): OwnedGlbFile => {
  const data = buildGlb(compiled.document, compiled.binary);
  const owned: OwnedGlbFile = Object.freeze({
    kind: 'owned-glb',
    path: file.path,
    role: file.role,
    contentType: file.contentType,
    textureBinding: null,
    digest: () => sha256ByteDigest(requireOwnedBytes(owned)),
  });
  ownedBinaryBuffers.set(owned, data);
  return owned;
};

const takeOwnedFile = (file: OwnedExportFile): BinaryExportFile => {
  const data = requireOwnedBytes(file);
  ownedBinaryBuffers.delete(file);
  return Object.freeze({
    kind: 'binary',
    role: file.role,
    path: file.path,
    contentType: file.contentType,
    data,
  });
};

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

const sceneOmitted = (
  document: ExportAdaptedDocument,
  binding: BundleBinding,
): readonly ExportAdaptation[] =>
  binding.omitsLocators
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

const minecraftNameConversions = (
  document: ExportAdaptedDocument,
  binding: BundleBinding,
): readonly ExportAdaptation[] => {
  if (!binding.normalizesAnimationNames) return [];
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
  binding: BundleBinding,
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
      ...sceneOmitted(document, binding),
    ],
    converted: [
      ...adaptations
        .filter((adaptation) => adaptation.disposition === 'converted')
        .map(toExportAdaptation),
      ...sceneConverted(document),
      ...minecraftNameConversions(document, binding),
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

const embeddedImages = (
  binding: BundleBinding,
  files: readonly ExportFile[],
  emission: ExportBundleEmission<ExportContentFile>,
  ids: readonly string[],
) => {
  const file = files.find(isGlbModel);
  if (!file) {
    if (binding.preset === 'glb') throw new TypeError('Missing GLB file');
    return null;
  }
  const bindings = emission.imageBindings;
  const materials = emission.materialByTextureId;
  if (!bindings || bindings.size !== ids.length || materials?.size !== ids.length) {
    throw new TypeError('Missing GLB source bindings');
  }
  const { sources, digests } = readBaseImages(file);
  const result = new Map<string, { index: number; digest: string }>();
  const covered = new Set<number>();
  for (const id of ids) {
    const primary = materials.get(id);
    const imageBinding = bindings.get(id);
    if (
      !imageBinding ||
      primary === undefined ||
      !imageBinding.materialIndices.includes(primary) ||
      result.has(id)
    ) {
      throw new TypeError(`Invalid GLB source binding for ${id}`);
    }
    checkMaterialBindings(id, imageBinding, sources, covered);
    result.set(id, {
      index: imageBinding.baseColor.imageIndex,
      digest: digests.get(imageBinding.baseColor.imageIndex)!,
    });
  }
  if (covered.size !== sources.size) throw new TypeError('Incomplete GLB source bindings');
  return result;
};

export type ExportContentFile =
  ExportFile | OwnedExportFile | (ExportFile & { readonly textureBinding: BaseTextureBinding });

export interface ExportBundleEmission<File = ExportContentFile> {
  readonly entrypoints: readonly string[];
  readonly files: readonly File[];
  readonly materialByTextureId?: BoundGltf['materialByTextureId'];
  readonly imageBindings?: BoundGltf['imageBindings'];
}

type BundleBinding = Pick<
  ExportTargetBinding,
  'preset' | 'target' | 'artifact' | 'textureLayout' | 'omitsLocators' | 'normalizesAnimationNames'
>;

type ExportBundlePlan = Pick<
  ValidatedExportPlan,
  'document' | 'build' | 'findings' | 'animationCapabilities' | 'orderedTextures'
> & { readonly binding: BundleBinding };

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
  layout: MinecraftTexturePathLayout | null,
  paths: Map<string, string>,
  path: string,
  binding: BaseTextureBinding | null,
): void => {
  if (binding?.mapRole !== 'baseColor' || layout === null) {
    throw new TypeError('Invalid texture map role');
  }
  const { sourceId } = binding;
  const texture = document.textures[sourceId];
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
  plan: ExportBundlePlan,
  emission: ExportBundleEmission<ExportContentFile>,
) => {
  const { document, binding, orderedTextures } = plan;
  const paths = new Map<string, string>();
  const byPath = new Map<string, ExportContentFile>();
  for (const file of emission.files) {
    const path = file.path;
    if (path === LINEAGE_PATH || byPath.has(path)) {
      throw new TypeError(
        'Export content paths must be unique and cannot claim the lineage manifest.',
      );
    }
    if (file.role === 'texture') {
      bindTexturePath(
        document,
        binding.textureLayout,
        paths,
        path,
        'textureBinding' in file ? file.textureBinding : null,
      );
    }
    byPath.set(path, file);
  }
  const expected = binding.textureLayout === null ? 0 : orderedTextures.length;
  if (paths.size !== expected) throw new TypeError('Incomplete texture resource bindings');
  const snapshots: ExportFile[] = [];
  byPath.forEach((file, path) => snapshots.push(snapshotExportFile(file, path)));
  return { files: snapshots, paths };
};

const textureCoverageById = (
  document: ExportAdaptedDocument,
  orderedTextures: readonly ExportTextureAsset[],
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
  plan: ExportBundlePlan,
  files: readonly ExportFile[],
  emission: ExportBundleEmission<ExportContentFile>,
  pathById: ReadonlyMap<string, string>,
) => {
  const { document, binding, orderedTextures } = plan;
  const embedded = embeddedImages(
    binding,
    files,
    emission,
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
  plan: ExportBundlePlan,
  emission: ExportBundleEmission<ExportContentFile>,
): ExportBundle => {
  const { document, binding, build, findings, animationCapabilities } = plan;
  const { files: contentFiles, paths } = snapshotContentFiles(plan, emission);
  const target = binding.target;
  const rootPath = binding.artifact.rootPath;
  const entrypoints = Object.freeze([...emission.entrypoints]);
  const lineage = Object.freeze({
    policy: 'ashfox-export-lineage' as const,
    target,
    projectId: document.id,
    revision: document.revision,
    rootPath,
    entrypoints,
    packageName: build.packageName,
    entryName: build.entryName,
    entryPath: build.path,
    workspaceHash: build.workspaceHash,
    closureHash: build.closureHash,
    buildKey: build.buildKey,
    compilerFingerprint: build.compilerFingerprint,
    productHash: build.productHash,
    textures: buildTextureLineageEntries(plan, contentFiles, emission, paths),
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
    rootPath,
    entrypoints,
    files,
    lineage,
    findings: deepFreeze(structuredClone(findings)),
    adaptations: deepFreeze(
      createExportAdaptationReceipt(document, binding, animationCapabilities),
    ),
  });
};
