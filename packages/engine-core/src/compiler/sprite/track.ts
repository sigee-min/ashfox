import type { SpriteDocument, SpriteLayer } from '../../project/sprite/contract';
import type { SpriteAuthoringTelemetry, SpritePixelEvidence } from './contract';
import type { RasterizedSdf } from './shapes';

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

/** Counts covered pixels of a clipped layer that escape the inset clip field. */
export const recordClipOverflow = (
  draft: TelemetryDraft,
  region: RasterizedSdf,
  clipField: Float32Array,
  inset: number,
): void => {
  const [x0, y0, x1, y1] = region.bounds;
  for (let y = y0; y < y1; y += 1) {
    for (let x = x0; x < x1; x += 1) {
      const idx = y * region.width + x;
      if (region.coverage[idx]! > 0.05 && clipField[idx]! + inset > 1.5) {
        draft.clipOverflowCount += 1;
      }
    }
  }
};

/** Freezes the final stage's counters into the published telemetry record. */
export const finishTelemetry = (
  draft: TelemetryDraft,
  doc: SpriteDocument,
  rgba: Float32Array,
): SpriteAuthoringTelemetry => {
  const [width, height] = doc.item.canvas;
  let opaquePixels = 0;
  for (let o = 3; o < rgba.length; o += 4) {
    if (rgba[o]! >= 1) opaquePixels += 1;
  }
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
