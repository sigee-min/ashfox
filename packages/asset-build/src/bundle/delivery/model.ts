import {
  encodeCanonicalPng,
  evaluateAssetQuality,
  exportProductionProjectResolved,
  formatDeliveryGateFailure,
  hasHooksContent,
  javaBlockModelOptions,
  modelPerformanceKind,
  openCompiledModelProject,
  ownedCopy,
  publishReadonly,
  rasterizeTexture,
  type ExportAdapterInput,
  type ProjectDocument,
  type ReadonlyUint8Array,
} from '@ashfox/engine-core';
import { BuildFailure } from '../contract';
import {
  collectBundleArtifacts,
  type DeliveryArtifacts,
  type DeliveryCompileContext,
  type DeliveryTarget,
  type OpenedProject,
  type ProductByKind,
  type ProductDeliveryStrategy,
} from './contract';

export const openModelProject = (
  product: ProductByKind['model'],
  revision: string,
): OpenedProject => {
  const opened = openCompiledModelProject(product, {
    id: 'cli',
    revision,
    createdAt: '2000-01-01T00:00:00.000Z',
  });
  if (!opened.ok) throw new BuildFailure('export.project', JSON.stringify(opened));
  return opened;
};

type TextureResolver = Parameters<typeof exportProductionProjectResolved>[2]['resolveBlob'];

// Each worker entry opens its own sealed document and reuses that identity for
// every target. Weak ownership releases the resolver with the document.
const textureResolvers = new WeakMap<ProjectDocument, TextureResolver>();

const canonicalTextureResolver = (document: ProjectDocument): TextureResolver => {
  const existing = textureResolvers.get(document);
  if (existing) return existing;
  const textures = new Map(Object.values(document.textures).map((t) => [t.source.key, t]));
  const encoded = new Map<string, ReadonlyUint8Array>();
  const resolve: TextureResolver = async (ref) => {
    const texture = textures.get(ref.key);
    if (!texture) return null;
    let bytes = encoded.get(ref.key);
    if (bytes === undefined) {
      bytes = publishReadonly(encodeCanonicalPng(rasterizeTexture(document, texture)));
      encoded.set(ref.key, bytes);
    }
    // Never share the cache's backing buffer or the exporter's validation
    // receipt across targets; each export still checks its own bytes.
    return { bytes: ownedCopy(bytes), contentType: 'image/png' };
  };
  textureResolvers.set(document, resolve);
  return resolve;
};

const modelAdapterForTarget = (target: DeliveryTarget): ExportAdapterInput => {
  if (target.format === 'java_block') {
    return {
      target: 'java_block',
      namespace: target.namespace ?? 'ashfox',
      modelPath: target.modelPath ?? target.name,
      ...javaBlockModelOptions(target),
    };
  }
  if (target.format === 'geckolib5' || target.format === 'bedrock') {
    return {
      target: target.format,
      namespace: target.namespace ?? 'ashfox',
      modelPath: target.modelPath ?? target.name,
    };
  }
  return {
    target: 'glb',
    modelPath: target.modelPath || target.name,
  };
};

const compileModelArtifacts = async (
  target: DeliveryTarget,
  product: ProductByKind['model'],
  context: DeliveryCompileContext,
): Promise<DeliveryArtifacts> => {
  if (target.format === 'png' || target.format === 'wav' || target.format === 'java_structure') {
    throw new BuildFailure('export.format', target.name);
  }
  const opened = context.resolveModelProject
    ? context.resolveModelProject(product)
    : openModelProject(product, context.buildKey);
  const gltfOptions =
    target.format === 'glb'
      ? {
          ...(hasHooksContent(product.hooks) ? { hooks: product.hooks } : {}),
          ...(product.telemetry?.rigContract !== undefined
            ? { rigContract: product.telemetry.rigContract }
            : {}),
          ...(product.telemetry?.rigSockets !== undefined
            ? { rigSockets: product.telemetry.rigSockets }
            : {}),
        }
      : {};
  const bundle = await exportProductionProjectResolved(
    opened.project,
    modelAdapterForTarget(target),
    {
      resolveBlob: canonicalTextureResolver(opened.project.document),
      ...gltfOptions,
    },
  );
  return collectBundleArtifacts(
    bundle,
    Boolean(context.extractLineage),
    target.name,
    product.hooks,
  );
};

export const modelDeliveryStrategy: ProductDeliveryStrategy<ProductByKind['model']> = {
  kind: 'model',
  assertGate: (targetName, product) => {
    const hasProfile = product.model.profile !== undefined;
    const audit = evaluateAssetQuality({ model: product.model, telemetry: product.telemetry });
    if (!hasProfile) {
      throw new BuildFailure(
        'quality.profile-required',
        formatDeliveryGateFailure(targetName, false, audit),
        3,
      );
    }
    if (!audit.passed) {
      throw new BuildFailure('quality.gate', formatDeliveryGateFailure(targetName, true, audit), 3);
    }
  },
  compileArtifacts: compileModelArtifacts,
  buildMetadata: (product, performance) => ({
    clips: Object.values(product.model.animations).map((clip) => ({
      name: clip.name,
      durationSeconds: clip.durationSeconds,
    })),
    ...(performance ? { performance } : {}),
  }),
  performanceKind: (product) => modelPerformanceKind(product.model.profile),
};
