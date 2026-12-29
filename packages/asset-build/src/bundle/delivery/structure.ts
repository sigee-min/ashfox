import {
  exportStructureGltfResolved,
  exportStructureNbt,
  structurePerformanceBudget,
} from '@ashfox/engine-core/exports/nonWorld';
import { BuildFailure } from '../contract';
import {
  appendHooksArtifact,
  collectBundleArtifacts,
  type DeliveryArtifacts,
  type DeliveryCompileContext,
  type DeliveryTarget,
  type NonWorldProductByKind,
  type ProductDeliveryStrategy,
} from './contract';

export const structureArtifactPaths = (name: string) => ({
  nbt: `${name}.nbt`,
  glb: `${name}.glb`,
  sidecar: `${name}.structure.json`,
});

const compileStructureArtifacts = async (
  target: DeliveryTarget<'structure'>,
  product: NonWorldProductByKind['structure'],
  context: DeliveryCompileContext,
): Promise<DeliveryArtifacts> => {
  const hooks = product.structure.hooks;
  const paths = structureArtifactPaths(target.name);
  if (target.format === 'java_structure') {
    return {
      files: appendHooksArtifact(
        [{ path: paths.nbt, bytes: exportStructureNbt(product.structure) }],
        target.name,
        hooks,
      ),
    };
  }
  const bundle = await exportStructureGltfResolved(
    product.structure,
    target.name,
    {
      packageName: product.entry.packageName,
      entryName: product.entry.entryName,
      path: product.sourcePath,
      closureHash: product.closureHash,
    },
    { camera: product.camera, look: product.look },
  );
  const { files, lineageTemplate, diagnostics } = collectBundleArtifacts(
    bundle,
    Boolean(context.extractLineage),
    target.name,
  );
  for (const path of [paths.glb, paths.sidecar]) {
    if (!files.some((file) => file.path === path)) {
      throw new BuildFailure('export.missing', `Missing required structure artifact "${path}".`);
    }
  }
  appendHooksArtifact(files, target.name, hooks);
  return { files, lineageTemplate, ...(diagnostics ? { diagnostics } : {}) };
};

export const assertStructureGate = (
  targetName: string,
  { audit }: Pick<NonWorldProductByKind['structure']['structure'], 'audit'>,
): void => {
  if (audit.passed) return;
  const failure = audit.hardGates.find((g) => !g.passed);
  throw new BuildFailure(
    'quality.gate',
    `Structure "${targetName}" scored ${audit.score}/100 (requires >= ${audit.threshold}).${failure ? ` ${failure.id}: ${failure.message} ${failure.fix}` : ''}`,
    3,
  );
};

export const structureDeliveryStrategy: ProductDeliveryStrategy<
  NonWorldProductByKind['structure']
> = {
  kind: 'structure',
  assertGate: (targetName, product) => assertStructureGate(targetName, product.structure),
  compileArtifacts: compileStructureArtifacts,
  buildMetadata: (product, performance) => ({
    size: product.structure.grid.size,
    blockCount: product.structure.audit.metrics.blockCount,
    interiorCells: product.structure.audit.metrics.interiorCells,
    zoneCount: product.structure.playableMeta.zones.length,
    lightCount: product.structure.playableMeta.lights.length,
    interactableCount: product.structure.playableMeta.interactables.length,
    ...(performance ? { performance } : {}),
  }),
  performanceBudget: (product) => structurePerformanceBudget(product.structure.grid.auditProfile),
};
