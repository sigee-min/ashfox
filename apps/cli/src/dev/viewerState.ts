import * as path from 'node:path';
import type { Snapshot } from '@ashfox/asset-build';
import { evaluateSoundQuality } from '@ashfox/audio-core';
import {
  buildStructureGlbBytes,
  collectInspectRefs,
  emitVfxGlb,
  evaluateAssetQuality,
  evaluateSpriteQuality,
} from '@ashfox/engine-core';
import type { DevViewerState } from '@ashfox/render-core';
import { DEFAULT_VIEW } from '@ashfox/render-core/observation/contract';
import { renderWorldTopMedia, soundWaveBins } from '../observe/operations';
import { prepare } from '../observe/prepare';

const WAVE_BINS = 128;

/** Viewer payload one compile produces; the session adds revision, delta and selection. */
export type DevView = Omit<DevViewerState, 'revision' | 'auditDelta' | 'selected' | 'products'>;

const computeAuditScore = (prepared: ReturnType<typeof prepare>): number | null => {
  const product = prepared.product;
  if (product?.kind === 'model') {
    const report = evaluateAssetQuality({ model: product.model, telemetry: product.telemetry });
    return Number(report.score.toFixed(2));
  }
  if (product?.kind === 'structure') return Number(product.structure.audit.score.toFixed(2));
  if (product?.kind === 'world') return Number(product.audit.score.toFixed(2));
  if (prepared.sprite) {
    const s = prepared.sprite;
    const report = evaluateSpriteQuality({
      profile: s.profile,
      raster: {
        width: s.receipt.width,
        height: s.receipt.height,
        rgba: {
          length: s.rgba.length,
          at: (i: number) => s.rgba[i],
          copy: () => new Uint8Array(s.rgba),
          [Symbol.iterator]: () => s.rgba[Symbol.iterator](),
        },
      },
      telemetry: s.telemetry,
    });
    return Number(report.score.toFixed(2));
  }
  if (product?.kind === 'sound' && product.sounds.length > 0) {
    return Number(evaluateSoundQuality(product.sounds).score.toFixed(2));
  }
  return null;
};

type ViewerBaseState = {
  ok: true;
  kind: DevViewerState['kind'];
  entry: string;
  auditScore: number | null;
  diagnostics: [];
  inspectRefs: DevViewerState['inspectRefs'];
};

const attachViewerPayload = (
  base: ViewerBaseState,
  prepared: ReturnType<typeof prepare>,
): DevView => {
  const product = prepared.product;
  if (prepared.kind === 'model' && prepared.document)
    return { ...base, document: prepared.document };
  if (product?.kind === 'structure') {
    const s = product.structure;
    return {
      ...base,
      structure: {
        id: s.id,
        size: s.grid.size,
        glb: Buffer.from(buildStructureGlbBytes(s, { includeLods: false })).toString('base64'),
        playableMeta: s.playableMeta,
        floors: s.grid.floors,
        rooms: s.grid.rooms,
      },
    };
  }
  if (prepared.sprite) return { ...base, png: Buffer.from(prepared.sprite.png).toString('base64') };
  if (product?.kind === 'sound') {
    const sounds = product.sounds.map((s) => ({
      label: s.variant,
      wave: soundWaveBins(s, WAVE_BINS),
      wav: Buffer.from(s.wav).toString('base64'),
    }));
    return { ...base, sounds };
  }
  if (product?.kind === 'vfx') {
    const { vfx } = product;
    return {
      ...base,
      vfx: {
        glb: Buffer.from(emitVfxGlb(vfx)).toString('base64'),
        durationSeconds: vfx.durationSeconds,
        loop: vfx.loop,
        flipbookManifest: vfx.flipbookManifest,
      },
    };
  }
  if (product?.kind === 'world') {
    return {
      ...base,
      png: Buffer.from(renderWorldTopMedia(product.world, DEFAULT_VIEW)).toString('base64'),
    };
  }
  return base;
};

/** Compiles one narrowed single-entry snapshot into its viewer payload (runs in a worker). */
export const buildDevView = (input: string, snapshot: Snapshot): DevView => {
  const prepared = prepare(snapshot);
  const product = prepared.product;
  const inspectRefs = collectInspectRefs(snapshot.files, {
    document: prepared.document,
    structure: product?.kind === 'structure' ? product.structure : undefined,
  });
  return attachViewerPayload(
    {
      ok: true as const,
      kind: prepared.kind,
      entry:
        product?.entry.entryName ?? prepared.products?.[0]?.entry.entryName ?? path.basename(input),
      auditScore: computeAuditScore(prepared),
      diagnostics: [],
      inspectRefs,
    },
    prepared,
  );
};
