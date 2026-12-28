/** The light a build bakes into the vertices of a world, as its writer and every reader take it. */

/** glTF attribute name of the build-time chunk light bake; no engine binds it implicitly. */
export const WORLD_LIGHT_ST_ATTRIBUTE = '_LIGHT_ST';

/**
 * Light samples are step indices. Tint is 1 + index * tintStep per channel.
 * Block irradiance is measured in 1 / blockLightSubdivisions level steps.
 * The vertex shader restores the four normalized samples before interpolation.
 */
export interface WorldLightBakeSpec {
  readonly tintLevels: number;
  readonly tintStep: number;
  readonly blockLightLevels: number;
  readonly blockLightSubdivisions: number;
}

export const WORLD_LIGHT_BAKE: WorldLightBakeSpec = Object.freeze({
  tintLevels: 3 satisfies 1 | 2 | 3 | 4,
  tintStep: 0.175,
  blockLightLevels: 15,
  blockLightSubdivisions: 2,
});

/** glTF attribute name of the packed sky + 4-edge attribute (`VEC4` `UNSIGNED_BYTE`, normalized). */
export const WORLD_SKY_EDGE_ATTRIBUTE = '_SKY_EDGE';

/**
 * Two independent unsigned byte VEC4 views. Normalized _SKY_EDGE.xy stores sky
 * access and exposure. Its zw bytes hold four little-endian 3-bit edge kinds
 * (-U,+U,-V,+V) with zero high bits. Raw _LIGHT_ST stores packed RGB indices,
 * block light, and UV extents in metres (zero for geometry without face data).
 */
export interface WorldFaceEdgeSpec {
  readonly bitsPerEdge: number;
  readonly viewByteStride: number;
  readonly tintBits: number;
  readonly kindContinue: number;
  readonly kindConvex: number;
  readonly kindConcave: number;
  readonly kindMaterialChange: number;
  readonly kindGroundContact: number;
  readonly kindWaterContact: number;
  readonly kindOpen: number;
}

export const WORLD_FACE_EDGE: WorldFaceEdgeSpec = Object.freeze({
  bitsPerEdge: 3,
  viewByteStride: 4,
  tintBits: Math.ceil(Math.log2(WORLD_LIGHT_BAKE.tintLevels)),
  kindContinue: 0,
  kindConvex: 1,
  kindConcave: 2,
  kindMaterialChange: 3,
  kindGroundContact: 4,
  kindWaterContact: 5,
  kindOpen: 6,
});

/** Portable data groups. Each backend must explicitly declare applicability. */
export const WORLD_LIGHT_BINDINGS = {
  lightBake: {
    source: 'WORLD_LIGHT_BAKE',
    specType: 'WorldLightBakeSpec',
    values: WORLD_LIGHT_BAKE,
    engines: { three: 'required', bevy: 'required' },
  },
  lightTint: {
    source: 'WORLD_FACE_EDGE',
    specType: 'WorldFaceEdgeSpec',
    values: { tintBits: WORLD_FACE_EDGE.tintBits },
    engines: { three: 'required', bevy: 'required' },
  },
} as const;
