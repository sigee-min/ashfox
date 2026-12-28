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

interface DeliveredTargetResult {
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

type AuditedProductDelivery = AuditedProductDeliveryHandle;

const auditedDeliveryProducts = new WeakMap<AuditedProductDelivery, DeliveryProductBase>();

const readAuditedProductDelivery = (
  handle: AuditedProductDelivery,
): DeliveryProductBase | undefined =>
  typeof handle === 'object' && handle !== null ? auditedDeliveryProducts.get(handle) : undefined;

type AuditedDeliveryCompileContext = Omit<DeliveryCompileContext, 'settings'> & {
  readonly settings?: never;
};

const prepareWithStrategy = <TProduct extends DeliveryProductBase>(
  strategy: ProductDeliveryStrategy<TProduct>,
  product: TProduct,
  targetName: string,
  settings?: AshfoxSettingsOverride,
): AuditedProductDelivery => {
  strategy.assertGate(targetName, product, settings);
  const handle = Object.freeze(Object.create(null)) as AuditedProductDelivery;
  auditedDeliveryProducts.set(handle, product);
  return handle;
};

const deliverWithStrategy = async <TProduct extends DeliveryProductBase>(
  strategy: ProductDeliveryStrategy<TProduct>,
  target: DeliveryTarget,
  product: TProduct,
  context: DeliveryCompileContext,
): Promise<DeliveredTargetResult> => {
  if (!supportsDeliveryFormat(strategy.kind, target.format)) {
    throw new BuildFailure('export.format', target.name);
  }
  const { files, lineageTemplate, diagnostics } = await strategy.compileArtifacts(
    target as DeliveryTarget<TProduct['kind']>,
    product,
    context,
  );
  const budget = target.format === 'glb' && strategy.performanceBudget?.(product);
  const performance = budget && evaluateGlbBudget(target.name, budget, files, 'build').metrics;
  return {
    files,
    ...(lineageTemplate ? { lineageTemplate } : {}),
    ...(performance ? { performance } : {}),
    ...(diagnostics && diagnostics.length > 0 ? { diagnostics } : {}),
    warnings: [],
  };
};

export const prepareNonWorldDelivery = (
  product: NonWorldCompiledProduct,
  targetName: string,
  settings?: AshfoxSettingsOverride,
): AuditedProductDelivery =>
  prepareWithStrategy(
    NON_WORLD_DELIVERY_REGISTRY[product.kind] as ProductDeliveryStrategy<NonWorldCompiledProduct>,
    product,
    targetName,
    settings,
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
  return deliverWithStrategy(
    NON_WORLD_DELIVERY_REGISTRY[product.kind] as ProductDeliveryStrategy<NonWorldCompiledProduct>,
    target,
    product,
    context,
  );
};
