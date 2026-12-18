import {
  supportsDeliveryFormat,
  type AshfoxSettingsOverride,
  type GlbPerformanceMetrics,
} from '@ashfox/engine-core/exports/nonWorld';
import { BuildFailure, type Artifact, type FailureDiagnostic } from '../contract';
import {
  evaluateGlbBudget,
  type DeliveryCompileContext,
  type DeliveryProductBase,
  type DeliveryTarget,
  type NonWorldCompiledProduct,
  type NonWorldProductByKind,
  type NonWorldProductKind,
  type ProductDeliveryStrategy,
  type ProductKind,
} from './contract';
import { modelDeliveryStrategy } from './model';
import { soundDeliveryStrategy } from './sound';
import { spriteDeliveryStrategy } from './sprite';
import { structureDeliveryStrategy } from './structure';
import { vfxDeliveryStrategy } from './vfx';

type NonWorldDeliveryRegistry = {
  readonly [K in NonWorldProductKind]: ProductDeliveryStrategy<NonWorldProductByKind[K]>;
};

export const NON_WORLD_DELIVERY_REGISTRY: NonWorldDeliveryRegistry = Object.freeze({
  model: modelDeliveryStrategy,
  sprite: spriteDeliveryStrategy,
  sound: soundDeliveryStrategy,
  structure: structureDeliveryStrategy,
  vfx: vfxDeliveryStrategy,
});

export interface DeliveredTargetResult {
  readonly files: readonly Artifact[];
  readonly lineageTemplate?: Record<string, unknown>;
  readonly performance?: GlbPerformanceMetrics;
  readonly diagnostics?: readonly FailureDiagnostic[];
  readonly warnings: readonly FailureDiagnostic[];
}

declare const auditedDeliveryBrand: unique symbol;

declare class AuditedProductDeliveryHandle {
  private readonly [auditedDeliveryBrand]: true;
}

export type AuditedProductDelivery = AuditedProductDeliveryHandle;

const auditedDeliveryProducts = new WeakMap<AuditedProductDelivery, DeliveryProductBase>();

const issueAuditedProductDelivery = (product: DeliveryProductBase): AuditedProductDelivery => {
  const handle = Object.freeze(Object.create(null)) as AuditedProductDelivery;
  auditedDeliveryProducts.set(handle, product);
  return handle;
};

export const readAuditedProductDelivery = (
  handle: AuditedProductDelivery,
): DeliveryProductBase | undefined =>
  typeof handle === 'object' && handle !== null ? auditedDeliveryProducts.get(handle) : undefined;

export type AuditedDeliveryCompileContext = Omit<DeliveryCompileContext, 'settings'> & {
  readonly settings?: never;
};

function assertTargetForKind<K extends ProductKind>(
  kind: K,
  target: DeliveryTarget,
): asserts target is DeliveryTarget<K> {
  if (!supportsDeliveryFormat(kind, target.format)) {
    throw new BuildFailure('export.format', target.name);
  }
}

export const prepareWithStrategy = <TProduct extends DeliveryProductBase>(
  strategy: ProductDeliveryStrategy<TProduct>,
  product: TProduct,
  targetName: string,
  settings?: AshfoxSettingsOverride,
): AuditedProductDelivery => {
  strategy.assertGate(targetName, product, settings);
  return issueAuditedProductDelivery(product);
};

export const deliverWithStrategy = async <TProduct extends DeliveryProductBase>(
  strategy: ProductDeliveryStrategy<TProduct>,
  target: DeliveryTarget,
  product: TProduct,
  context: DeliveryCompileContext,
): Promise<DeliveredTargetResult> => {
  assertTargetForKind(strategy.kind, target);
  const { files, lineageTemplate, diagnostics } = await strategy.compileArtifacts(
    target,
    product,
    context,
  );
  const budget = evaluateGlbBudget(
    target,
    strategy.performanceKind?.(product),
    files,
    product.sourcePath,
  );
  return {
    files,
    ...(lineageTemplate ? { lineageTemplate } : {}),
    ...(budget.metrics ? { performance: budget.metrics } : {}),
    ...(diagnostics && diagnostics.length > 0 ? { diagnostics } : {}),
    warnings: budget.warnings,
  };
};

const dispatchNonWorld = <R>(
  product: NonWorldCompiledProduct,
  run: <TProduct extends DeliveryProductBase>(
    strategy: ProductDeliveryStrategy<TProduct>,
    item: TProduct,
  ) => R,
): R => {
  switch (product.kind) {
    case 'model':
      return run(NON_WORLD_DELIVERY_REGISTRY.model, product);
    case 'sprite':
      return run(NON_WORLD_DELIVERY_REGISTRY.sprite, product);
    case 'sound':
      return run(NON_WORLD_DELIVERY_REGISTRY.sound, product);
    case 'structure':
      return run(NON_WORLD_DELIVERY_REGISTRY.structure, product);
    case 'vfx':
      return run(NON_WORLD_DELIVERY_REGISTRY.vfx, product);
  }
};

export const prepareNonWorldDelivery = (
  product: NonWorldCompiledProduct,
  targetName: string,
  settings?: AshfoxSettingsOverride,
): AuditedProductDelivery =>
  dispatchNonWorld(product, (strategy, item) =>
    prepareWithStrategy(strategy, item, targetName, settings),
  );

export const deliverNonWorldTarget = async (
  audited: AuditedProductDelivery,
  target: DeliveryTarget,
  context: AuditedDeliveryCompileContext,
): Promise<DeliveredTargetResult> => {
  const product = readAuditedProductDelivery(audited) as NonWorldCompiledProduct | undefined;
  if (!product) {
    throw new BuildFailure('quality.gate', `Unaudited product delivery for "${target.name}"`, 3);
  }
  return dispatchNonWorld(product, (strategy, item) =>
    deliverWithStrategy(strategy, target, item, context),
  );
};
