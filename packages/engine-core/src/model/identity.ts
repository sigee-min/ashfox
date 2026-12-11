export type ProjectId = string;
export type EntityId = string;
export type AssetId = string;
export type ClipId = string;
export type ChannelId = string;
export type KeyframeId = string;
export type Revision = string;
export type ProjectForwardDirection = 'north' | 'south' | 'east' | 'west';
export type Vec2 = readonly [number, number];
export type Vec3 = readonly [number, number, number];
export type UvRect = readonly [number, number, number, number];

const MODEL_VIEW_AXES = {
  north: { lateral: [0, 1], forward: [2, 1], up: [1, 1] },
  south: { lateral: [0, -1], forward: [2, -1], up: [1, 1] },
  east: { lateral: [2, 1], forward: [0, -1], up: [1, 1] },
  west: { lateral: [2, -1], forward: [0, 1], up: [1, 1] },
} as const;

export type ModelViewAxes = (typeof MODEL_VIEW_AXES)[ProjectForwardDirection];
export type ModelViewAxis = ModelViewAxes[keyof ModelViewAxes];

/** Model-relative projection axes: lateral increases to the right, up increases
 * upward, and the forward axis measures depth increasing away from the front.
 * Signs keep half-open raster sampling consistent through quarter-turns. */
export const resolveModelViewAxes = (forward: ProjectForwardDirection): ModelViewAxes =>
  MODEL_VIEW_AXES[forward];

/**
 * Density is a multiplier over the Minecraft baseline of 16 texels/block.
 * Asset workspaces fix that baseline; the derived document retains a compact
 * multiplier for renderer and export APIs.
 */
const SURFACE_PIXEL_DENSITIES = [1, 2, 4, 8] as const;
export type SurfacePixelDensity = (typeof SURFACE_PIXEL_DENSITIES)[number];

export const isSurfacePixelDensity = (value: unknown): value is SurfacePixelDensity =>
  typeof value === 'number' && SURFACE_PIXEL_DENSITIES.includes(value as SurfacePixelDensity);

type JsonPrimitive = string | number | boolean | null;
export type JsonValue = JsonPrimitive | JsonValue[] | { [key: string]: JsonValue };

export interface ProjectSettings {
  /** Canonical viewing direction materialized from workspace semantics. */
  forward: ProjectForwardDirection;
  textureResolution: {
    width: number;
    height: number;
  };
  surfacePixelDensity: SurfacePixelDensity;
  coordinateSystem: {
    up: 'y';
    handedness: 'right';
    unit: 'pixel';
    rotationUnit: 'degree';
    rotationOrder: 'xyz';
  };
  crowd?: boolean;
  crowdFps?: number;
}
