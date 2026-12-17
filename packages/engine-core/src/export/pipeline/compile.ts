import type { AssetProject } from '../../project/asset';
import { readExportAdapterInput, type ExportAdapterInput } from '../../project/exportInput';
import type { ProductionReadinessReport } from '../../readiness/contract';
import { evaluateProductionReadiness } from '../../readiness/evaluate';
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
import { assertExportBundleMatchesPreset, exportCompatibilityFor } from '../compatibility';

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
