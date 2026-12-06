import { exportCompatibilityFor } from '../compatibility/queries';
import type { AssetProject } from '../../project/asset';
import type { ExportAdapterInput } from '../../project/exportInput';
import type { ProductionReadinessReport } from '../../readiness/contract';
import { evaluateProductionReadiness } from '../../readiness/evaluate';
import type { GltfResolvedExportOptions } from '../targets/gltf/material/textures';
import type { ExportBundle } from '../contract';
import { compileProjectBundleResolved } from './compile';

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

const assertProductionReady = (project: AssetProject, adapter: ExportAdapterInput): void => {
  const report = evaluateProductionReadiness(project.document, {
    requireIdle: exportCompatibilityFor(adapter.target)?.animationSupport === 'actor',
  });
  if (!report.mechanicallyReady) {
    throw new ProductionExportError(report);
  }
};

export const exportProductionProjectResolved = async (
  project: AssetProject,
  adapter: ExportAdapterInput,
  options: GltfResolvedExportOptions,
): Promise<ExportBundle> => {
  assertProductionReady(project, adapter);
  return compileProjectBundleResolved(project, adapter, options);
};
