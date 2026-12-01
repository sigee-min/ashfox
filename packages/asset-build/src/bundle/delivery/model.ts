import {
  bakeModelCrowdBat,
  encodeCanonicalPng,
  evaluateAssetQuality,
  exportProductionProjectResolved,
  formatDeliveryGateFailure,
  hasHooksContent,
  openAssetProject,
  rasterizeTexture,
  type CompiledGltfSkinSource,
  type ExportAdapterInput,
} from '@ashfox/engine-core';
import { decodeUtf8, encodeUtf8 } from '@ashfox/internal-contracts';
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
  const opened = openAssetProject({
    workspace: product.workspace,
    entry: product.entry,
    identity: { id: 'cli', revision, createdAt: '2000-01-01T00:00:00.000Z' },
  });
  if (!opened.ok) throw new BuildFailure('export.project', JSON.stringify(opened));
  return opened;
};

const modelAdapterForTarget = (target: DeliveryTarget): ExportAdapterInput => {
  if (
    target.format === 'java_block' ||
    target.format === 'geckolib5' ||
    target.format === 'bedrock'
  ) {
    return {
      target: target.format,
      namespace: target.namespace ?? 'ashfox',
      modelPath: target.modelPath ?? target.name,
    };
  }
  return {
    target: target.format === 'gltf' ? 'gltf' : 'glb',
    modelPath: target.modelPath || target.name,
  };
};

const parseGlbSkinSource = (glbBytes: Uint8Array): CompiledGltfSkinSource | undefined => {
  if (glbBytes.byteLength < 28) return undefined;
  const view = new DataView(glbBytes.buffer, glbBytes.byteOffset, glbBytes.byteLength);
  if (view.getUint32(0, true) !== 0x46546c67) return undefined;
  const jsonLen = view.getUint32(12, true);
  if (view.getUint32(16, true) !== 0x4e4f534a || 20 + jsonLen > glbBytes.byteLength) {
    return undefined;
  }
  const doc = JSON.parse(
    decodeUtf8(glbBytes.subarray(20, 20 + jsonLen)),
  ) as CompiledGltfSkinSource['document'];
  const binOffset = 20 + ((jsonLen + 3) & ~3);
  if (binOffset + 8 > glbBytes.byteLength || view.getUint32(binOffset + 4, true) !== 0x004e4942) {
    return { document: doc, binary: new Uint8Array(0) };
  }
  const binLen = view.getUint32(binOffset, true);
  const end = Math.min(glbBytes.byteLength, binOffset + 8 + binLen);
  return { document: doc, binary: glbBytes.subarray(binOffset + 8, end) };
};

const resolveCompiledGltfSkin = (
  targetFormat: DeliveryTarget['format'],
  files: readonly { readonly path: string; readonly bytes: Uint8Array }[],
): CompiledGltfSkinSource | undefined => {
  if (targetFormat === 'glb') {
    const glbFile = files.find((f) => f.path.endsWith('.glb'));
    return glbFile ? parseGlbSkinSource(glbFile.bytes) : undefined;
  }
  const gltfFile = files.find((f) => f.path.endsWith('.gltf'));
  if (!gltfFile) return undefined;
  const binFile = files.find((f) => f.path.endsWith('.bin'));
  return {
    document: JSON.parse(decodeUtf8(gltfFile.bytes)) as CompiledGltfSkinSource['document'],
    binary: binFile ? binFile.bytes : new Uint8Array(0),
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
  const document = opened.project.document;
  const textures = new Map(Object.values(document.textures).map((t) => [t.source.key, t]));
  const gltfOptions =
    target.format === 'glb' || target.format === 'gltf'
      ? {
          encoding: target.encoding ?? 'portable',
          ...(hasHooksContent(product.hooks) ? { hooks: product.hooks } : {}),
        }
      : {};
  const bundle = await exportProductionProjectResolved(
    opened.project,
    modelAdapterForTarget(target),
    {
      resolveBlob: async (ref) => {
        const texture = textures.get(ref.key);
        return texture
          ? {
              bytes: encodeCanonicalPng(rasterizeTexture(document, texture)),
              contentType: 'image/png',
            }
          : null;
      },
      ...gltfOptions,
    },
  );
  const result = collectBundleArtifacts(
    bundle.files,
    Boolean(context.extractLineage),
    target.name,
    product.hooks,
  );
  if ((target.format === 'glb' || target.format === 'gltf') && document.settings.crowd === true) {
    const baked = bakeModelCrowdBat(document, resolveCompiledGltfSkin(target.format, result.files));
    if (baked) {
      result.files.push(
        { path: `${target.name}.bat.bin`, bytes: baked.binary },
        { path: `${target.name}.bat.json`, bytes: encodeUtf8(baked.jsonText) },
      );
    }
  }
  return result;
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
  performanceKind: (product) => (product.model.profile === 'creature' ? 'creature' : 'prop'),
};
