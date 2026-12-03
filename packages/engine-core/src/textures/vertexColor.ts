import type { LinearRgb } from './colorSpace';

/**
 * The only producer of vertex color streams that reach glTF `COLOR_0`.
 *
 * Rule: a vertex color is `albedo (linear) x ambient occlusion`, plus an optional
 * coverage alpha. On untextured meshes the albedo is the surface color; on textured
 * meshes it is a linear multiplier on the base texture. Props, water, horizon, model LOD
 * and VFX never bake directional light: renderers light the surface from its normal.
 *
 * Known exception: structure meshes (`compiler/structure`) still bake a linear light
 * factor into the stream (voxel sky/block light, the `FACE_BASIS.shade` face tone and
 * interior radiosity) on top of AO. Those values are linear, but runtime lighting shades
 * the same faces again; removing that bake is a separate structure-lighting change.
 */
declare const vertexColorBrand: unique symbol;

export interface LinearVertexColors {
  readonly stride: 3 | 4;
  readonly values: ArrayLike<number>;
  readonly [vertexColorBrand]: true;
}

/**
 * Attests a stream whose every channel is already a product of linear factors (sky
 * occlusion, AO, tints declared with `linearFactor`). Producers that start from authored
 * sRGB colors must convert through `toLinear` and use `createVertexColorWriter`.
 */
export const linearVertexColors = (
  values: ArrayLike<number>,
  stride: 3 | 4,
): LinearVertexColors => {
  if (values.length % stride !== 0) {
    throw new Error(`Vertex color stream length ${values.length} is not a multiple of ${stride}.`);
  }
  return { stride, values } as LinearVertexColors;
};

/** Optional-stream form of `linearVertexColors`: empty streams carry no `COLOR_0`. */
export const optionalLinearVertexColors = (
  values: ArrayLike<number> | undefined,
  stride: 3 | 4,
): LinearVertexColors | undefined =>
  values === undefined || values.length === 0 ? undefined : linearVertexColors(values, stride);

export interface VertexColorWriter {
  /** Appends one vertex: `albedo x ao` (ao is a linear brightness factor) and alpha. */
  corner(albedo: LinearRgb, ao?: number, alpha?: number): void;
  /** Appends `count` copies of one vertex. */
  repeat(count: number, albedo: LinearRgb, ao?: number, alpha?: number): void;
  finish(): LinearVertexColors;
}

export const createVertexColorWriter = (stride: 3 | 4): VertexColorWriter => {
  const values: number[] = [];
  const corner = (albedo: LinearRgb, ao = 1, alpha = 1): void => {
    values.push(albedo[0] * ao, albedo[1] * ao, albedo[2] * ao);
    if (stride === 4) values.push(alpha);
  };
  return {
    corner,
    repeat: (count, albedo, ao, alpha) => {
      for (let i = 0; i < count; i += 1) corner(albedo, ao, alpha);
    },
    finish: () => linearVertexColors(values, stride),
  };
};
