import type { StructureProduct } from '../../compiler/structure/contract';
import { encodeCanonicalPng } from '../../textures/textureRecipe/png';
import { rasterizeTexture } from '../../textures/textureRecipe/raster';
import { sealCanonicalBoneFrame, type ProjectDocument } from '../../model';
import { createProjectDocument } from '../../project/create';
import { sha256Digest } from '../../provenance/digest';
import type { AssetBuildIdentity } from '../../project/asset';
import { adaptProjectForExport } from '../adapter';
import type { BinaryExportFile, ExportBundle } from '../contract';
import { createCompactJsonExportFile } from '../json';
import { exportGltfResolved } from '../targets/gltf/exporter';
import { buildGlb } from '../targets/gltf/mesh/glb';
import { compressGltfWithMeshopt } from '../targets/gltf/mesh/meshopt';
import { buildStructureGltf } from '../targets/gltf/structure/structureGltf';
import { createExportBundle } from './bundle';
import { snapshotExportData } from './dataSnapshot';

export interface StructureGltfOptions {
  readonly encoding?: 'portable' | 'optimized';
  readonly includeLods?: boolean;
}

export const buildStructureGlbBytes = (
  product: StructureProduct,
  options: StructureGltfOptions = {},
): Uint8Array => {
  const encoding = options.encoding ?? 'optimized';
  const { compiled } = buildStructureGltf(product, {
    quantize: encoding !== 'portable',
    includeLods: options.includeLods,
  });
  return buildGlb(compiled.document, compiled.binary);
};

const isStructureProduct = (value: StructureProduct | ProjectDocument): value is StructureProduct =>
  'bakedMesh' in value && 'playableMeta' in value;

const structureBuildIdentity = (
  name: string,
  modelPath: string,
  buildKey: string,
): AssetBuildIdentity => {
  const digestHex = sha256Digest(`structure:${modelPath}:${buildKey}`).replace(/^sha256:/u, '');
  const digest = `sha256:${digestHex}` as const;
  return {
    packageName: 'structure',
    entryName: name,
    path: name,
    workspaceHash: digest,
    closureHash: digest,
    buildKey: digest,
    compilerFingerprint: buildKey,
    productHash: digest,
  };
};

const exportBakedStructureBundle = async (
  product: StructureProduct,
  modelPath: string,
  buildKey: string,
  encoding: 'portable' | 'optimized',
  includeLods?: boolean,
): Promise<ExportBundle> => {
  const { compiled, textures } = buildStructureGltf(product, {
    quantize: encoding !== 'portable',
    includeLods,
  });
  const finalGltf = encoding === 'portable' ? compiled : await compressGltfWithMeshopt(compiled);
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
  const build = structureBuildIdentity(snapshot.name, modelPath, buildKey);
  const glbPath = `${modelPath}.glb`;
  const glbFile: BinaryExportFile = {
    kind: 'binary',
    role: 'model',
    path: glbPath,
    contentType: 'model/gltf-binary',
    data: buildGlb(finalGltf.document, finalGltf.binary),
  };
  const metaFile = createCompactJsonExportFile(
    'manifest',
    `${modelPath}.structure.json`,
    product.playableMeta,
  );
  return createExportBundle(adapted, build, [], {
    target: { id: 'gltf.2', version: '2.0' },
    rootPath: 'gltf',
    entrypoints: [glbPath],
    files: [glbFile, metaFile],
  });
};

export async function exportStructureGltfResolved(
  input: StructureProduct | ProjectDocument,
  modelPath: string,
  buildKey: string,
  options: StructureGltfOptions = {},
): Promise<ExportBundle> {
  const encoding = options.encoding ?? 'optimized';
  if (isStructureProduct(input)) {
    return exportBakedStructureBundle(input, modelPath, buildKey, encoding, options.includeLods);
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
  const build = structureBuildIdentity(snapshot.name, modelPath, buildKey);
  const textures = new Map(Object.values(snapshot.textures).map((t) => [t.source.key, t]));
  return exportGltfResolved(adapted, build, {
    encoding,
    includeLods: options.includeLods,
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
