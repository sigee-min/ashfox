import { evaluateSoundQuality } from '@ashfox/audio-core';
import { BuildFailure, inspectModelPerformance } from '@ashfox/asset-build';
import {
  auditVfx,
  buildStructureGlbBytes,
  computeModelColliders,
  evaluateAssetQuality,
  evaluateGlbPerformance,
  structurePerformanceBudget,
} from '@ashfox/engine-core';
import type { Prepared } from './contract';

/** Telemetry is measured on the real GLB; an export failure fails check instead of reporting 0. */
const inspectModel = async (asset: Prepared) => {
  if (asset.product?.kind !== 'model' || !asset.project) return undefined;
  try {
    return await inspectModelPerformance(asset.product, asset.project.revision);
  } catch (error) {
    if (error instanceof BuildFailure && error.code === 'quality.gate') throw error;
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
};

export const inspect = async (asset: Prepared): Promise<unknown> => {
  const base = {
    ...(asset.products ? { sourceHash: asset.revision, products: asset.products } : {}),
    kind: asset.kind,
    revision: asset.revision,
    declarations: asset.declarations,
  };
  if (asset.document) {
    const d = asset.document;
    let extra: Record<string, unknown> = {};
    if (asset.product?.kind === 'model') {
      const perf = await inspectModel(asset);
      const colliderCount =
        asset.product.hooks?.colliders?.colliders.length ??
        computeModelColliders(asset.product.model, asset.product.telemetry).colliders.length;
      extra = {
        audit: evaluateAssetQuality({
          model: asset.product.model,
          telemetry: asset.product.telemetry,
        }),
        telemetry: {
          ...(perf
            ? {
                drawCallCount: perf.metrics.drawCalls,
                materialCount: perf.metrics.materialCount,
                samplerCount: perf.metrics.samplerCount,
              }
            : {}),
          colliderCount,
        },
        ...(perf ? { performance: perf } : {}),
      };
    } else if (asset.product?.kind === 'structure') {
      const s = asset.product.structure;
      const perf = evaluateGlbPerformance(
        buildStructureGlbBytes(s, { camera: asset.product.camera, look: asset.product.look }),
        structurePerformanceBudget(s.grid.auditProfile),
      );
      const colliderCount = s.playableMeta.colliders.length;
      extra = {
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
          drawCallCount: perf.metrics.drawCalls,
          materialCount: perf.metrics.materialCount,
          samplerCount: perf.metrics.samplerCount,
          colliderCount,
        },
        performance: perf,
      };
    }
    return {
      ...base,
      nodes: Object.values(d.scene.nodes),
      textures: Object.values(d.textures).map((t) => ({
        id: t.id,
        name: t.name,
        width: t.width,
        height: t.height,
      })),
      animations: Object.values(d.animations),
      settings: d.settings,
      ...extra,
    };
  }
  if (asset.kind === 'sprite') {
    if (asset.sprite?.kind !== 'evidence')
      throw new BuildFailure('observe.audit', 'Sprite audit was not prepared', 2);
    return {
      ...base,
      receipt: asset.sprite.receipt,

      audit: asset.sprite.audit,
    };
  }
  const product = asset.product;
  if (product?.kind === 'sound') {
    return {
      ...base,
      variants: product.sounds.map(({ wav: _wav, ...metadata }) => metadata),
      audit: evaluateSoundQuality(product.sounds),
    };
  }
  if (product?.kind === 'vfx') {
    return {
      ...base,
      stats: product.vfx.stats,
      flipbook: product.vfx.flipbookManifest,
      audit: auditVfx(product.vfx),
    };
  }
  if (asset.worldView) {
    const { extent, ...facts } = asset.worldView.facts;
    return { ...base, stats: { extent, ...facts } };
  }
  throw new BuildFailure('observe.kind', 'Unsupported asset', 2);
};
