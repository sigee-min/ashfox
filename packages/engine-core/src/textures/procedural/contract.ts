import type { SurfaceTilePx } from '../../../../library/sdk/spec/surface';

/** Linear [0, 1] RGB color triple used during procedural surface synthesis. */
export type LinearTriple = readonly [number, number, number];

/** Per-texel continuous PBR output from a procedural material function. */
export type ProceduralTileSize = Exclude<SurfaceTilePx, 512>;

export interface TexelSample {
  readonly rgb: LinearTriple;
  readonly height: number;
  readonly roughness: number;
  readonly alpha?: number;
  readonly region?: string;
}

/** Evaluated procedural surface at target tile resolution with 4-channel PBR + AO + Height. */
export interface ProceduralSurface {
  readonly size: number;
  readonly rgba: Uint8Array;
  /** Texel displacement in metres. */
  readonly height: Float32Array;
  readonly reliefDepthM: number;
  readonly ao: Float32Array;
  /** Static concavity-derived puddle basin potential in [0, 1]; 0 on flat surfaces and ridges. */
  readonly basinPotential: Float32Array;
  readonly roughness: Float32Array;
  /** Optional per-texel metallic byte mask in [0, 255]; omitted for scalar procedural materials. */
  readonly metallicMap?: Uint8Array;
  /** Optional analytic tangent-space unit normals `[nx, ny, nz]` per texel. */
  readonly normals?: Float32Array;
  readonly metallic: number;
  readonly regions: readonly string[];
  readonly authored: { readonly height: boolean; readonly roughness: boolean };
}

/** Function sampling a periodic procedural tile at normalized `(u, v)` in `[0, 1)^2`. */
export type ProceduralTileFn = (u: number, v: number, size: ProceduralTileSize) => TexelSample;
