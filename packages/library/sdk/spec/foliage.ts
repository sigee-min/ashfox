/** Both 160px ground slots (128px + 16px gutter) and 16px leaf tiles end on a 16px boundary.
 * Texture alpha stores linear area coverage, RGB is sRGB decoded to linear by the texture unit. */
export const FOLIAGE_MAX_LOD = 4;
export const FOLIAGE_CUTOFF = 0.5;

/** Padded bilinear mip sampling blended in premultiplied alpha space, returning straight albedo. */
export function foliageSampler(): string {
  return `
vec4 ashfoxFoliageLevel(vec2 pixels, float level) {
  vec2 levelUv = pixels / vec2(textureSize(map, 0));
  return textureLod(map, levelUv, level);
}
vec4 ashfoxFoliageSample(vec2 atlasUv) {
  vec2 pixels = atlasUv * vec2(textureSize(map, 0));
  float footprint = max(length(dFdx(pixels)), length(dFdy(pixels)));
  float lod = min(log2(max(footprint, 1.0)), ${FOLIAGE_MAX_LOD}.0);
  float lo = floor(lod);
  vec4 a = ashfoxFoliageLevel(pixels, lo);
  vec4 b = ashfoxFoliageLevel(pixels, ceil(lod));
  float coverage = mix(a.a, b.a, lod - lo);
  vec3 rgb = mix(a.rgb * a.a, b.rgb * b.a, lod - lo);
  return vec4(rgb / max(coverage, 0.00001), coverage);
}`;
}
