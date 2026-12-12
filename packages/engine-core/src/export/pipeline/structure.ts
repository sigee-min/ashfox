import type { ResolvedCamera } from '../../../../../library/sdk/spec/camera';
import type { ResolvedLook } from '../../../../../library/sdk/spec/look';
import { withCameraExtras } from '../targets/gltf/cameraExtras';
import { withLookExtras } from '../targets/gltf/lookExtras';
import { analyzeProjectAnimationCapabilities } from '../../animation/capability/project';
import type { StructureProduct } from '../../compiler/structure/contract';
import { encodeCanonicalPng } from '../../textures/textureRecipe/png';
import { rasterizeTexture } from '../../textures/textureRecipe/raster';
import { sealCanonicalBoneFrame, type ProjectDocument } from '../../model';
import { createProjectDocument } from '../../project/create';
import { canonicalJsonString } from '../../canonicalJson';
import { sha256ByteDigest, sha256Digest } from '../../provenance/digest';
import { ASHFOX_WORKSPACE_COMPILER_FINGERPRINT, type Sha256Digest } from '../../project/workspace';
import { computeEntryBuildKey } from '../../project/workspace/hash';
import type { AssetBuildIdentity } from '../../project/asset';
import { adaptProjectForExport } from '../adapter';
import type { BinaryExportFile, ExportBundle } from '../contract';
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
  const { compiled } = buildStructureGltf(product, {
    includeLods: options.includeLods,
  });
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

const structureBuildIdentity = (
  source: StructureBuildSource,
  productHash: Sha256Digest,
): AssetBuildIdentity => {
  if (!/^sha256:[0-9a-f]{64}$/u.test(source.closureHash)) {
    throw new Error(`Structure closureHash must be a sha256 digest: ${source.closureHash}`);
  }
  return {
    packageName: source.packageName,
    entryName: source.entryName,
    path: source.path,
    workspaceHash: source.closureHash,
    closureHash: source.closureHash,
    buildKey: computeEntryBuildKey(source.closureHash),
    compilerFingerprint: ASHFOX_WORKSPACE_COMPILER_FINGERPRINT,
    productHash,
  };
};

const exportBakedStructureBundle = async (
  product: StructureProduct,
  modelPath: string,
  source: StructureBuildSource,
  options: StructureGltfOptions,
): Promise<ExportBundle> => {
  const { compiled, textures } = buildStructureGltf(product, {
    includeLods: options.includeLods,
  });
  const finalGltf = await compressGltfWithMeshopt(compiled);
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
  const glbPath = `${modelPath}.glb`;
  const glbBytes = buildGlb(
    withLookExtras(withCameraExtras(finalGltf.document, options.camera), options.look),
    finalGltf.binary,
  );
  const build = structureBuildIdentity(source, sha256ByteDigest(glbBytes) as Sha256Digest);
  const glbFile: BinaryExportFile = {
    kind: 'binary',
    role: 'model',
    path: glbPath,
    contentType: 'model/gltf-binary',
    data: glbBytes,
  };
  const metaFile = createCompactJsonExportFile(
    'manifest',
    `${modelPath}.structure.json`,
    product.playableMeta,
  );
  return createExportBundle(
    adapted,
    build,
    [],
    {
      target: { id: 'gltf.2', version: '2.0' },
      rootPath: 'gltf',
      entrypoints: [glbPath],
      files: [glbFile, metaFile],
    },
    analyzeProjectAnimationCapabilities(adapted, adapted.formatProfile.id),
  );
};

export async function exportStructureGltfResolved(
  input: StructureProduct | ProjectDocument,
  modelPath: string,
  source: StructureBuildSource,
  options: StructureGltfOptions = {},
): Promise<ExportBundle> {
  if (isStructureProduct(input)) {
    return exportBakedStructureBundle(input, modelPath, source, options);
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
  const build = structureBuildIdentity(
    source,
    sha256Digest(canonicalJsonString(snapshot)) as Sha256Digest,
  );
  const textures = new Map(Object.values(snapshot.textures).map((t) => [t.source.key, t]));
  return exportGltfResolved(adapted, build, {
    includeLods: options.includeLods,
    camera: options.camera,
    look: options.look,
    resolveBlob: async (ref) => {
      const texture = textures.get(ref.key);
      return texture
        ? {
            bytes: encodeCanonicalPng(rasterizeTexture(snapshot, texture)),
            contentType: 'image/png',
          }
        : null;
    },
  });
}
