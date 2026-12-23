import type { ShapeSpec, Point, MirrorMode, SpriteMask } from '../../textures/shape/contract';
export type { Point, MirrorMode, SpriteMask } from '../../textures/shape/contract';
import { SourceInputError, type SourceInputDetail } from '../source/failure';
import type { SpriteNineSlice } from '../../sdk/gameManifest';
import type { RampPreset } from '../../textures/oklch';

export type { SpriteNineSlice };

export type SpriteProfile =
  'item' | 'tile' | 'icon' | 'decal' | 'ui_9slice' | 'crosshair' | 'hud_bar';
export const MAX_PART_SCALE = 8;
export type LightDirection =
  'top_left' | 'top' | 'top_right' | 'right' | 'bottom_right' | 'bottom' | 'bottom_left' | 'left';

export const SPRITE_PROFILES: readonly SpriteProfile[] = Object.freeze([
  'item',
  'tile',
  'icon',
  'decal',
  'ui_9slice',
  'crosshair',
  'hud_bar',
]);
export const SPRITE_SIZES = new Set<number>([64, 128, 256]);
export const DEFAULT_SPRITE_SIZE = 128;

type SpriteRamp =
  | {
      readonly mode: 'explicit';
      readonly colors:
        readonly [string, string, string] | readonly [string, string, string, string, string];
    }
  | { readonly mode: 'auto'; readonly base: string; readonly preset: RampPreset };

export interface SpriteMaterial {
  readonly id: string;
  readonly ramp: SpriteRamp;
}

/** Shading a pack declares; a shade without one is plain form shading. */
export interface SpriteFinish {
  readonly id: string;
  /** Glint sharpness, energy, and how far it takes the surface color. */
  readonly highlight?: { readonly power: number; readonly strength: number; readonly tint: number };
  /** Light carried through the grazing edge. */
  readonly transmission?: number;
  /** Cuts the surface into eight flats around a level core of this radius. */
  readonly facet?: number;
  /** Always slopes the edge, on every lit form. */
  readonly bevel?: { readonly profile: 'linear' | 'round'; readonly depth: number };
  /** Ridge along a blade spine or shade axis; `rim` rounds a flat form that has neither. */
  readonly spine?: {
    readonly spread: number;
    readonly tilt: number;
    readonly glint: number;
    readonly rim: number;
  };
  /** Shades only the edge band, with a toned groove inside it. */
  readonly band?: { readonly groove: number; readonly spread: number; readonly tone: number };
}

export type SpritePatternSpec =
  | { readonly kind: 'solid' }
  | {
      readonly kind: 'gradient';
      readonly axis: 'x' | 'y' | 'radial';
      readonly to_material?: string;
      readonly dither: boolean;
    }
  | {
      readonly kind: 'blotch';
      readonly scale: number;
      readonly density: number;
      readonly seed: number;
      readonly to_material?: string;
    }
  | {
      readonly kind: 'stripe';
      readonly axis: 'x' | 'y' | 'diag_pos' | 'diag_neg';
      readonly period: number;
      readonly width: number;
      readonly offset: number;
      readonly to_material?: string;
    }
  | {
      readonly kind: 'brick';
      readonly width: number;
      readonly height: number;
      readonly mortar: number;
      readonly stagger: number;
      readonly seed: number;
      readonly mortar_material?: string;
    }
  | {
      readonly kind: 'plank';
      readonly height: number;
      readonly joint: number;
      readonly seed: number;
      readonly mortar_material?: string;
    }
  | {
      readonly kind: 'voronoi';
      readonly cells: number;
      readonly jitter: number;
      readonly edge_width: number;
      readonly seed: number;
      readonly edge_material?: string;
    }
  | {
      readonly kind: 'dither';
      readonly mode: 'bayer';
      readonly density: number;
      readonly to_material?: string;
    }
  | {
      readonly kind: 'dither';
      readonly mode: 'cluster';
      readonly density: number;
      readonly seed: number;
      readonly to_material?: string;
    }
  | {
      readonly kind: 'crack';
      readonly count: number;
      readonly seed: number;
      readonly crack_material?: string;
    };

export interface UnlitSpriteShade {
  readonly form: 'flat';
  readonly finish?: never;
}

interface LightedShade {
  readonly light: LightDirection;
  readonly contrast: number;
  readonly specular: number;
  readonly bevel_width?: number;
  readonly axis?: readonly [Point, Point];
}

export type LitSpriteShade = LightedShade &
  (
    | { readonly form: 'round' | 'bevel' | 'cylinder' | 'facet'; readonly finish?: string }
    | { readonly form: 'flat'; readonly finish: string }
  );

export type SpriteShade = UnlitSpriteShade | LitSpriteShade;

export interface SpriteGrain {
  readonly mode: 'none' | 'clustered' | 'soft' | 'directional';
  readonly axis?: 'horizontal' | 'vertical' | 'diagonal';
  readonly amount: number;
  readonly seed: number;
}

export const DISABLED_GRAIN: SpriteGrain = Object.freeze({
  mode: 'none',
  amount: 0,
  seed: 0,
});

type WithoutClipTarget = {
  readonly clip_to?: never;
  readonly inset?: never;
};

type SpriteTargetClip = {
  readonly clip?: never;
  readonly clip_to: string;
  readonly inset?: number;
};

export type SpriteClip =
  (WithoutClipTarget & { readonly clip: 'canvas' | 'occupied' }) | SpriteTargetClip;

export type SpriteClipReference =
  SpriteTargetClip | (WithoutClipTarget & { readonly clip?: never });

export type SpriteLayer =
  | {
      readonly id: string;
      readonly op: 'fill';
      readonly material: string;
      readonly pattern: SpritePatternSpec;
      readonly grain: SpriteGrain;
      readonly alpha?: number;
    }
  | ({
      readonly id: string;
      readonly op: 'shape';
      readonly shape: ShapeSpec;
      readonly material: string;
      readonly shade: SpriteShade;
      readonly grain: SpriteGrain;
      readonly mirror: MirrorMode;
      readonly pattern?: SpritePatternSpec;
      readonly alpha?: number;
      readonly feather?: number;
    } & SpriteClip)
  | ({
      readonly id: string;
      readonly op: 'part';
      readonly mask: string;
      readonly material: string;
      readonly at: Point;
      readonly scale?: number;
      readonly shade: SpriteShade;
      readonly grain: SpriteGrain;
      readonly mirror: MirrorMode;
      readonly pattern?: SpritePatternSpec;
      readonly alpha?: number;
      readonly feather?: number;
    } & SpriteClipReference)
  | ({
      readonly id: string;
      readonly op: 'erase';
      readonly shape: ShapeSpec;
      readonly mirror: MirrorMode;
    } & SpriteClipReference)
  | {
      readonly id: string;
      readonly op: 'outline';
      readonly mode: 'sel_out' | 'dark';
      readonly strength: number;
      readonly inner_rim: boolean;
    }
  | ({
      readonly id: string;
      readonly op: 'pattern';
      readonly material: string;
      readonly pattern: SpritePatternSpec;
      readonly alpha?: number;
    } & SpriteClip);

interface SpriteItem {
  readonly id: string;
  readonly profile: SpriteProfile;
  readonly canvas: Point;
  readonly slice?: SpriteNineSlice;
  readonly layers: readonly SpriteLayer[];
}

export interface SpriteDocument {
  readonly masks: readonly SpriteMask[];
  readonly materials: readonly SpriteMaterial[];
  readonly finishes: readonly SpriteFinish[];
  readonly item: SpriteItem;
}

export type SpriteDiagnostic = SourceInputDetail;

export class SpriteInputError extends SourceInputError {
  constructor(detail: SourceInputDetail) {
    super(detail);
    this.name = 'SpriteInputError';
  }
}

export const SPRITE_POLICY = 'sprite-v3:sdf-4x4:oklch:materials:clip:tile-wrap:png-1';

export const LIGHTS: Readonly<Record<LightDirection, Point>> = Object.freeze({
  top_left: [-1, -1],
  top: [0, -1],
  top_right: [1, -1],
  right: [1, 0],
  bottom_right: [1, 1],
  bottom: [0, 1],
  bottom_left: [-1, 1],
  left: [-1, 0],
});
