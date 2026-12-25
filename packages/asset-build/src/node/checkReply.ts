import { collectModelCueTarget, vfxExportWarnings } from '@ashfox/engine-core/exports/nonWorld';
import type { NonWorldCompiledProduct } from '../bundle/delivery/contract';
import type { NonWorldWorkerTaskResult } from './workerCore';

export const projectCheckReply = (
  product: NonWorldCompiledProduct,
): Extract<NonWorldWorkerTaskResult, { readonly kind: 'check-entry' }> => {
  return {
    kind: 'check-entry',
    productKind: product.kind,
    entry: product.entry,
    ...(product.kind === 'structure' ? { audit: product.structure.audit } : {}),
    ...(product.kind === 'vfx' ? { warnings: vfxExportWarnings(product) } : {}),
    ...(product.kind === 'model'
      ? {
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
