import type { SpriteDocument, SpriteLayer } from '../../project/sprite/contract';
import type { SpriteAuthoringTelemetry, SpritePixelEvidence } from './contract';

/** Mutable telemetry counters. Only the final stage owns a draft; raster-only stages hold null. */
export interface TelemetryDraft {
  authoredPatternPixels: number;
  outlinePixels: number;
  hasRimHighlight: boolean;
  clipLayerCount: number;
  clipOverflowCount: number;
  readonly materialsUsed: Set<string>;
}

export const createTelemetryDraft = (): TelemetryDraft => ({
  authoredPatternPixels: 0,
  outlinePixels: 0,
  hasRimHighlight: false,
  clipLayerCount: 0,
  clipOverflowCount: 0,
  materialsUsed: new Set(),
});

/** Creates base per-pixel provenance metadata for a sprite layer. */
export const createLayerEvidence = (layer: SpriteLayer, pointer: string): SpritePixelEvidence => ({
  layer: layer.id,
  op: layer.op,
  pointer,
  material: null,
  baseTone: null,
  grainDelta: 0,
  protected: false,
  patch: null,
});

/** Creates the provenance record for one shaded pixel owned by a layer. */
export const createPixelEvidence = (
  owner: SpritePixelEvidence,
  material: string,
  base: number,
  tone: number,
): SpritePixelEvidence => ({
  ...owner,
  material,
  baseTone: base,
  grainDelta: tone - base,
  protected: false,
});

export const recordShadedPixel = (
  draft: TelemetryDraft,
  material: string,
  usedPattern: boolean,
): void => {
  if (usedPattern) draft.authoredPatternPixels += 1;
  draft.materialsUsed.add(material);
};

export const SDF_EDGE_BAND = 1.5;

/**
 * Count each resolved clip_to once, even when it leaves no coverage. Overflow
 * counts layer-pixel pairs with more than 5% post-clip coverage outside the
 * inset field's antialiasing band, before shading, opacity or erasure.
 */
export const beginClipLayer = (
  draft: TelemetryDraft | null,
  field: Float32Array | null,
  inset: number,
): ((index: number, coverage: number) => void) | null => {
  if (!draft || !field) return null;
  draft.clipLayerCount += 1;
  return (index, coverage) => {
    if (coverage > 0.05 && field[index]! + inset > SDF_EDGE_BAND) {
      draft.clipOverflowCount += 1;
    }
  };
};

/** Freezes the final stage's counters into the published telemetry record. */
export const finishTelemetry = (
  draft: TelemetryDraft,
  doc: SpriteDocument,
  opaquePixels: number,
): SpriteAuthoringTelemetry => {
  const [width, height] = doc.item.canvas;
  return Object.freeze({
    width,
    height,
    profile: doc.item.profile,
    opaquePixels,
    layerCount: doc.item.layers.length,
    authoredPatternPixels: draft.authoredPatternPixels,
    outlinePixels: draft.outlinePixels,
    materialCount: draft.materialsUsed.size,
    hasRimHighlight: draft.hasRimHighlight,
    clipLayerCount: draft.clipLayerCount,
    clipOverflowCount: draft.clipOverflowCount,
  });
};
