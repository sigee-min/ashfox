import { collectModelCueTarget, vfxExportWarnings } from '@ashfox/engine-core/exports/nonWorld';
import type { CompiledProduct } from '../bundle/delivery/registry';
import type { EntryWorkerTaskResult } from './workerCore';

export const projectCheckReply = (
  product: CompiledProduct,
): Extract<EntryWorkerTaskResult, { readonly kind: 'check-entry' }> => {
  return {
    kind: 'check-entry',
    productKind: product.kind,
    entry: product.entry,
    ...(product.kind === 'structure' ? { audit: product.structure.audit } : {}),
    ...(product.kind === 'vfx' ? { warnings: vfxExportWarnings(product) } : {}),
    ...(product.kind === 'model'
      ? {
          pkgInterfaces: product.workspace.lock.packages.map((p) => ({
            name: p.name,
            interfaceHash: p.interfaceHash,
          })),
          cueSummary: collectModelCueTarget(
            product.entry.entryName,
            product.sourcePath,
            product.model,
            product.hooks,
            product.telemetry?.anchors?.map((a) => a.id),
          ),
        }
      : {}),
  };
};
