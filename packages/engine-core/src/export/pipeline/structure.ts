import type { ResolvedCamera } from '../../../../../library/sdk/spec/camera';
import type { ResolvedLook } from '../../../../../library/sdk/spec/look';
import { withCameraExtras } from '../targets/gltf/cameraExtras';
import { withLookExtras } from '../targets/gltf/lookExtras';
import { analyzeProjectAnimationCapabilities } from '../../animation/capability/project';
import type { StructureProduct } from '../../compiler/structure/contract';
import { canonicalTextureBytes } from '../texture';
import { sealCanonicalBoneFrame, type ProjectDocument, type TextureAsset } from '../../model';
import { createProjectDocument } from '../../project/create';
import { canonicalJsonString } from '../../canonicalJson';
import { sha256Digest } from '../../provenance/digest';
import { ASHFOX_WORKSPACE_COMPILER_FINGERPRINT, type Sha256Digest } from '../../project/workspace';
import { computeEntryBuildKey } from '../../project/workspace/hash';
import type { AssetBuildIdentity } from '../../project/asset';
import { adaptProjectForExport } from '../adapter';
import { assertExportBundleMatchesPreset } from '../compatibility/target';
import { glbBundleContent } from '../targets/gltf/bundle';
import type { BlobResolver, ExportBundle } from '../contract';
import { createCompactJsonExportFile } from '../json';
import { exportGltfResolved } from '../targets/gltf/exporter';
import { buildGlb } from '../targets/gltf/mesh/glb';
import { compressGltfWithMeshopt, compressGltfWithMeshoptSync } from '../targets/gltf/mesh/meshopt';
import { buildStructureGltf } from '../targets/gltf/structure/structureGltf';
import { createExportBundle } from './bundle';
import { snapshotExportData } from './dataSnapshot';

interface StructureGltfOptions {
  readonly includeLods?: boolean;
  readonly camera?: ResolvedCamera;
  readonly look?: ResolvedLook;
}

export const buildStructureGlbBytes = (
  product: StructureProduct,
  options: StructureGltfOptions = {},
): Uint8Array => {
  const { compiled } = buildStructureGltf(product, { includeLods: options.includeLods });
  const compressed = compressGltfWithMeshoptSync(compiled);
  return buildGlb(
    withLookExtras(withCameraExtras(compressed.document, options.camera), options.look),
    compressed.binary,
  );
};

const isStructureProduct = (value: StructureProduct | ProjectDocument): value is StructureProduct =>
  'bakedMesh' in value && 'playableMeta' in value;

/** Source identity of one structure entry; the engine derives the rest of its lineage. */
export interface StructureBuildSource {
  readonly packageName: string;
  readonly entryName: string;
  readonly path: string;
  readonly closureHash: Sha256Digest;
}

const captureStructureIdentity = ({
  packageName,
  entryName,
  path,
  closureHash,
}: StructureBuildSource): Omit<AssetBuildIdentity, 'productHash'> => {
  if (typeof closureHash !== 'string' || !/^sha256:[0-9a-f]{64}$/u.test(closureHash)) {
    throw new Error(`Structure closureHash must be a sha256 digest: ${closureHash}`);
  }
  return {
    packageName,
    entryName,
    path,
    workspaceHash: closureHash,
    closureHash,
    buildKey: computeEntryBuildKey(closureHash),
    compilerFingerprint: ASHFOX_WORKSPACE_COMPILER_FINGERPRINT,
  };
};

const exportBakedStructureBundle = async (
  product: StructureProduct,
  modelPath: string,
  identity: Omit<AssetBuildIdentity, 'productHash'>,
  options: StructureGltfOptions,
): Promise<ExportBundle> => {
  const { camera, look } = snapshotExportData(
    { camera: options.camera, look: options.look },
    'structure.options',
    'Structure options snapshot failed.',
  );
  const { compiled, textures } = buildStructureGltf(product, { includeLods: options.includeLods });
  const docStub = createProjectDocument({
    id: product.id,
    name: product.id,
    revision: product.document.revision,
    createdAt: product.document.createdAt,
  });
  const snapshot = snapshotExportData(
    { ...docStub, settings: product.document.settings, textures },
    'structure.document',
    'Structure document snapshot failed.',
  );
  const adapted = adaptProjectForExport(snapshot, { target: 'glb', modelPath });
  const metaFile = createCompactJsonExportFile(
    'manifest',
    `${modelPath}.structure.json`,
    product.playableMeta,
  );
  const finalGltf = await compressGltfWithMeshopt(compiled);
  const content = glbBundleContent(
    modelPath,
    {
      document: withLookExtras(withCameraExtras(finalGltf.document, camera), look),
      binary: finalGltf.binary,
    },
    [metaFile],
  );
  const build = {
    ...identity,
    productHash: content.files[0].digest() as Sha256Digest,
  };
  const bundle = createExportBundle(
    adapted,
    build,
    [],
    content,
    analyzeProjectAnimationCapabilities(adapted, adapted.formatProfile.id),
  );
  assertExportBundleMatchesPreset('glb', bundle);
  return bundle;
};

const indexStructureTextures = (document: ProjectDocument) => {
  const buckets = new Map<string, Map<string, [TextureAsset, ...TextureAsset[]]>>();
  for (const texture of Object.values(document.textures)) {
    const { bucket, key } = texture.source;
    let entries = buckets.get(bucket);
    if (!entries) {
      entries = new Map();
      buckets.set(bucket, entries);
    }
    const group = entries.get(key);
    if (group) group.push(texture);
    else entries.set(key, [texture]);
  }
  return buckets;
};

const structureBlobResolver = (document: ProjectDocument): BlobResolver => {
  const buckets = indexStructureTextures(document);
  // Resolve only after document validation. Aliases must encode the same PNG.
  const shared = new Map<TextureAsset, Uint8Array>();
  return async ({ bucket, key }) => {
    const group = buckets.get(bucket)?.get(key);
    if (!group) return null;
    const first = group[0];
    const cached = shared.get(first);
    if (cached) return { bytes: cached, contentType: 'image/png' };
    const bytes = canonicalTextureBytes(document, first);
    for (let index = 1; index < group.length; index++) {
      const alias = group[index]!;
      const other = canonicalTextureBytes(document, alias);
      if (bytes.length !== other.length || bytes.some((byte, offset) => byte !== other[offset])) {
        throw new Error(
          `Conflicting structure textures "${first.id}" and "${alias.id}" at ${bucket}/${key}.`,
        );
      }
    }
    if (group.length > 1) shared.set(first, bytes);
    return { bytes, contentType: 'image/png' };
  };
};

export async function exportStructureGltfResolved(
  input: StructureProduct | ProjectDocument,
  modelPath: string,
  source: StructureBuildSource,
  options: StructureGltfOptions = {},
): Promise<ExportBundle> {
  const identity = captureStructureIdentity(source);
  if (isStructureProduct(input)) {
    return exportBakedStructureBundle(input, modelPath, identity, options);
  }
  const snapshot = snapshotExportData(
    input,
    'structure.document',
    'Structure document snapshot failed.',
  );
  for (const node of Object.values(snapshot.scene.nodes)) {
    if (node.kind === 'bone') sealCanonicalBoneFrame(node);
  }
  const adapted = adaptProjectForExport(snapshot, { target: 'glb', modelPath });
  const build = {
    ...identity,
    productHash: sha256Digest(canonicalJsonString(snapshot)) as Sha256Digest,
  };
  return exportGltfResolved(adapted, build, {
    includeLods: options.includeLods,
    camera: options.camera,
    look: options.look,
    resolveBlob: structureBlobResolver(snapshot),
  });
}
