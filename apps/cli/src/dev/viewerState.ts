import * as path from 'node:path';
import type { NodeCheckResult, Snapshot } from '@ashfox/asset-build';
import { evaluateSoundQuality } from '@ashfox/audio-core';
import {
  collectInspectRefs,
  evaluateAssetQuality,
  evaluateSpriteQuality,
  renderWorldPerspectivePng,
} from '@ashfox/engine-core';
import type { DevViewerState } from '@ashfox/render-core';
import { prepare } from '../observe/prepare';

const WAVE_BINS = 128;

const soundWaveBins = (wav: Uint8Array, frames: number, channels: number): number[] => {
  const buf = Buffer.from(wav.buffer, wav.byteOffset, wav.byteLength);
  return Array.from({ length: WAVE_BINS }, (_, x) => {
    const start = Math.floor((x * frames) / WAVE_BINS);
    const end = Math.floor(((x + 1) * frames) / WAVE_BINS);
    let peak = 0;
    for (let i = start; i < end; i++) {
      for (let ch = 0; ch < channels; ch++) {
        peak = Math.max(peak, Math.abs(buf.readInt16LE(44 + (i * channels + ch) * 2) / 32768));
      }
    }
    return peak;
  });
};

const computeAuditScore = (
  prepared: ReturnType<typeof prepare>,
  checked: NodeCheckResult,
): number | null => {
  const checkedScore = checked.products[0]?.audit?.score;
  if (typeof checkedScore === 'number') return Number(checkedScore.toFixed(2));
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
  revision: number;
  ok: true;
  kind: DevViewerState['kind'];
  entry: string;
  auditScore: number | null;
  auditDelta: number | null;
  diagnostics: [];
  inspectRefs: DevViewerState['inspectRefs'];
};

const attachViewerPayload = (
  base: ViewerBaseState,
  prepared: ReturnType<typeof prepare>,
): DevViewerState => {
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
        bakedMesh: s.bakedMesh,
        customModels: s.customModels,
        playableMeta: s.playableMeta,
        floors: s.grid.floors,
        rooms: s.grid.rooms,
      },
    };
  }
  if (prepared.sprite) return { ...base, png: Buffer.from(prepared.sprite.png).toString('base64') };
  if (product?.kind === 'sound' && product.sounds[0]) {
    const s = product.sounds[0];
    return { ...base, wave: soundWaveBins(s.wav, s.frames, s.channels) };
  }
  if (product?.kind === 'vfx') return { ...base, vfx: product.vfx };
  if (product?.kind === 'world') {
    return {
      ...base,
      png: Buffer.from(renderWorldPerspectivePng(product.world)).toString('base64'),
    };
  }
  return base;
};

/** Builds the serialized dev-viewer state snapshot for the current workspace evaluation. */
export const toViewerState = (
  input: string,
  snapshot: Snapshot,
  checked: NodeCheckResult,
  prepared: ReturnType<typeof prepare>,
  revision: number,
  prevScore: number | null,
): DevViewerState => {
  const auditScore = computeAuditScore(prepared, checked);
  const auditDelta =
    auditScore !== null && prevScore !== null ? Number((auditScore - prevScore).toFixed(2)) : null;
  const product = prepared.product;
  const inspectRefs = collectInspectRefs(snapshot.files, {
    document: prepared.document,
    structure: product?.kind === 'structure' ? product.structure : undefined,
  });
  const entryName =
    product?.entry.entryName ?? prepared.products?.[0]?.entry.entryName ?? path.basename(input);
  return attachViewerPayload(
    {
      revision,
      ok: true as const,
      kind: prepared.kind,
      entry: entryName,
      auditScore,
      auditDelta,
      diagnostics: [],
      inspectRefs,
    },
    prepared,
  );
};
