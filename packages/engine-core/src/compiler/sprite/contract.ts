import type { CanonicalTextureRaster } from '../../textures/textureRecipe/raster';
import type {
  SpriteDiagnostic,
  SpriteNineSlice,
  SpriteProfile,
} from '../../project/sprite/contract';

export interface SpritePixelEvidence {
  readonly layer: string;
  readonly op: string;
  readonly pointer: string;
  readonly material: string | null;
  readonly baseTone: number | null;
  readonly grainDelta: number;
  readonly protected: boolean;
  readonly patch: string | null;
}

export interface SpriteAuthoringTelemetry {
  readonly width: number;
  readonly height: number;
  readonly profile: SpriteProfile;
  readonly opaquePixels: number;
  readonly layerCount: number;
  readonly authoredPatternPixels: number;
  readonly outlinePixels: number;
  readonly materialCount: number;
  readonly hasRimHighlight: boolean;
  readonly clipLayerCount: number;
  readonly clipOverflowCount: number;
}

interface SpriteReceipt {
  readonly id: string;
  readonly profile: SpriteProfile;
  readonly sourceHash: string;
  readonly closureHash: string;
  readonly policy: string;
  readonly buildKey: string;
  readonly productHash: string;
  readonly pngHash: string;
  readonly width: number;
  readonly height: number;
  readonly colors: number;
  readonly bounds: readonly [number, number, number, number];
}

export interface SpriteProduct {
  readonly id: string;
  readonly profile: SpriteProfile;
  readonly nineSlice?: SpriteNineSlice;
  readonly raster: CanonicalTextureRaster;
  readonly png: Uint8Array;
  readonly stages: Readonly<Record<'silhouette' | 'shade' | 'grain', CanonicalTextureRaster>>;
  readonly evidence: readonly (SpritePixelEvidence | null)[];
  readonly telemetry: SpriteAuthoringTelemetry;
  readonly receipt: SpriteReceipt;
}

export type SpriteBuild =
  | {
      readonly ok: true;
      readonly sourceHash: string;
      readonly products: readonly SpriteProduct[];
    }
  | { readonly ok: false; readonly diagnostics: readonly SpriteDiagnostic[] };

export interface TelemetryDraft {
  readonly cells: ({ material: string; usedPattern: boolean } | null | undefined)[];
  outlinePixels: number;
  hasRimHighlight: boolean;
  clipLayerCount: number;
  clipOverflowCount: number;
}

export const SDF_EDGE_BAND = 1.5;

export const createTelemetryDraft = (): TelemetryDraft => ({
  cells: [],
  outlinePixels: 0,
  hasRimHighlight: false,
  clipLayerCount: 0,
  clipOverflowCount: 0,
});

export const beginClipLayer = (
  telemetry: TelemetryDraft,
  clipField: Float32Array | null,
  inset: number,
): ((idx: number, coverage: number) => void) | null => {
  if (!clipField) return null;
  telemetry.clipLayerCount += 1;
  return (idx: number, coverage: number): void => {
    if (coverage > 0.05 && clipField[idx]! + inset > SDF_EDGE_BAND) {
      telemetry.clipOverflowCount += 1;
    }
  };
};
