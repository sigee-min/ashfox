import { compareText } from '@ashfox/internal-contracts';
import { canonicalJsonString } from '../canonicalJson';
import { openedDocumentDigest } from '../commands/workspace/open';
import { isFullyFrozen } from '../immutable';
import type {
  MinecraftBedrockExportProfile,
  MinecraftJavaGeckoLib5ExportProfile,
} from '../model/exportFormat';
import type { AssetBuildIdentity, AssetProject } from '../project/asset';
import { readExportAdapterInput, type ExportAdapterInput } from '../project/exportInput';
import { sha256Digest } from '../provenance/digest';
import type { ProductionReadinessReport } from '../readiness/contract';
import { evaluateProductionReadiness } from '../readiness/evaluate';
import {
  createCompactJsonExportFile,
  createCompactJsonPrimaryExportFile,
  createExportBundle,
  createTextureCopy,
} from './bundle';
import type { ExportBundle } from './contract';
import { buildMinecraftActorAnimation } from './minecraft/compile';
import { buildMinecraftGeometry } from './minecraft/geometry';
import type { MinecraftAnimationCompileOptions } from './minecraft/types';
import {
  assertExportBundleMatchesPreset,
  exportCompatibilityFor,
  exportPresetForProfile,
  exportTargetDescriptorForPreset,
} from './targetPlan';
import {
  assertValidatedExportTargetDocument,
  validateExportTarget,
  type ValidatedExportTarget,
} from './targetValidate';
import { exportGltfResolved } from './targets/gltf/exporter';
import type { GltfResolvedExportOptions } from './targets/gltf/material/textures';
import {
  buildMinecraftJavaBlockState,
  buildMinecraftJavaModel,
  buildMinecraftJavaPackMetadata,
} from './targets/javaBlock/exporter';

class ProductionExportError extends Error {
  readonly code = 'export.production_not_ready' as const;

  constructor(readonly report: ProductionReadinessReport) {
    const finding = report.firstBlockingFinding;
    super(
      finding
        ? `Project is not production ready: ${finding.code} at ${finding.path}.`
        : 'Project is not production ready.',
    );
    this.name = 'ProductionExportError';
  }
}

type ActorProfile = MinecraftBedrockExportProfile | MinecraftJavaGeckoLib5ExportProfile;

const buildActorBundle = (
  validation: Readonly<ValidatedExportTarget<ActorProfile['id']>>,
  build: AssetBuildIdentity,
  dialect: MinecraftAnimationCompileOptions['dialect'],
  textureLayout: 'bedrock' | 'java',
  alwaysEmitAnimation: boolean,
  geometryPath: string,
  animationPath: string,
): ExportBundle => {
  const { document, profile, findings, animationCapabilities } = validation;
  const preset = exportPresetForProfile(profile);
  const descriptor = exportTargetDescriptorForPreset(preset);
  assertValidatedExportTargetDocument(document, preset);
  const geometry = buildMinecraftGeometry(document, {
    formatVersion: profile.geometryFormatVersion,
    identifier: profile.geometryIdentifier,
    ...(profile.visibleBounds ? { visibleBounds: profile.visibleBounds } : {}),
  });
  const entryFiles = [
    createCompactJsonPrimaryExportFile(descriptor.artifact, geometryPath, geometry),
  ];
  const textureFiles = Object.values(document.textures)
    .sort((left, right) => compareText(left.id, right.id))
    .map((texture) => createTextureCopy(document, texture, textureLayout));
  if (alwaysEmitAnimation || Object.keys(document.animations).length > 0) {
    const animations = buildMinecraftActorAnimation(document, {
      formatVersion: profile.animationFormatVersion,
      dialect,
    });
    entryFiles.push(createCompactJsonExportFile('animation', animationPath, animations));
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

const exportMinecraftBedrock = (
  document: AssetProject['document'],
  adapter: ExportAdapterInput,
  build: AssetBuildIdentity,
): ExportBundle => {
  const { artifact, target } = exportTargetDescriptorForPreset('bedrock');
  const { validation } = validateExportTarget(document, adapter, {
    profileId: target.id,
    errorMessage: 'Minecraft Bedrock export validation failed.',
  });
  const { profile } = validation;
  return buildActorBundle(
    validation,
    build,
    'bedrock',
    'bedrock',
    false,
    `models/${profile.geometryKind}/${profile.modelPath}${artifact.primarySuffix}`,
    `animations/${profile.animationPath}.animation.json`,
  );
};

const exportGeckoLib5 = (
  document: AssetProject['document'],
  adapter: ExportAdapterInput,
  build: AssetBuildIdentity,
): ExportBundle => {
  const { artifact, target } = exportTargetDescriptorForPreset('geckolib5');
  const { validation } = validateExportTarget(document, adapter, {
    profileId: target.id,
    errorMessage: 'GeckoLib 5 export validation failed.',
  });
  const { profile } = validation;
  return buildActorBundle(
    validation,
    build,
    'geckolib5',
    'java',
    true,
    `assets/${profile.namespace}/geckolib/models/${profile.assetKind}/${profile.modelPath}${artifact.primarySuffix}`,
    `assets/${profile.namespace}/geckolib/animations/${profile.assetKind}/${profile.animationPath}.animation.json`,
  );
};

const exportMinecraftJavaBlock = (
  document: AssetProject['document'],
  adapter: ExportAdapterInput,
  build: AssetBuildIdentity,
): ExportBundle => {
  const descriptor = exportTargetDescriptorForPreset('java_block');
  const { validation } = validateExportTarget(document, adapter, {
    profileId: descriptor.target.id,
    errorMessage: 'Minecraft Java export validation failed.',
  });
  const { document: validatedDocument, profile } = validation;
  const packMetadataPath = 'pack.mcmeta';
  const modelPath = `assets/${profile.namespace}/models/block/${profile.modelPath}${descriptor.artifact.primarySuffix}`;
  const blockstatePath = `assets/${profile.namespace}/blockstates/${profile.modelPath}.json`;
  const itemDefinitionPath = `assets/${profile.namespace}/items/${profile.modelPath}.json`;
  const textureFiles = Object.values(validatedDocument.textures)
    .sort((left, right) => compareText(left.id, right.id))
    .map((texture) => createTextureCopy(validatedDocument, texture, 'java'));
  return createExportBundle(
    validatedDocument,
    build,
    validation.findings,
    {
      target: descriptor.target,
      rootPath: descriptor.artifact.rootPath,
      entrypoints: [packMetadataPath, blockstatePath, modelPath, itemDefinitionPath],
      files: [
        createCompactJsonExportFile(
          'manifest',
          packMetadataPath,
          buildMinecraftJavaPackMetadata(validatedDocument),
        ),
        createCompactJsonExportFile(
          'blockstate',
          blockstatePath,
          buildMinecraftJavaBlockState(validatedDocument),
        ),
        createCompactJsonPrimaryExportFile(
          descriptor.artifact,
          modelPath,
          buildMinecraftJavaModel(validatedDocument),
        ),
        createCompactJsonExportFile('manifest', itemDefinitionPath, {
          model: {
            type: 'minecraft:model',
            model: `${profile.namespace}:block/${profile.modelPath}`,
          },
        }),
        ...textureFiles,
      ],
    },
    validation.animationCapabilities,
  );
};

export async function compileProjectBundleResolved(
  project: AssetProject,
  adapter: ExportAdapterInput,
  options: GltfResolvedExportOptions,
): Promise<ExportBundle> {
  if (arguments.length !== 3) {
    throw new TypeError(
      'compileProjectBundleResolved expects an AssetProject, adapter input, and options.',
    );
  }
  const digest = openedDocumentDigest(project);
  if (digest === undefined) throw new TypeError('Asset export requires an opened project.');
  const { document, build } = project;
  if (!isFullyFrozen(document) && sha256Digest(canonicalJsonString(document)) !== digest) {
    throw new TypeError('Asset project workspace, entry, and document do not agree.');
  }
  const input = readExportAdapterInput(adapter);
  const bundle = await {
    glb: exportGltfResolved,
    bedrock: exportMinecraftBedrock,
    java_block: exportMinecraftJavaBlock,
    geckolib5: exportGeckoLib5,
  }[input.target](document, input, build, options);
  assertExportBundleMatchesPreset(input.target, bundle);
  return bundle;
}

export const exportProductionProjectResolved = async (
  project: AssetProject,
  adapter: ExportAdapterInput,
  options: GltfResolvedExportOptions,
): Promise<ExportBundle> => {
  const report = evaluateProductionReadiness(project.document, {
    requireIdle: exportCompatibilityFor(adapter.target)?.animationSupport === 'actor',
  });
  if (!report.mechanicallyReady) throw new ProductionExportError(report);
  return compileProjectBundleResolved(project, adapter, options);
};
