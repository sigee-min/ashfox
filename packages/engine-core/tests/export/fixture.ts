import { openAssetProject } from '../../src';
import type { BinaryExportFile, ExportBundle } from '../../src/export/contract';
import type { AssetProject } from '../../src/project/asset';
import { VALID_ASSET_SOURCE, validAssetWorkspace } from '../program/asset/fixture';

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
