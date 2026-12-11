import type { AshfoxSettingsOverride } from '@ashfox/engine-core/exports/nonWorld';
import type { DirectoryProduct } from '@ashfox/engine-core/exports/world';
import { BuildFailure } from '../contract';
import type {
  DeliveryCompileContext,
  DeliveryTarget,
  ProductDeliveryStrategy,
  ProductKind,
} from './contract';
import {
  NON_WORLD_DELIVERY_REGISTRY,
  deliverNonWorldTarget,
  deliverWithStrategy,
  prepareNonWorldDelivery,
  prepareWithStrategy,
  readAuditedProductDelivery,
  type AuditedDeliveryCompileContext,
  type AuditedProductDelivery,
  type DeliveredTargetResult,
} from './nonWorld';
import { worldDeliveryStrategy } from './world';

export type CompiledProduct = DirectoryProduct;
export type ProductByKind = {
  readonly [K in ProductKind]: Extract<CompiledProduct, { readonly kind: K }>;
};

type ProductDeliveryRegistry = {
  readonly [K in ProductKind]: ProductDeliveryStrategy<ProductByKind[K]>;
};

export const PRODUCT_DELIVERY_REGISTRY: ProductDeliveryRegistry = Object.freeze({
  ...NON_WORLD_DELIVERY_REGISTRY,
  world: worldDeliveryStrategy,
});

/**
 * Runs the product-level quality gate once for an entry and returns a sealed
 * delivery handle that can emit any number of target aliases without re-running
 * product-level audits.
 */
export const prepareProductDelivery = (
  product: CompiledProduct,
  targetName: string,
  settings?: AshfoxSettingsOverride,
): AuditedProductDelivery =>
  product.kind === 'world'
    ? prepareWithStrategy(PRODUCT_DELIVERY_REGISTRY.world, product, targetName, settings)
    : prepareNonWorldDelivery(product, targetName, settings);

/**
 * Emits one target from an already-audited product handle, enforcing target
 * format support and per-output GLB budget evaluation on every emitted GLB.
 */
export const deliverAuditedTarget = async (
  audited: AuditedProductDelivery,
  target: DeliveryTarget,
  context: AuditedDeliveryCompileContext,
): Promise<DeliveredTargetResult> => {
  const product = readAuditedProductDelivery(audited) as CompiledProduct | undefined;
  if (!product) {
    throw new BuildFailure('quality.gate', `Unaudited product delivery for "${target.name}"`, 3);
  }
  return product.kind === 'world'
    ? deliverWithStrategy(PRODUCT_DELIVERY_REGISTRY.world, target, product, context)
    : deliverNonWorldTarget(audited, target, context);
};

export const deliverProductTarget = async (
  target: DeliveryTarget,
  product: CompiledProduct,
  context: DeliveryCompileContext,
): Promise<DeliveredTargetResult> => {
  const { settings, ...compileContext } = context;
  const audited = prepareProductDelivery(product, target.name, settings);
  return deliverAuditedTarget(audited, target, compileContext);
};
