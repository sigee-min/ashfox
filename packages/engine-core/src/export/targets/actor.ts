import { compareText } from '@ashfox/internal-contracts';
import type {
  MinecraftBedrockExportProfile,
  MinecraftJavaGeckoLib5ExportProfile,
} from '../../model/exportFormat';
import type { AssetBuildIdentity } from '../../project/asset';
import { exportPresetForProfile, exportTargetDescriptorForPreset } from '../compatibility/target';
import type { ExportBundle } from '../contract';
import { createCompactJsonExportFile, createCompactJsonPrimaryExportFile } from '../json';
import { buildMinecraftActorAnimation } from '../minecraft/compile';
import { buildMinecraftGeometry } from '../minecraft/geometry';
import { createTextureCopy } from '../minecraft/texture';
import type { MinecraftAnimationCompileOptions } from '../minecraft/types';
import { createExportBundle } from '../pipeline/bundle';
import {
  assertValidatedExportTargetDocument,
  type validateExportTarget,
} from '../pipeline/validate';

type ActorProfile = MinecraftBedrockExportProfile | MinecraftJavaGeckoLib5ExportProfile;

interface ActorPolicy {
  readonly dialect: MinecraftAnimationCompileOptions['dialect'];
  readonly textureLayout: NonNullable<Parameters<typeof createTextureCopy>[2]>;
  readonly animationEmission: 'always' | 'when-present';
  readonly paths: {
    readonly geometry: string;
    readonly animation: string;
  };
}

export const buildMinecraftActorBundle = (
  validation: Readonly<ReturnType<typeof validateExportTarget<ActorProfile['id']>>>,
  build: AssetBuildIdentity,
  policy: ActorPolicy,
): ExportBundle => {
  const { document, profile, findings, animationCapabilities } = validation;
  const preset = exportPresetForProfile(profile);
  const descriptor = exportTargetDescriptorForPreset(preset);
  assertValidatedExportTargetDocument(document, preset);
  const { paths } = policy;
  const geometry = buildMinecraftGeometry(document, {
    formatVersion: profile.geometryFormatVersion,
    identifier: profile.geometryIdentifier,
    ...(profile.visibleBounds ? { visibleBounds: profile.visibleBounds } : {}),
  });
  const entryFiles = [
    createCompactJsonPrimaryExportFile(descriptor.artifact, paths.geometry, geometry),
  ];
  const textureFiles = Object.values(document.textures)
    .sort((left, right) => compareText(left.id, right.id))
    .map((texture) => createTextureCopy(document, texture, policy.textureLayout));

  if (policy.animationEmission === 'always' || Object.keys(document.animations).length > 0) {
    const animations = buildMinecraftActorAnimation(document, {
      formatVersion: profile.animationFormatVersion,
      dialect: policy.dialect,
    });
    entryFiles.push(createCompactJsonExportFile('animation', paths.animation, animations));
  }

  return createExportBundle(
    document,
    build,
    findings,
    {
      target: descriptor.target,
      rootPath: descriptor.artifact.rootPath,
      entrypoints: entryFiles.map((file) => file.path),
      files: [...entryFiles, ...textureFiles],
    },
    animationCapabilities,
  );
};
