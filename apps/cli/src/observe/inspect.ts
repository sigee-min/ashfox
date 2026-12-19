import { evaluateSoundQuality } from '@ashfox/audio-core';
import { BuildFailure, openModelProject } from '@ashfox/asset-build';
import {
  auditVfx,
  buildStructureGlbBytes,
  compileProjectBundleResolved,
  computeModelColliders,
  encodeCanonicalPng,
  evaluateAssetQuality,
  evaluateGlbPerformance,
  modelPerformanceKind,
  rasterizeTexture,
  structurePerformanceKind,
  type SpriteProduct,
} from '@ashfox/engine-core';
import type { Prepared } from './contract';

/** Telemetry is measured on the real GLB; an export failure fails check instead of reporting 0. */
const inspectModelPerformance = async (asset: Prepared) => {
  if (asset.product?.kind !== 'model' || !asset.project) return undefined;
  let bundle: Awaited<ReturnType<typeof compileProjectBundleResolved>>;
  try {
    // LOD node names use the project id. Materialize the same canonical model
    // identity as delivery, rather than the observation session's host id.
    const opened = openModelProject(asset.product, asset.project.revision);
    const doc = opened.project.document;
    const textures = new Map(Object.values(doc?.textures ?? {}).map((t) => [t.source.key, t]));
    bundle = await compileProjectBundleResolved(
      opened.project,
      { target: 'glb', modelPath: asset.product.model.name },
      {
        compiledModel: asset.product,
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
  return evaluateGlbPerformance(glb.data, modelPerformanceKind(asset.product.model.profile));
};

// Store each distinct ownership record once, in first-pixel order.
const indexEvidence = (pixels: SpriteProduct['evidence']) => {
  const indices = new Map<string, number>();
  const evidenceRecords: NonNullable<(typeof pixels)[number]>[] = [];
  const evidence = pixels.map((pixel) => {
    if (pixel === null) return null;
    const key = JSON.stringify(pixel);
    const existing = indices.get(key);
    if (existing !== undefined) return existing;
    const index = evidenceRecords.length;
    indices.set(key, index);
    evidenceRecords.push(pixel);
    return index;
  });
  return { evidence, evidenceRecords };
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
      const perf = await inspectModelPerformance(asset);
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
        structurePerformanceKind(s.grid.auditProfile),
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
      ...indexEvidence(asset.sprite.evidence),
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
  if (product?.kind === 'world') {
    const w = product.world;
    return {
      ...base,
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
