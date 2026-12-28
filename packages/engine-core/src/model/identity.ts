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
export type CollisionBoxes = readonly {
  readonly from: Vec3;
  readonly to: Vec3;
}[];
export type UvRect = readonly [number, number, number, number];

type HorizontalAxis = readonly [axis: 0 | 2, sign: -1 | 1];
type UpAxis = readonly [axis: 1, sign: 1];

interface FrameBasis {
  readonly forward: HorizontalAxis;
  readonly up: UpAxis;
  readonly right: HorizontalAxis;
}

const UP_AXIS: UpAxis = Object.freeze([1, 1] as const);
const frameBasis = (forward: HorizontalAxis, right: HorizontalAxis): FrameBasis =>
  Object.freeze({ forward: Object.freeze(forward), up: UP_AXIS, right: Object.freeze(right) });

const FRAME_BY_FORWARD: Readonly<Record<ProjectForwardDirection, FrameBasis>> = {
  north: frameBasis([2, -1], [0, 1]),
  south: frameBasis([2, 1], [0, -1]),
  east: frameBasis([0, 1], [2, 1]),
  west: frameBasis([0, -1], [2, -1]),
};

/** Canonical outward-forward, model-right and up signed cardinal axes. */
export const projectCardinalBasis = (forward: ProjectForwardDirection): FrameBasis =>
  FRAME_BY_FORWARD[forward];

/** Model-relative projection axes: lateral increases to the right, up increases
 * upward, and the forward axis measures depth increasing away from the front.
 * Signs keep half-open raster sampling consistent through quarter-turns. */
export const resolveModelViewAxes = (forward: ProjectForwardDirection) => {
  const basis = projectCardinalBasis(forward);
  const [axis, sign] = basis.forward;
  return { lateral: basis.right, forward: [axis, sign === 1 ? -1 : 1], up: basis.up } as const;
};

export type ModelViewAxes = ReturnType<typeof resolveModelViewAxes>;
export type ModelViewAxis = ModelViewAxes[keyof ModelViewAxes];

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
