import type { ProjectAnimationCapabilityReport } from '../../../animation/capability/types';
import type { ExportAdaptedDocument } from '../../adapter';
import type { AssetBuildIdentity } from '../../../project/asset';
import type { InvariantFinding } from '../../../validation/contract';
import { createCompactJsonExportFile } from '../../json';
import { createExportBundle } from '../../pipeline/bundle';
import type { BinaryExportFile, ExportBundle, ExportFile } from '../../contract';
import type { BakedCrowdBat } from './animation/crowdBat';
import type { BoundGltf } from './build';
import { encodeOwnedGlb } from '../../owned';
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

type GlbBundleContent = Pick<ExportBundle, 'target' | 'rootPath' | 'entrypoints'> &
  Pick<BoundGltf, 'imageBindings' | 'materialByTextureId'> & {
    readonly files: readonly [ReturnType<typeof encodeOwnedGlb>, ...ExportFile[]];
  };

export const glbBundleContent = (
  modelPath: string,
  compiled: BoundGltf,
  sidecars: readonly ExportFile[],
): GlbBundleContent => {
  const { target, artifact } = exportTargetDescriptorForPreset('glb');
  const modelFile = encodeOwnedGlb(
    {
      role: artifact.primaryRole,
      path: modelPath + artifact.primarySuffix,
      contentType: artifact.primaryContentType,
    },
    compiled,
  );
  return {
    target,
    imageBindings: compiled.imageBindings,
    materialByTextureId: compiled.materialByTextureId,
    rootPath: artifact.rootPath,
    entrypoints: [modelFile.path],
    files: [modelFile, ...sidecars],
  };
};

export const createGltfBundle = (
  document: ExportAdaptedDocument,
  build: AssetBuildIdentity,
  compiled: BoundGltf,
  findings: readonly InvariantFinding[],
  animationCapabilities: ProjectAnimationCapabilityReport,
  crowdBat?: BakedCrowdBat | null,
): ExportBundle => {
  assertValidatedExportTargetDocument(document, ['glb']);
  const descriptor = exportTargetDescriptorForPreset('glb');
  const profile = document.formatProfile;
  if (profile.id !== descriptor.target.id) {
    throw new Error('Project does not use the gltf.2 profile.');
  }
  const crowdFiles = buildCrowdBatFiles(profile.modelPath, crowdBat);

  return createExportBundle(
    document,
    build,
    findings,
    glbBundleContent(profile.modelPath, compiled, crowdFiles),
    animationCapabilities,
  );
};
