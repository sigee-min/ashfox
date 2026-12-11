import { vfxExportWarnings, type DirectoryFile } from '@ashfox/engine-core';
import { checkSnapshot, makeTransientSnapshot } from '../bundle/compile';
import {
  BuildFailure,
  type Artifact,
  type MetadataByKind,
  type FailureDiagnostic,
} from '../bundle/contract';
import type { DeliveryTarget } from '../bundle/delivery/contract';
import {
  PRODUCT_DELIVERY_REGISTRY,
  deliverAuditedTarget,
  prepareProductDelivery,
} from '../bundle/delivery/registry';

export const runBuildVfxTask = async (task: {
  readonly configuration: string;
  readonly files: readonly DirectoryFile[];
  readonly targets: readonly DeliveryTarget[];
}): Promise<{
  readonly kind: 'build-entry';
  readonly productKind: 'vfx';
  readonly metadata: MetadataByKind['vfx'];
  readonly warnings: readonly FailureDiagnostic[];
  readonly targets: readonly { readonly targetName: string; readonly files: readonly Artifact[] }[];
}> => {
  const checked = checkSnapshot(makeTransientSnapshot(task.configuration, task.files));
  const product = checked.products[0];
  if (product?.kind !== 'vfx') throw new BuildFailure('export.kind', 'Expected vfx');
  const firstTargetName = task.targets[0]?.name ?? product.entry.entryName;
  const audited = prepareProductDelivery(product, firstTargetName);
  const delivered = await Promise.all(
    task.targets.map(async (target) => ({
      targetName: target.name,
      result: await deliverAuditedTarget(audited, target, {
        buildKey: '',
      }),
    })),
  );
  return {
    kind: 'build-entry',
    productKind: 'vfx',
    metadata: PRODUCT_DELIVERY_REGISTRY.vfx.buildMetadata(product),
    warnings: [...vfxExportWarnings(product), ...delivered.flatMap((d) => d.result.warnings)],
    targets: delivered.map((d) => ({ targetName: d.targetName, files: d.result.files })),
  };
};
