import type { ExportAdaptedDocument } from '../../adapter';
import type { AssetBuildIdentity } from '../../../project/asset';
import type { InvariantFinding } from '../../../validation/contract';
import { createCompactJsonExportFile } from '../../json';
import { createExportBundle } from '../../pipeline/bundle';
import type { BinaryExportFile, ExportBundle, ExportFile } from '../../contract';
import type { BakedCrowdBat } from './animation/crowdBat';
import type { CompiledGltf } from './build';
import { buildGlb } from './mesh/glb';
import { exportTargetDescriptorForPreset } from '../../compatibility';
import { assertValidatedExportTargetDocument } from '../../pipeline/validate';

const buildCrowdBatFiles = (
  modelPath: string,
  crowdBat?: BakedCrowdBat | null,
): readonly ExportFile[] =>
  crowdBat
    ? [
        {
          kind: 'binary',
          role: 'buffer',
          path: `${modelPath}.bat.bin`,
          contentType: 'application/octet-stream',
          data: crowdBat.binary,
        } satisfies BinaryExportFile,
        createCompactJsonExportFile('animation', `${modelPath}.bat.json`, crowdBat.metadata),
      ]
    : [];

export const createGltfBundle = (
  document: ExportAdaptedDocument,
  build: AssetBuildIdentity,
  compiled: CompiledGltf,
  findings: readonly InvariantFinding[],
  crowdBat?: BakedCrowdBat | null,
): ExportBundle => {
  assertValidatedExportTargetDocument(document, ['glb', 'gltf']);
  const profile = document.formatProfile;
  if (profile.id !== 'gltf.2') {
    throw new Error('Project does not use the gltf.2 profile.');
  }
  const modelPath = `${profile.modelPath}.${profile.container}`;
  const binaryPath = `${profile.modelPath}.bin`;
  const modelFile =
    profile.container === 'gltf'
      ? createCompactJsonExportFile('model', modelPath, compiled.document, 'model/gltf+json')
      : ({
          kind: 'binary',
          role: 'model',
          path: modelPath,
          contentType: 'model/gltf-binary',
          data: buildGlb(compiled.document, compiled.binary),
        } satisfies BinaryExportFile);
  const binaryFiles: BinaryExportFile[] =
    profile.container === 'gltf' && compiled.binary.byteLength > 0
      ? [
          {
            kind: 'binary',
            role: 'buffer',
            path: binaryPath,
            contentType: 'application/octet-stream',
            data: compiled.binary,
          },
        ]
      : [];

  const crowdFiles = buildCrowdBatFiles(profile.modelPath, crowdBat);

  return createExportBundle(document, build, findings, {
    target: exportTargetDescriptorForPreset(profile.container).target,
    rootPath: 'gltf',
    entrypoints: [modelPath],
    files: [modelFile, ...binaryFiles, ...compiled.textureFiles, ...crowdFiles],
  });
};
