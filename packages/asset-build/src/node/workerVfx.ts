import { vfxExportWarnings, exportPreparedVfx } from '@ashfox/engine-core/exports/nonWorld';
import {
  projectCheckReply,
  type NonWorldWorkerTaskInput,
  type NonWorldWorkerTaskResult,
} from './workerCore';
import { compileChecked } from '../bundle/compileCore';
import {
  NON_WORLD_DELIVERY_REGISTRY,
  deliverNonWorldTarget,
  prepareNonWorldDelivery,
} from '../bundle/delivery/nonWorld';

const runBuildVfxTask = async (
  task: Extract<NonWorldWorkerTaskInput, { kind: 'build-vfx' }>,
): Promise<NonWorldWorkerTaskResult> => {
  const product = compileChecked(() => exportPreparedVfx(task.prepared));
  if (!task.targets.length) return projectCheckReply(product);
  const firstTargetName = task.targets[0]?.name ?? product.entry.entryName;
  const audited = prepareNonWorldDelivery(product, firstTargetName);
  const delivered = await Promise.all(
    task.targets.map(async (target) => ({
      targetName: target.name,
      result: await deliverNonWorldTarget(audited, target, {
        buildKey: '',
      }),
    })),
  );
  return {
    kind: 'build-entry',
    productKind: 'vfx',
    metadata: NON_WORLD_DELIVERY_REGISTRY.vfx.buildMetadata(product),
    warnings: [...vfxExportWarnings(product), ...delivered.flatMap((d) => d.result.warnings)],
    targets: delivered.map((d) => ({ targetName: d.targetName, files: d.result.files })),
  };
};

export const vfxBuild = { 'build-vfx': runBuildVfxTask };
