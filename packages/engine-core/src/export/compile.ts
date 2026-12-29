import { compareText } from '@ashfox/internal-contracts';
import { canonicalJsonString } from '../canonicalJson';
import { openedModel } from '../commands/workspace/open';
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
import { createCompactJsonExportFile, createExportBundle, createTextureCopy } from './bundle';
import type { ExportBundle } from './contract';
import { buildMinecraftActorAnimation } from './minecraft/compile';
import { buildMinecraftGeometry } from './minecraft/geometry';
import {
  assertExportBundleMatchesPreset,
  exportCompatibilityFor,
  exportTargetDescriptorForPreset,
} from './targetPlan';
import { assertValidatedExportTargetDocument, validateExportTarget } from './targetValidate';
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
        ? `Project is not production ready: ${finding.code} at ${finding.path}. ${finding.message}`
        : 'Project is not production ready.',
    );
    this.name = 'ProductionExportError';
  }
}

const orderedTextureCopies = (
  document: Parameters<typeof createTextureCopy>[0],
  layout: 'bedrock' | 'java',
) =>
  Object.values(document.textures)
    .sort((left, right) => compareText(left.id, right.id))
    .map((texture) => createTextureCopy(document, texture, layout));

const exportMinecraftActor = (
  preset: 'bedrock' | 'geckolib5',
  document: AssetProject['document'],
  adapter: ExportAdapterInput,
  build: AssetBuildIdentity,
): ExportBundle => {
  const { artifact, target } = exportTargetDescriptorForPreset(preset);
  const isBedrock = preset === 'bedrock';
  const { validation } = validateExportTarget(document, adapter, {
    profileId: target.id,
    errorMessage: isBedrock
      ? 'Minecraft Bedrock export validation failed.'
      : 'GeckoLib 5 export validation failed.',
  });
  const { document: doc, findings, animationCapabilities } = validation;
  const profile = validation.profile as
    MinecraftBedrockExportProfile | MinecraftJavaGeckoLib5ExportProfile;
  assertValidatedExportTargetDocument(doc, preset);
  const geometryPath =
    profile.id === 'minecraft.bedrock'
      ? `models/${profile.geometryKind}/${profile.modelPath}${artifact.primarySuffix}`
      : `assets/${profile.namespace}/geckolib/models/${profile.assetKind}/${profile.modelPath}${artifact.primarySuffix}`;
  const animationPath =
    profile.id === 'minecraft.bedrock'
      ? `animations/${profile.animationPath}.animation.json`
      : `assets/${profile.namespace}/geckolib/animations/${profile.assetKind}/${profile.animationPath}.animation.json`;
  const geometry = buildMinecraftGeometry(doc, {
    formatVersion: profile.geometryFormatVersion,
    identifier: profile.geometryIdentifier,
    ...(profile.visibleBounds ? { visibleBounds: profile.visibleBounds } : {}),
  });
  const entryFiles = [
    createCompactJsonExportFile(
      artifact.primaryRole,
      geometryPath,
      geometry,
      artifact.primaryContentType,
    ),
  ];
  if (!isBedrock || Object.keys(doc.animations).length > 0) {
    entryFiles.push(
      createCompactJsonExportFile(
        'animation',
        animationPath,
        buildMinecraftActorAnimation(doc, {
          formatVersion: profile.animationFormatVersion,
          dialect: preset,
        }),
      ),
    );
  }
  return createExportBundle(
    doc,
    build,
    findings,
    {
      target,
      rootPath: artifact.rootPath,
      entrypoints: entryFiles.map((file) => file.path),
      files: [...entryFiles, ...orderedTextureCopies(doc, isBedrock ? 'bedrock' : 'java')],
    },
    animationCapabilities,
  );
};

const exportMinecraftJavaBlock = (
  document: AssetProject['document'],
  adapter: ExportAdapterInput,
  build: AssetBuildIdentity,
): ExportBundle => {
  const { artifact, target } = exportTargetDescriptorForPreset('java_block');
  const { validation } = validateExportTarget(document, adapter, {
    profileId: target.id,
    errorMessage: 'Minecraft Java export validation failed.',
  });
  const { document: validatedDocument, profile } = validation;
  const packMetadataPath = 'pack.mcmeta';
  const modelPath = `assets/${profile.namespace}/models/block/${profile.modelPath}${artifact.primarySuffix}`;
  const blockstatePath = `assets/${profile.namespace}/blockstates/${profile.modelPath}.json`;
  const itemDefinitionPath = `assets/${profile.namespace}/items/${profile.modelPath}.json`;
  return createExportBundle(
    validatedDocument,
    build,
    validation.findings,
    {
      target,
      rootPath: artifact.rootPath,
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
        createCompactJsonExportFile(
          artifact.primaryRole,
          modelPath,
          buildMinecraftJavaModel(validatedDocument),
          artifact.primaryContentType,
        ),
        createCompactJsonExportFile('manifest', itemDefinitionPath, {
          model: {
            type: 'minecraft:model',
            model: `${profile.namespace}:block/${profile.modelPath}`,
          },
        }),
        ...orderedTextureCopies(validatedDocument, 'java'),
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
  const opened = openedModel(project);
  if (opened === undefined) throw new TypeError('Asset export requires an opened project.');
  const { document, build } = project;
  if (!isFullyFrozen(document) && sha256Digest(canonicalJsonString(document)) !== opened.digest) {
    throw new TypeError('Asset project workspace, entry, and document do not agree.');
  }
  const input = readExportAdapterInput(adapter);
  const bundle =
    input.target === 'glb'
      ? await exportGltfResolved(document, input, build, options, opened.budget)
      : input.target === 'java_block'
        ? exportMinecraftJavaBlock(document, input, build)
        : exportMinecraftActor(input.target, document, input, build);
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
