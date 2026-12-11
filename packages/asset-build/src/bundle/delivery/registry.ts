import {
  supportsDeliveryFormat,
  type AshfoxSettingsOverride,
  type GlbPerformanceMetrics,
} from '@ashfox/engine-core';
import { BuildFailure, type Artifact, type FailureDiagnostic } from '../contract';
import {
  evaluateGlbBudget,
  type CompiledProduct,
  type DeliveryCompileContext,
  type DeliveryTarget,
  type ProductByKind,
  type ProductDeliveryStrategy,
  type ProductKind,
} from './contract';
import { modelDeliveryStrategy } from './model';
import { soundDeliveryStrategy } from './sound';
import { spriteDeliveryStrategy } from './sprite';
import { structureDeliveryStrategy } from './structure';
import { vfxDeliveryStrategy } from './vfx';
import { worldDeliveryStrategy } from './world';

type ProductDeliveryRegistry = {
  readonly [K in ProductKind]: ProductDeliveryStrategy<ProductByKind[K]>;
};

export const PRODUCT_DELIVERY_REGISTRY: ProductDeliveryRegistry = Object.freeze({
  model: modelDeliveryStrategy,
  sprite: spriteDeliveryStrategy,
  sound: soundDeliveryStrategy,
  structure: structureDeliveryStrategy,
  vfx: vfxDeliveryStrategy,
  world: worldDeliveryStrategy,
});

interface DeliveredTargetResult {
  readonly files: readonly Artifact[];
  readonly lineageTemplate?: Record<string, unknown>;
  readonly performance?: GlbPerformanceMetrics;
  readonly diagnostics?: readonly FailureDiagnostic[];
  readonly warnings: readonly FailureDiagnostic[];
}

const auditedDeliveryToken: unique symbol = Symbol('audited-product-delivery');

interface AuditedProductDelivery<TProduct extends CompiledProduct = CompiledProduct> {
  readonly [auditedDeliveryToken]: true;
  readonly product: TProduct;
}

function assertTargetForKind<K extends ProductKind>(
  kind: K,
  target: DeliveryTarget,
): asserts target is DeliveryTarget<K> {
  if (!supportsDeliveryFormat(kind, target.format)) {
    throw new BuildFailure('export.format', target.name);
  }
}

const prepareWithStrategy = <TProduct extends CompiledProduct>(
  strategy: ProductDeliveryStrategy<TProduct>,
  product: TProduct,
  targetName: string,
  settings?: AshfoxSettingsOverride,
): AuditedProductDelivery<TProduct> => {
  strategy.assertGate(targetName, product, settings);
  return Object.freeze({ [auditedDeliveryToken]: true as const, product });
};

/**
 * Runs the product-level quality gate once for an entry and returns a sealed
 * delivery handle that can emit any number of target aliases without re-running
 * product-level audits.
 */
export const prepareProductDelivery = (
  product: CompiledProduct,
  targetName: string,
  settings?: AshfoxSettingsOverride,
): AuditedProductDelivery => {
  switch (product.kind) {
    case 'model':
      return prepareWithStrategy(PRODUCT_DELIVERY_REGISTRY.model, product, targetName, settings);
    case 'sprite':
      return prepareWithStrategy(PRODUCT_DELIVERY_REGISTRY.sprite, product, targetName, settings);
    case 'sound':
      return prepareWithStrategy(PRODUCT_DELIVERY_REGISTRY.sound, product, targetName, settings);
    case 'structure':
      return prepareWithStrategy(
        PRODUCT_DELIVERY_REGISTRY.structure,
        product,
        targetName,
        settings,
      );
    case 'vfx':
      return prepareWithStrategy(PRODUCT_DELIVERY_REGISTRY.vfx, product, targetName, settings);
    case 'world':
      return prepareWithStrategy(PRODUCT_DELIVERY_REGISTRY.world, product, targetName, settings);
  }
};

const deliverWithStrategy = async <TProduct extends CompiledProduct>(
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

/**
 * Emits one target from an already-audited product handle, enforcing target
 * format support and per-output GLB budget evaluation on every emitted GLB.
 */
export const deliverAuditedTarget = (
  audited: AuditedProductDelivery,
  target: DeliveryTarget,
  context: DeliveryCompileContext,
): Promise<DeliveredTargetResult> => {
  if (audited[auditedDeliveryToken] !== true) {
    throw new BuildFailure('quality.gate', `Unaudited product delivery for "${target.name}"`, 3);
  }
  const { product } = audited;
  switch (product.kind) {
    case 'model':
      return deliverWithStrategy(PRODUCT_DELIVERY_REGISTRY.model, target, product, context);
    case 'sprite':
      return deliverWithStrategy(PRODUCT_DELIVERY_REGISTRY.sprite, target, product, context);
    case 'sound':
      return deliverWithStrategy(PRODUCT_DELIVERY_REGISTRY.sound, target, product, context);
    case 'structure':
      return deliverWithStrategy(PRODUCT_DELIVERY_REGISTRY.structure, target, product, context);
    case 'vfx':
      return deliverWithStrategy(PRODUCT_DELIVERY_REGISTRY.vfx, target, product, context);
    case 'world':
      return deliverWithStrategy(PRODUCT_DELIVERY_REGISTRY.world, target, product, context);
  }
};

export const deliverProductTarget = async (
  target: DeliveryTarget,
  product: CompiledProduct,
  context: DeliveryCompileContext,
): Promise<DeliveredTargetResult> => {
  const audited = prepareProductDelivery(product, target.name, context.settings);
  return deliverAuditedTarget(audited, target, context);
};
