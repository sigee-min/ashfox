import type { AssetProject } from '../../project/asset';
import { adaptProjectForExport, type ExportAdaptedDocument } from '../adapter';
import type { ExportAdapterInput } from '../../project/exportInput';
import { exportMinecraftBedrock } from '../targets/bedrock/exporter';
import { exportGeckoLib5 } from '../targets/geckolib5/exporter';
import { exportGltfResolved } from '../targets/gltf/exporter';
import type { GltfResolvedExportOptions } from '../targets/gltf/material/textures';
import { exportMinecraftJavaBlock } from '../targets/javaBlock/pack';
import type { ExportBundle } from '../contract';
import { openedDocumentDigest } from '../../commands/workspace/open';
import { canonicalJsonString } from '../../canonicalJson';
import { sha256Digest } from '../../provenance/digest';
import { isFullyFrozen } from '../../immutable';
import { assertExportBundleMatchesPreset, exportPresetForProfile } from '../compatibility/target';

const compileMinecraftProjectBundle = (
  document: ExportAdaptedDocument,
  build: AssetProject['build'],
): ExportBundle => {
  switch (document.formatProfile.id) {
    case 'minecraft.java_block':
      return exportMinecraftJavaBlock(document, build);
    case 'minecraft.bedrock':
      return exportMinecraftBedrock(document, build);
    case 'minecraft.java.geckolib5':
      return exportGeckoLib5(document, build);
    default:
      throw new Error(
        `Unsupported export target "${String((document.formatProfile as { id?: string }).id)}".`,
      );
  }
};

export async function compileProjectBundleResolved(
  project: AssetProject,
  adapter: ExportAdapterInput,
  options: GltfResolvedExportOptions,
): Promise<ExportBundle> {
  if (arguments.length !== 3)
    throw new TypeError(
      'compileProjectBundleResolved expects an AssetProject, adapter input, and options.',
    );
  const digest = openedDocumentDigest(project);
  if (digest === undefined) throw new TypeError('Asset export requires an opened project.');
  const { document, build } = project;
  if (!isFullyFrozen(document) && sha256Digest(canonicalJsonString(document)) !== digest)
    throw new TypeError('Asset project workspace, entry, and document do not agree.');
  const adapted = adaptProjectForExport(document, adapter);
  const requestedPreset = exportPresetForProfile(adapted.formatProfile);
  const bundle =
    adapted.formatProfile.id === 'gltf.2'
      ? await exportGltfResolved(adapted, build, options)
      : compileMinecraftProjectBundle(adapted, build);
  assertExportBundleMatchesPreset(requestedPreset, bundle);
  return bundle;
}
