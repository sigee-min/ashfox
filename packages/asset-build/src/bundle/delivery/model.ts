import {
  compileProjectBundleResolved,
  encodeCanonicalPng,
  evaluateAssetQuality,
  exportProductionProjectResolved,
  formatDeliveryGateFailure,
  javaBlockModelOptions,
  openCompiledModelProject,
  ownedCopy,
  publishReadonly,
  rasterizeTexture,
  type ExportAdapterInput,
  type GlbPerformanceReport,
  type ProjectDocument,
  type ReadonlyUint8Array,
} from '@ashfox/engine-core/exports/nonWorld';
import { BuildFailure } from '../contract';
import {
  evaluateGlbBudget,
  collectBundleArtifacts,
  type DeliveryArtifacts,
  type DeliveryCompileContext,
  type DeliveryTarget,
  type NonWorldProductByKind,
  type OpenedProject,
  type ProductDeliveryStrategy,
} from './contract';

export const openModelProject = (
  product: NonWorldProductByKind['model'],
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

const modelAdapterForTarget = (target: DeliveryTarget<'model'>): ExportAdapterInput => {
  if (target.format === 'java_block') {
    return {
      target: 'java_block',
      namespace: target.namespace,
      modelPath: target.modelPath,
      ...javaBlockModelOptions(target),
    };
  }
  if (target.format === 'geckolib5' || target.format === 'bedrock') {
    return {
      target: target.format,
      namespace: target.namespace,
      modelPath: target.modelPath,
    };
  }
  return {
    target: 'glb',
    modelPath: target.modelPath ?? target.name,
  };
};

const compileModelArtifacts = async (
  target: DeliveryTarget<'model'>,
  product: NonWorldProductByKind['model'],
  context: DeliveryCompileContext,
  compile = exportProductionProjectResolved,
): Promise<DeliveryArtifacts> => {
  const opened = context.resolveModelProject
    ? context.resolveModelProject(product)
    : openModelProject(product, context.buildKey);
  const bundle = await compile(opened.project, modelAdapterForTarget(target), {
    resolveBlob: canonicalTextureResolver(opened.project.document),
    ...(target.format === 'glb' ? { compiledModel: product } : {}),
    actions: context.actions,
    regionalTargets: context.regionalTargets,
    ...(context.includeLods === false ? { includeLods: false } : {}),
  });
  return collectBundleArtifacts(
    bundle,
    Boolean(context.extractLineage),
    target.name,
    product.hooks,
  );
};

export const inspectModelPerformance = async (
  product: NonWorldProductByKind['model'],
  buildKey: string,
): Promise<GlbPerformanceReport> => {
  const name = product.model.name;
  // Source inspection measures the same GLB without applying production readiness gates.
  const { files } = await compileModelArtifacts(
    { name, format: 'glb' },
    product,
    { buildKey },
    compileProjectBundleResolved,
  );
  return evaluateGlbBudget(name, product.budget, files, 'check');
};

export const modelDeliveryStrategy: ProductDeliveryStrategy<NonWorldProductByKind['model']> = {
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
    clips: Object.values(product.model.animations)
      .filter((clip) => !clip.motionSet)
      .flatMap((clip) =>
        (clip.actions ?? []).map((name) => ({
          name,
          clipId: clip.id,
          durationSeconds: clip.durationSeconds,
        })),
      ),
    ...(performance ? { performance } : {}),
  }),
  performanceBudget: (product) => product.budget,
};
