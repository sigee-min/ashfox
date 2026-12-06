import worldPomRaw from './shaders/worldPom.glsl';
import { parseGlslSections } from './glslSections';
import { buildPomTuningHeader } from './shaderHeaders';
import { SDK_DEFAULT_WATER_TUNING, type AshfoxWaterTuningSpec } from './tuning';

export interface PlanarReflPose {
  readonly position: readonly [number, number, number];
  readonly target: readonly [number, number, number];
  readonly up: readonly [number, number, number];
}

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

const POM_SECTIONS = parseGlslSections(worldPomRaw);

export const ASHFOX_POM_ENABLE_UNIFORM = { value: 1 };

export const WORLD_POM_FRAG_PARS = POM_SECTIONS.pom_frag_pars!;
export const WORLD_POM_FRAG_SETUP = POM_SECTIONS.pom_frag_setup!;
export const THREE_POM_MAP_FRAGMENT = POM_SECTIONS.pom_map_frag!;
export const THREE_POM_ROUGHNESS_FRAGMENT = POM_SECTIONS.pom_rough_frag!;
export const THREE_POM_METALNESS_FRAGMENT = POM_SECTIONS.pom_metal_frag!;
export const THREE_POM_NORMAL_FRAGMENT = POM_SECTIONS.pom_norm_frag!;
export const WORLD_TERRAIN_ARRAY_VERT_PARS = POM_SECTIONS.arr_vert_pars!;
export const WORLD_TERRAIN_ARRAY_VERT_BODY = POM_SECTIONS.arr_vert_body!;
export const WORLD_TERRAIN_ARRAY_FRAG_PARS_BASE = POM_SECTIONS.arr_frag_pars!;
export const WORLD_TERRAIN_ARRAY_FRAG_SETUP = POM_SECTIONS.arr_frag_setup!;
export const THREE_TERRAIN_ARRAY_MAP_FRAG = POM_SECTIONS.arr_map_frag!;
export const THREE_TERRAIN_ARRAY_ROUGH_FRAG = POM_SECTIONS.arr_rough_frag!;
export const THREE_TERRAIN_ARRAY_METAL_FRAG = POM_SECTIONS.arr_metal_frag!;
export const THREE_TERRAIN_ARRAY_NORM_BEGIN_FRAG = POM_SECTIONS.arr_norm_begin_frag!;
export const THREE_TERRAIN_ARRAY_NORM_FRAG = POM_SECTIONS.arr_norm_frag!;
export const THREE_TERRAIN_ARRAY_AO_FRAG = POM_SECTIONS.arr_ao_frag!;

export function computeReflectedCameraPose(
  camPos: readonly [number, number, number],
  camForward: readonly [number, number, number],
  camUp: readonly [number, number, number],
  waterY: number,
): PlanarReflPose {
  const py = 2 * waterY - camPos[1];
  const tx = camPos[0] + camForward[0];
  const ty = 2 * waterY - (camPos[1] + camForward[1]);
  const tz = camPos[2] + camForward[2];
  return {
    position: [camPos[0], py, camPos[2]],
    target: [tx, ty, tz],
    up: [camUp[0], -camUp[1], camUp[2]],
  };
}

export function applyObliqueClipToProjArray(
  m: number[] | Float32Array,
  viewPlane: readonly [number, number, number, number],
  clipBias = 0,
): boolean {
  const [cx, cy, cz, cw] = viewPlane;
  const p0 = m[0]!;
  const p5 = m[5]!;
  const p14 = m[14]!;
  if (Math.abs(p0) < 1e-8 || Math.abs(p5) < 1e-8 || Math.abs(p14) < 1e-8) return false;
  const qx = (Math.sign(cx) + m[8]!) / p0;
  const qy = (Math.sign(cy) + m[9]!) / p5;
  const qz = -1;
  const qw = (1 + m[10]!) / p14;
  const dot = cx * qx + cy * qy + cz * qz + cw * qw;
  if (!Number.isFinite(dot) || Math.abs(dot) < 1e-5) return false;
  const scale = 2.0 / dot;
  m[2] = cx * scale;
  m[6] = cy * scale;
  m[10] = cz * scale + 1.0 - clipBias;
  m[14] = cw * scale;
  return true;
}

export function computeUnderwaterBlend(
  camY: number,
  waterY: number,
  inWaterColumn: boolean,
): number {
  if (!inWaterColumn) return 0;
  const edge0 = waterY + 0.08;
  const edge1 = waterY - 0.12;
  const t = Math.max(0, Math.min(1, (camY - edge0) / (edge1 - edge0)));
  return t * t * (3 - 2 * t);
}

export function patchThreePomShaderSource(fragmentShader: string): string {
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
}

export function patchThreeTerrainArrayShaderSource(
  vertexShader: string,
  fragmentShader: string,
  waterTuning: AshfoxWaterTuningSpec = SDK_DEFAULT_WATER_TUNING,
): { readonly vertexShader: string; readonly fragmentShader: string } {
  const fragPars = `${buildPomTuningHeader(waterTuning)}${WORLD_TERRAIN_ARRAY_FRAG_PARS_BASE}`;
  return {
    vertexShader: vertexShader
      .replace('#include <common>', `#include <common>\n${WORLD_TERRAIN_ARRAY_VERT_PARS}`)
      .replace('#include <worldpos_vertex>', WORLD_TERRAIN_ARRAY_VERT_BODY),
    fragmentShader: fragmentShader
      .replace('#include <common>', `#include <common>\n${fragPars}`)
      .replace('#include <logdepthbuf_fragment>', WORLD_TERRAIN_ARRAY_FRAG_SETUP)
      .replace('#include <map_fragment>', THREE_TERRAIN_ARRAY_MAP_FRAG)
      .replace('#include <roughnessmap_fragment>', THREE_TERRAIN_ARRAY_ROUGH_FRAG)
      .replace('#include <metalnessmap_fragment>', THREE_TERRAIN_ARRAY_METAL_FRAG)
      .replace('#include <normal_fragment_begin>', THREE_TERRAIN_ARRAY_NORM_BEGIN_FRAG)
      .replace('#include <normal_fragment_maps>', THREE_TERRAIN_ARRAY_NORM_FRAG)
      .replace('#include <aomap_fragment>', THREE_TERRAIN_ARRAY_AO_FRAG),
  };
}

export function sliceAtlasToArrayBuffer(
  rgba: Uint8ClampedArray | Uint8Array,
  srcW: number,
  srcH: number,
  cols: number,
  tilePx: number,
  layerCount: number,
): Uint8Array {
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
}

export function buildTerrainOrientMask(
  orientableLayers: readonly number[],
  lipLayers: readonly number[],
): readonly [number, number] {
  let lo = 0;
  let hi = 0;
  const lips = new Set(lipLayers);
  for (const idx of orientableLayers) {
    if (idx < 0 || idx >= 64 || lips.has(idx)) continue;
    if (idx < 32) lo |= 1 << idx;
    else hi |= 1 << (idx - 32);
  }
  return [lo | 0, hi | 0];
}
