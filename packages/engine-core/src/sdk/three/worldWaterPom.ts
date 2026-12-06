import { WORLD_WATER_TUNING, formatShaderFloat } from '../../settings';
import {
  THREE_POM_MAP_FRAGMENT,
  THREE_POM_METALNESS_FRAGMENT,
  THREE_POM_NORMAL_FRAGMENT,
  THREE_POM_ROUGHNESS_FRAGMENT,
  THREE_TERRAIN_ARRAY_AO_FRAG,
  THREE_TERRAIN_ARRAY_MAP_FRAG,
  THREE_TERRAIN_ARRAY_METAL_FRAG,
  THREE_TERRAIN_ARRAY_NORM_FRAG,
  THREE_TERRAIN_ARRAY_ROUGH_FRAG,
  WORLD_POM_FRAG_PARS,
  WORLD_POM_FRAG_SETUP,
  WORLD_TERRAIN_ARRAY_FRAG_PARS,
  WORLD_TERRAIN_ARRAY_FRAG_SETUP,
  WORLD_TERRAIN_ARRAY_VERT_BODY,
  WORLD_TERRAIN_ARRAY_VERT_PARS,
} from './worldPomGlsl';

const T = WORLD_WATER_TUNING;
const f = formatShaderFloat;

export { WORLD_POM_FRAG_PARS, WORLD_POM_FRAG_SETUP };

/**
 * Distance-faded Parallax Occlusion Mapping (16-25m smooth fade-out) shader chunks
 * for Three.js `MeshStandardMaterial` surfaces carrying a height map (`heightPng`).
 * Materials without a height map never receive this injection.
 */
export const ASHFOX_POM_ENABLE_UNIFORM = { value: 1 };

/** Injects distance-faded POM (`16-25m`) GLSL into a compiled Three.js `MeshStandardMaterial` shader. */
export const patchThreePomShaderSource = (fragmentShader: string): string => {
  const withPars = fragmentShader.replace(
    '#include <common>',
    `#include <common>\n${WORLD_POM_FRAG_PARS}`,
  );
  const withSetup = withPars.replace('#include <logdepthbuf_fragment>', WORLD_POM_FRAG_SETUP);
  return withSetup
    .replace('#include <map_fragment>', THREE_POM_MAP_FRAGMENT)
    .replace('#include <roughnessmap_fragment>', THREE_POM_ROUGHNESS_FRAGMENT)
    .replace('#include <metalnessmap_fragment>', THREE_POM_METALNESS_FRAGMENT)
    .replace('#include <normal_fragment_maps>', THREE_POM_NORMAL_FRAGMENT);
};

/** Patches a Three.js `MeshStandardMaterial` vertex+fragment shader for hardware `sampler2DArray`. */
export const patchThreeTerrainArrayShaderSource = (
  vertexShader: string,
  fragmentShader: string,
): { readonly vertexShader: string; readonly fragmentShader: string } => ({
  vertexShader: vertexShader
    .replace('#include <common>', `#include <common>\n${WORLD_TERRAIN_ARRAY_VERT_PARS}`)
    .replace('#include <worldpos_vertex>', WORLD_TERRAIN_ARRAY_VERT_BODY),
  fragmentShader: fragmentShader
    .replace('#include <common>', `#include <common>\n${WORLD_TERRAIN_ARRAY_FRAG_PARS}`)
    .replace('#include <logdepthbuf_fragment>', WORLD_TERRAIN_ARRAY_FRAG_SETUP)
    .replace('#include <map_fragment>', THREE_TERRAIN_ARRAY_MAP_FRAG)
    .replace('#include <roughnessmap_fragment>', THREE_TERRAIN_ARRAY_ROUGH_FRAG)
    .replace('#include <metalnessmap_fragment>', THREE_TERRAIN_ARRAY_METAL_FRAG)
    .replace('#include <normal_fragment_maps>', THREE_TERRAIN_ARRAY_NORM_FRAG)
    .replace('#include <aomap_fragment>', THREE_TERRAIN_ARRAY_AO_FRAG),
});

export interface AshfoxTerrainArrayMeta {
  readonly cols: number;
  readonly rows: number;
  readonly tilePx: number;
  readonly layerCount: number;
  readonly orientableLayers: readonly number[];
  readonly lipLayers: readonly number[];
  readonly pomDepthM?: number;
  readonly macroScaleM?: readonly [number, number];
}

/** Slices a packed RGBA sheet (`cols*tilePx` × `rows*tilePx`) into stacked `Texture2DArray` bytes. */
export const sliceAtlasToArrayBuffer = (
  rgba: Uint8ClampedArray | Uint8Array,
  srcW: number,
  srcH: number,
  cols: number,
  tilePx: number,
  layerCount: number,
): Uint8Array => {
  const layerBytes = tilePx * tilePx * 4;
  const out = new Uint8Array(layerBytes * layerCount);
  const rowStride = srcW * 4;
  const tileRowBytes = tilePx * 4;
  for (let layer = 0; layer < layerCount; layer += 1) {
    const x0 = (layer % cols) * tilePx;
    const y0 = Math.floor(layer / cols) * tilePx;
    if (x0 + tilePx > srcW || y0 + tilePx > srcH) continue;
    const dstBase = layer * layerBytes;
    for (let py = 0; py < tilePx; py += 1) {
      const srcOff = (y0 + py) * rowStride + x0 * 4;
      out.set(rgba.subarray(srcOff, srcOff + tileRowBytes), dstBase + py * tileRowBytes);
    }
  }
  return out;
};

/** Builds a 64-entry orientation mask (`1` for rotatable ground tiles, `0` for cliffs/lips). */
export const buildTerrainOrientMask = (
  orientableLayers: readonly number[],
  lipLayers: readonly number[],
): number[] => {
  const mask = new Array<number>(64).fill(0);
  const lips = new Set(lipLayers);
  for (const idx of orientableLayers) {
    if (idx >= 0 && idx < 64 && !lips.has(idx)) mask[idx] = 1;
  }
  return mask;
};

export const THREE_WORLD_POM_HELPERS = [
  `const ASHFOX_POM_FRAG_PARS = ${JSON.stringify(WORLD_POM_FRAG_PARS)};`,
  `const ASHFOX_POM_FRAG_SETUP = ${JSON.stringify(WORLD_POM_FRAG_SETUP)};`,
  `const ASHFOX_POM_MAP_FRAG = ${JSON.stringify(THREE_POM_MAP_FRAGMENT)};`,
  `const ASHFOX_POM_ROUGH_FRAG = ${JSON.stringify(THREE_POM_ROUGHNESS_FRAGMENT)};`,
  `const ASHFOX_POM_METAL_FRAG = ${JSON.stringify(THREE_POM_METALNESS_FRAGMENT)};`,
  `const ASHFOX_POM_NORM_FRAG = ${JSON.stringify(THREE_POM_NORMAL_FRAGMENT)};`,
  `const ASHFOX_ARR_VERT_PARS = ${JSON.stringify(WORLD_TERRAIN_ARRAY_VERT_PARS)};`,
  `const ASHFOX_ARR_VERT_BODY = ${JSON.stringify(WORLD_TERRAIN_ARRAY_VERT_BODY)};`,
  `const ASHFOX_ARR_FRAG_PARS = ${JSON.stringify(WORLD_TERRAIN_ARRAY_FRAG_PARS)};`,
  `const ASHFOX_ARR_FRAG_SETUP = ${JSON.stringify(WORLD_TERRAIN_ARRAY_FRAG_SETUP)};`,
  `const ASHFOX_ARR_MAP_FRAG = ${JSON.stringify(THREE_TERRAIN_ARRAY_MAP_FRAG)};`,
  `const ASHFOX_ARR_ROUGH_FRAG = ${JSON.stringify(THREE_TERRAIN_ARRAY_ROUGH_FRAG)};`,
  `const ASHFOX_ARR_METAL_FRAG = ${JSON.stringify(THREE_TERRAIN_ARRAY_METAL_FRAG)};`,
  `const ASHFOX_ARR_NORM_FRAG = ${JSON.stringify(THREE_TERRAIN_ARRAY_NORM_FRAG)};`,
  `const ASHFOX_ARR_AO_FRAG = ${JSON.stringify(THREE_TERRAIN_ARRAY_AO_FRAG)};`,
  'interface AshfoxTerrainArrayMeta { readonly cols: number; readonly rows: number; readonly tilePx: number; readonly layerCount: number; readonly orientableLayers: readonly number[]; readonly lipLayers: readonly number[]; readonly pomDepthM?: number; readonly macroScaleM?: readonly [number, number]; }',
  'interface AshfoxTerrainArrayBundle { readonly base: THREE.DataArrayTexture; readonly ormh: THREE.DataArrayTexture | null; readonly normal: THREE.DataArrayTexture | null; readonly orientMask: number[]; readonly hasOrient: boolean; readonly macroScales: readonly [number, number]; }',
  'function extractAshfoxTexPixels(tex: THREE.Texture): { readonly data: Uint8Array | Uint8ClampedArray; readonly width: number; readonly height: number } | null {',
  '  const img = tex.image as (CanvasImageSource & { data?: Uint8Array | Uint8ClampedArray; width?: number; height?: number; naturalWidth?: number; naturalHeight?: number }) | undefined;',
  '  const w = img?.width || img?.naturalWidth || 0; const h = img?.height || img?.naturalHeight || 0;',
  '  if (!img || w <= 0 || h <= 0) return null;',
  '  if (img.data) return { data: img.data, width: w, height: h };',
  '  if (typeof document === "undefined") return null;',
  '  const canvas = document.createElement("canvas"); canvas.width = w; canvas.height = h;',
  '  const ctx = canvas.getContext("2d"); if (!ctx) return null;',
  '  ctx.drawImage(img, 0, 0, w, h);',
  '  return { data: ctx.getImageData(0, 0, w, h).data, width: w, height: h };',
  '}',
  'function buildAshfoxArrayTex(tex: THREE.Texture | null | undefined, meta: AshfoxTerrainArrayMeta, srgb: boolean, root?: THREE.Object3D | null): THREE.DataArrayTexture | null {',
  '  if (!tex) return null;',
  '  const ud = (root?.userData ?? {}) as { __ashfoxArrCache?: Map<string, THREE.DataArrayTexture> };',
  '  const cache = root ? (ud.__ashfoxArrCache ??= new Map<string, THREE.DataArrayTexture>()) : null;',
  '  const img = tex.image as { src?: string } | undefined;',
  '  const key = `${img?.src || tex.uuid}|${meta.layerCount}|${meta.tilePx}|${srgb ? 1 : 0}`;',
  '  const hit = cache?.get(key); if (hit) return hit;',
  '  const px = extractAshfoxTexPixels(tex); if (!px) return null;',
  '  const { cols, tilePx, layerCount } = meta; const layerBytes = tilePx * tilePx * 4;',
  '  const buf = new Uint8Array(layerBytes * layerCount); const rowStride = px.width * 4; const tileRow = tilePx * 4;',
  '  for (let l = 0; l < layerCount; l++) { const x0 = (l % cols) * tilePx; const y0 = Math.floor(l / cols) * tilePx; if (x0 + tilePx > px.width || y0 + tilePx > px.height) continue; const db = l * layerBytes; for (let y = 0; y < tilePx; y++) { const so = (y0 + y) * rowStride + x0 * 4; buf.set(px.data.subarray(so, so + tileRow), db + y * tileRow); } }',
  '  const arr = new THREE.DataArrayTexture(buf, tilePx, tilePx, layerCount);',
  '  arr.format = THREE.RGBAFormat; arr.type = THREE.UnsignedByteType; arr.wrapS = THREE.RepeatWrapping; arr.wrapT = THREE.RepeatWrapping;',
  '  arr.minFilter = THREE.LinearMipmapLinearFilter; arr.magFilter = THREE.LinearFilter; arr.generateMipmaps = true; arr.anisotropy = 16;',
  '  arr.colorSpace = srgb ? THREE.SRGBColorSpace : THREE.NoColorSpace; arr.needsUpdate = true;',
  '  cache?.set(key, arr); return arr;',
  '}',
  'function resolveAshfoxTerrainArray(std: THREE.MeshStandardMaterial, root?: THREE.Object3D | null): AshfoxTerrainArrayBundle | null {',
  '  const meta = (std.userData as { ashfoxTerrainArray?: AshfoxTerrainArrayMeta } | undefined)?.ashfoxTerrainArray;',
  '  if (!meta || !std.map) return null;',
  '  const base = buildAshfoxArrayTex(std.map, meta, true, root); if (!base) return null;',
  '  const ormh = buildAshfoxArrayTex(std.roughnessMap, meta, false, root);',
  '  const normal = buildAshfoxArrayTex(std.normalMap, meta, false, root);',
  '  const orientMask = new Array<number>(64).fill(0); const lips = new Set(meta.lipLayers ?? []);',
  '  for (const idx of meta.orientableLayers ?? []) { if (idx >= 0 && idx < 64 && !lips.has(idx)) orientMask[idx] = 1; }',
  '  const ms = meta.macroScaleM;',
  '  return { base, ormh, normal, orientMask, hasOrient: orientMask.some((v) => v > 0.5), macroScales: [ms?.[0] ?? 24, ms?.[1] ?? 96] };',
  '}',
  'function injectAshfoxTerrainArrayShader(shader: THREE.WebGLProgramParametersWithUniforms, b: AshfoxTerrainArrayBundle): void {',
  '  Object.assign(shader.uniforms, { uAshfoxTerrainBaseArr: { value: b.base }, uAshfoxTerrainOrmhArr: { value: b.ormh ?? b.base }, uAshfoxTerrainNormArr: { value: b.normal ?? b.base }, uAshfoxHasOrmhArr: { value: b.ormh ? 1 : 0 }, uAshfoxHasNormArr: { value: b.normal ? 1 : 0 }, uAshfoxHasOrient: { value: b.hasOrient ? 1 : 0 }, uAshfoxPomEnable: ASHFOX_POM_ENABLE_UNIFORM, uAshfoxLayerOrient: { value: b.orientMask } });',
  `  shader.uniforms.uAshfoxPomScale = { value: ${f(T.pomHeightScale)} }; shader.uniforms.uAshfoxPomFadeStart = { value: ${f(T.pomFadeStartM)} }; shader.uniforms.uAshfoxPomFadeEnd = { value: ${f(T.pomFadeEndM)} };`,
  '  shader.uniforms.uAshfoxMacroScales = { value: new THREE.Vector2(b.macroScales[0], b.macroScales[1]) };',
  '  shader.vertexShader = shader.vertexShader.replace("#include <common>", "#include <common>\\n" + ASHFOX_ARR_VERT_PARS).replace("#include <worldpos_vertex>", ASHFOX_ARR_VERT_BODY);',
  '  shader.fragmentShader = shader.fragmentShader.replace("#include <common>", "#include <common>\\n" + ASHFOX_ARR_FRAG_PARS).replace("#include <logdepthbuf_fragment>", ASHFOX_ARR_FRAG_SETUP).replace("#include <map_fragment>", ASHFOX_ARR_MAP_FRAG).replace("#include <roughnessmap_fragment>", ASHFOX_ARR_ROUGH_FRAG).replace("#include <metalnessmap_fragment>", ASHFOX_ARR_METAL_FRAG).replace("#include <normal_fragment_maps>", ASHFOX_ARR_NORM_FRAG).replace("#include <aomap_fragment>", ASHFOX_ARR_AO_FRAG);',
  '}',
  'function resolveAshfoxHeightMap(std: THREE.MeshStandardMaterial, root?: THREE.Object3D | null): THREE.Texture | null {',
  '  const ud = std.userData as { ashfoxHeightMap?: THREE.Texture; heightPng?: THREE.Texture } | undefined;',
  '  if (ud?.ashfoxHeightMap instanceof THREE.Texture) return ud.ashfoxHeightMap;',
  '  if (ud?.heightPng instanceof THREE.Texture) return ud.heightPng;',
  '  if (std.displacementMap) return std.displacementMap;',
  '  if (std.bumpMap) return std.bumpMap;',
  '  if (std.name === "world_horizon") return null;',
  '  const rootTex = (root?.userData as { terrainHeightMap?: THREE.Texture } | undefined)?.terrainHeightMap;',
  '  return rootTex instanceof THREE.Texture && /terrain/i.test(std.name) ? rootTex : null;',
  '}',
  'function injectAshfoxPomShader(shader: THREE.WebGLProgramParametersWithUniforms, heightTex: THREE.Texture): void {',
  `  Object.assign(shader.uniforms, { uAshfoxHeightMap: { value: heightTex }, uAshfoxHasHeightMap: { value: 1 }, uAshfoxPomEnable: ASHFOX_POM_ENABLE_UNIFORM, uAshfoxPomScale: { value: ${f(T.pomHeightScale)} }, uAshfoxPomFadeStart: { value: ${f(T.pomFadeStartM)} }, uAshfoxPomFadeEnd: { value: ${f(T.pomFadeEndM)} } });`,
  '  shader.fragmentShader = shader.fragmentShader.replace("#include <common>", "#include <common>\\n" + ASHFOX_POM_FRAG_PARS).replace("#include <logdepthbuf_fragment>", ASHFOX_POM_FRAG_SETUP).replace("#include <map_fragment>", ASHFOX_POM_MAP_FRAG).replace("#include <roughnessmap_fragment>", ASHFOX_POM_ROUGH_FRAG).replace("#include <metalnessmap_fragment>", ASHFOX_POM_METAL_FRAG).replace("#include <normal_fragment_maps>", ASHFOX_POM_NORM_FRAG);',
  '}',
].join('\n');
