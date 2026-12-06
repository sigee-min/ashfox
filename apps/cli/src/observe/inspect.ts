import { evaluateSoundQuality } from '@ashfox/audio-core';
import { BuildFailure } from '@ashfox/asset-build';
import {
  auditVfx,
  buildStructureGlbBytes,
  compileProjectBundleResolved,
  computeModelColliders,
  encodeCanonicalPng,
  evaluateAssetQuality,
  evaluateGlbPerformance,
  evaluateSpriteQuality,
  rasterizeTexture,
  type AuditReport,
  type CanonicalTextureRaster,
} from '@ashfox/engine-core';
import type { Prepared } from './contract';

const auditAsset = (asset: Prepared): AuditReport => {
  if (asset.product?.kind !== 'model')
    throw new BuildFailure('observe.kind', 'audit requires a model asset', 2);
  return evaluateAssetQuality({
    model: asset.product.model,
    telemetry: asset.product.telemetry,
  });
};

/** Telemetry is measured on the real GLB; an export failure fails check instead of reporting 0. */
const inspectModelPerformance = async (asset: Prepared, modelId: string) => {
  if (asset.product?.kind !== 'model' || !asset.project) return undefined;
  let bundle: Awaited<ReturnType<typeof compileProjectBundleResolved>>;
  try {
    const doc = asset.project.document;
    const textures = new Map(Object.values(doc?.textures ?? {}).map((t) => [t.source.key, t]));
    bundle = await compileProjectBundleResolved(
      asset.project,
      { target: 'glb', modelPath: modelId },
      {
        resolveBlob: async (ref) => {
          const texture = textures.get(ref.key);
          return texture
            ? {
                bytes: encodeCanonicalPng(rasterizeTexture(doc, texture)),
                contentType: 'image/png',
              }
            : null;
        },
      },
    );
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    throw new BuildFailure('observe.export', `GLB export failed: ${detail}`, 1, [
      {
        severity: 'error',
        code: 'observe.export',
        file: asset.product.sourcePath,
        message: `GLB export failed: ${detail}`,
      },
    ]);
  }
  const glb = bundle.files.find((f) => f.kind === 'binary' && f.role === 'model');
  if (!glb || glb.kind !== 'binary') {
    throw new BuildFailure('observe.export', 'GLB export produced no model binary', 1);
  }
  const perfKind = asset.product.model.profile === 'creature' ? 'creature' : 'prop';
  return evaluateGlbPerformance(glb.data, perfKind);
};

const inspectStructurePerformance = (
  structure: Extract<NonNullable<Prepared['product']>, { kind: 'structure' }>['structure'],
) => {
  const bytes = buildStructureGlbBytes(structure);
  const kind = structure.grid.size[0] * structure.grid.size[2] > 900 ? 'compound' : 'structure';
  return evaluateGlbPerformance(bytes, kind);
};

const buildModelInspectFields = async (
  asset: Prepared,
  docId: string,
): Promise<Record<string, unknown>> => {
  if (asset.product?.kind !== 'model') return {};
  const modelPerf = await inspectModelPerformance(asset, docId);
  const colliderCount =
    asset.product.hooks?.colliders?.colliders.length ??
    computeModelColliders(asset.product.model, asset.product.telemetry).colliders.length;
  return {
    audit: auditAsset(asset),
    telemetry: {
      ...(modelPerf
        ? {
            drawCallCount: modelPerf.metrics.drawCalls,
            materialCount: modelPerf.metrics.materialCount,
            samplerCount: modelPerf.metrics.samplerCount,
          }
        : {}),
      colliderCount,
    },
    ...(modelPerf ? { performance: modelPerf } : {}),
  };
};

const buildStructureInspectFields = (asset: Prepared): Record<string, unknown> => {
  if (asset.product?.kind !== 'structure') return {};
  const s = asset.product.structure;
  const structPerf = inspectStructurePerformance(s);
  const colliderCount = s.playableMeta.colliders.length;
  return {
    structure: {
      size: s.grid.size,
      density: s.grid.density,
      palette: s.grid.states,
      customAssets: Object.keys(s.customModels),
      floors: s.grid.floors,
      rooms: s.grid.rooms,
      openings: s.grid.openings,
      sockets: s.grid.sockets,
      semanticStats: s.grid.semanticStats,
      playableMeta: {
        zoneCount: s.playableMeta.zones.length,
        lightCount: s.playableMeta.lights.length,
        interactableCount: s.playableMeta.interactables.length,
        colliderCount,
      },
    },
    audit: s.audit,
    telemetry: {
      drawCallCount: structPerf.metrics.drawCalls,
      materialCount: structPerf.metrics.materialCount,
      samplerCount: structPerf.metrics.samplerCount,
      colliderCount,
    },
    performance: structPerf,
  };
};

const inspectDocument = async (
  asset: Prepared,
  d: NonNullable<Prepared['document']>,
  summary: Record<string, unknown>,
): Promise<unknown> => ({
  ...summary,
  kind: asset.kind,
  revision: asset.revision,
  declarations: asset.declarations,
  nodes: Object.values(d.scene.nodes),
  textures: Object.values(d.textures).map((t) => ({
    id: t.id,
    name: t.name,
    width: t.width,
    height: t.height,
  })),
  animations: Object.values(d.animations),
  settings: d.settings,
  ...(await buildModelInspectFields(asset, d.id)),
  ...buildStructureInspectFields(asset),
});

export const toSpriteRaster = (s: NonNullable<Prepared['sprite']>): CanonicalTextureRaster => ({
  width: s.receipt.width,
  height: s.receipt.height,
  rgba: {
    length: s.rgba.length,
    at: (i: number) => s.rgba[i],
    copy: () => new Uint8Array(s.rgba),
    [Symbol.iterator]: () => s.rgba[Symbol.iterator](),
  },
});

const inspectCompiledProduct = (
  asset: Prepared,
  summary: Record<string, unknown>,
  product: NonNullable<Prepared['product']>,
): unknown => {
  if (product.kind === 'sound') {
    return {
      ...summary,
      kind: 'sound',
      revision: asset.revision,
      declarations: asset.declarations,
      variants: product.sounds.map(({ wav: _wav, ...metadata }) => metadata),
      audit: evaluateSoundQuality(product.sounds),
    };
  }
  if (product.kind === 'vfx') {
    return {
      ...summary,
      kind: 'vfx',
      revision: asset.revision,
      declarations: asset.declarations,
      stats: product.vfx.stats,
      flipbook: product.vfx.flipbookManifest,
      audit: auditVfx(product.vfx),
    };
  }
  if (product.kind === 'world') {
    const w = product.world;
    return {
      ...summary,
      kind: 'world',
      revision: asset.revision,
      declarations: asset.declarations,
      stats: {
        size: w.heightfield.size,
        chunkSize: w.heightfield.chunkSize,
        chunks: product.bundle.chunks.length,
        settlements: w.settlements.length,
        roads: w.roads.length,
        rivers: w.rivers.length,
        lakes: w.lakes.length,
        scatters: w.scatters.length,
      },
      audit: product.audit,
    };
  }
  throw new BuildFailure('observe.kind', 'Unsupported asset', 2);
};

export const inspect = async (asset: Prepared): Promise<unknown> => {
  const summary = asset.products ? { sourceHash: asset.revision, products: asset.products } : {};
  if (asset.document) return inspectDocument(asset, asset.document, summary);
  if (asset.sprite) {
    const audit = evaluateSpriteQuality({
      profile: asset.sprite.profile,
      raster: toSpriteRaster(asset.sprite),
      telemetry: asset.sprite.telemetry,
    });
    return {
      ...summary,
      kind: 'sprite',
      revision: asset.revision,
      declarations: asset.declarations,
      receipt: asset.sprite.receipt,
      evidence: asset.sprite.evidence,
      audit,
    };
  }
  if (asset.product) return inspectCompiledProduct(asset, summary, asset.product);
  throw new BuildFailure('observe.kind', 'Unsupported asset', 2);
};
