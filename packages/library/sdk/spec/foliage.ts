/** Both 80px ground slots and 16px leaf tiles end on a 16px boundary.
 * The next box-filter level mixes slots. Texture alpha stores linear area
 * coverage, RGB is sRGB decoded to linear by the texture unit. */
export const FOLIAGE_MAX_LOD = 4;
export const FOLIAGE_CUTOFF = 0.5;

/** Use explicit texel centres even with a host-supplied bilinear sampler.
 * Blend adjacent levels in premultiplied space, returning straight albedo. */
export function foliageSampler(target: 'three' | 'godot' | 'unity'): string {
  const unity = target === 'unity';
  const vec = unity ? 'float' : 'vec';
  const dx = unity ? 'ddx' : 'dFdx',
    dy = unity ? 'ddy' : 'dFdy';
  const blend = unity ? 'lerp' : 'mix';
  const tex = target === 'three' ? 'map' : target === 'godot' ? 'albedo_tex' : '_MainTex';
  const size = unity ? '_MainTex_TexelSize.zw' : `vec2(textureSize(${tex}, 0))`;
  const fetch = unity
    ? 'tex2Dlod(_MainTex, float4(centerUv, 0.0, level))'
    : `textureLod(${tex}, centerUv, level)`;
  return `
${unity ? 'float4 _MainTex_TexelSize;' : ''}
${vec}4 ashfoxFoliageLevel(${vec}2 pixels, float level) {
  float scale = exp2(level);
  ${vec}2 centerUv = (floor(pixels / scale) + 0.5) * scale / ${size};
  return ${fetch};
}
${vec}4 ashfoxFoliageSample(${vec}2 atlasUv) {
  ${vec}2 pixels = atlasUv * ${size};
  float footprint = max(length(${dx}(pixels)), length(${dy}(pixels)));
  float lod = min(log2(max(footprint, 1.0)), ${FOLIAGE_MAX_LOD}.0);
  float lo = floor(lod);
  ${vec}4 a = ashfoxFoliageLevel(pixels, lo);
  ${vec}4 b = ashfoxFoliageLevel(pixels, ceil(lod));
  float coverage = ${blend}(a.a, b.a, lod - lo);
  ${vec}3 rgb = ${blend}(a.rgb * a.a, b.rgb * b.a, lod - lo);
  return ${vec}4(rgb / max(coverage, 0.00001), coverage);
}`;
}
