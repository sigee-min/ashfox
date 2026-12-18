import assert from 'node:assert/strict';
import { openAssetProject, readExportAdapterInput } from '../../src';
import type { BinaryExportFile, ExportBundle } from '../../src/export/contract';
import { exportGltfResolved } from '../../src/export/targets/gltf/exporter';
import { canonicalTextureBytes } from '../../src/export/bundle';
import type { ProjectDocument } from '../../src/model';
import type { AssetProject } from '../../src/project/asset';
import { VALID_ASSET_SOURCE, validAssetWorkspace } from '../program/asset/fixture';
export {
  assertValidGlb,
  parseGlbJson,
  SELF_CONTAINED_GLB_OPTIONS,
  validateGlbBytes,
  type GltfValidatorOptions,
  type GltfValidatorReport,
} from '../support/glb';

declare global {
  var __ashfoxEngineTestPromises: Promise<unknown>[] | undefined;
}

// Request a nonuniform raster explicitly. Clustered grain alone implies no PBR material.
export const PBR_ASSET_SOURCE = VALID_ASSET_SOURCE.replace(
  'fill = body;',
  'fill = body; roughness_variation = 0.08;',
);

/** Open the smallest complete asset authority used by export contract tests. */
export const exportProject = (source = VALID_ASSET_SOURCE, id = 'export-project'): AssetProject => {
  const opened = openAssetProject({
    workspace: validAssetWorkspace(source),
    entry: { packageName: 'wolf', entryName: 'wolf' },
    identity: {
      id,
      revision: 'revision-1',
      createdAt: '2026-01-01T00:00:00.000Z',
    },
  });
  if (!opened.ok) {
    throw new Error(opened.diagnostics[0]?.message ?? 'Export asset fixture failed to open.');
  }
  return opened.project;
};

export const binaryFiles = (bundle: ExportBundle): BinaryExportFile[] =>
  bundle.files.filter((file): file is BinaryExportFile => file.kind === 'binary');

export const resolveCanonicalTextures = (document: ProjectDocument) => {
  const textures = new Map(
    Object.values(document.textures).map((t) => [
      t.source.key,
      { bytes: canonicalTextureBytes(document, t), contentType: t.source.contentType },
    ]),
  );
  return async (blob: { readonly key: string }) => textures.get(blob.key) ?? null;
};

export const exportDocumentGlb = async (
  project: AssetProject,
  document: ProjectDocument,
  modelPath: string,
): Promise<Uint8Array> => {
  const bundle = await exportGltfResolved(
    document,
    readExportAdapterInput({ target: 'glb', modelPath }),
    project.build,
    { resolveBlob: resolveCanonicalTextures(document) },
  );
  const glbFile = bundle.files.find((f) => f.kind === 'binary' && f.path.endsWith('.glb'));
  assert.ok(glbFile?.kind === 'binary', `expected compiled GLB binary for ${modelPath}`);
  return glbFile.data;
};
