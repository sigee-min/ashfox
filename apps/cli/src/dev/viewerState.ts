import * as path from 'node:path';
import { BuildFailure, type Snapshot } from '@ashfox/asset-build';
import { evaluateSoundQuality, soundWaveBins } from '@ashfox/audio-core';
import {
  buildStructureGlbBytes,
  collectInspectRefs,
  evaluateAssetQuality,
} from '@ashfox/engine-core';
import { projectStructurePayload, projectVfxPayload } from '@ashfox/render-core/build';
import type { DevViewerState } from '@ashfox/render-core';
import { extractModelGlbMeta, renderMedia } from '../observe/operations';
import { withChromeRenderer } from '../observe/chrome';
import { assertObservationActive, type Prepared } from '../observe/contract';
import { prepareObservation, singleWorldEntry } from '../observe/prepare';

const WAVE_BINS = 128;

/** Viewer payload one compile produces; the session adds revision, delta and selection. */
export type DevView = Omit<DevViewerState, 'revision' | 'auditDelta' | 'selected' | 'products'>;

const computeAuditScore = (prepared: Prepared): number | null => {
  const product = prepared.product;
  if (product?.kind === 'model') {
    const report = evaluateAssetQuality({ model: product.model, telemetry: product.telemetry });
    return Number(report.score.toFixed(2));
  }
  if (product?.kind === 'structure') return Number(product.structure.audit.score.toFixed(2));
  if (prepared.sprite?.kind === 'dev') return Number(prepared.sprite.audit.score.toFixed(2));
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

const attachViewerPayload = (base: ViewerBaseState, prepared: Prepared): DevView => {
  const product = prepared.product;
  if (prepared.kind === 'model' && prepared.document) {
    const glbMeta = extractModelGlbMeta(prepared);
    return { ...base, document: prepared.document, ...(glbMeta ? { glbMeta } : {}) };
  }
  if (product?.kind === 'structure') {
    const s = product.structure;
    return {
      ...base,
      structure: projectStructurePayload(
        product,
        buildStructureGlbBytes(s, { includeLods: false, look: product.look }),
      ),
    };
  }
  if (prepared.sprite?.kind === 'dev')
    return { ...base, png: Buffer.from(prepared.sprite.png).toString('base64') };
  if (product?.kind === 'sound') {
    const sounds = product.sounds.map((s) => ({
      label: s.variant,
      wave: soundWaveBins(s, WAVE_BINS),
      wav: Buffer.from(s.wav).toString('base64'),
    }));
    return { ...base, sounds };
  }
  if (product?.kind === 'vfx') return { ...base, vfx: projectVfxPayload(product) };
  return base;
};

/** The top view of a world, drawn as `render` draws it; without Chrome the facts stand alone. */
const worldPicture = async (
  prepared: Prepared,
  signal: AbortSignal,
): Promise<Pick<DevView, 'png'>> => {
  const world = prepared.worldView!;
  const { view, gif } = world.selections.get('default')!;
  const top = { ...view, camera: 'top' as const };
  const asset = { ...prepared, worldView: { ...world, selections: new Map() } };
  asset.worldView.selections.set('default', { view: top, gif });
  try {
    return await withChromeRenderer(signal, async (renderer) => {
      const media = await renderMedia(asset, 'default', renderer, signal);
      return { png: Buffer.from(media.bytes).toString('base64') };
    });
  } catch (error) {
    if (error instanceof BuildFailure && error.code === 'capture.browser') return {};
    assertObservationActive(signal);
    throw error;
  }
};

/** Compiles one narrowed single-entry snapshot into its viewer payload (runs in a worker). */
export const buildDevView = async (
  input: string,
  snapshot: Snapshot,
  signal: AbortSignal,
): Promise<DevView> => {
  const prepared = await prepareObservation(
    snapshot,
    singleWorldEntry(snapshot) ? { previewViews: ['default'] } : { devView: true },
    signal,
  );
  const product = prepared.product;
  const inspectRefs = collectInspectRefs(snapshot.files, {
    document: prepared.document,
    structure: product?.kind === 'structure' ? product.structure : undefined,
  });
  const base = {
    ok: true as const,
    kind: prepared.kind,
    entry:
      product?.entry.entryName ?? prepared.products?.[0]?.entry.entryName ?? path.basename(input),
    auditScore: computeAuditScore(prepared),
    diagnostics: [] as [],
    inspectRefs,
  };
  if (!prepared.worldView) return attachViewerPayload(base, prepared);
  return { ...base, facts: prepared.worldView.facts, ...(await worldPicture(prepared, signal)) };
};
