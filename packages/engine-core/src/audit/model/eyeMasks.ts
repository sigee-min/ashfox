import type { CompiledModel } from '../../model/compiled';
import type { PlaneNode } from '../../model/scene';
import type { UvRect } from '../../model/identity';
import type { TextureAsset } from '../../model/texture';
import {
  rasterizeTextureSpec,
  type CanonicalTextureRaster,
} from '../../textures/textureRecipe/raster';
import { indexEyeBounds } from './eyeBounds';

const textureLookup = (model: CompiledModel) => {
  const cache = new Map<string, CanonicalTextureRaster>();
  return (id: string) => {
    const cached = cache.get(id);
    if (cached) return cached;
    const texture = model.textures[id];
    if (!texture?.raster) return;
    const raster = rasterizeTextureSpec(texture.width, texture.height, texture.raster);
    cache.set(id, raster);
    return raster;
  };
};

const indexCoverage = (tex: TextureAsset, lookup: ReturnType<typeof textureLookup>) => {
  const regions = new Map<string, number>();
  const count = (x0: number, x1: number, y0: number, y1: number) => {
    const key = [x0, x1, y0, y1].join(',');
    const hit = regions.get(key);
    if (hit !== undefined) return hit;
    const raster = lookup(tex.id)!;
    let ones = 0;
    for (let y = y0; y < y1; y++)
      for (let x = x0; x < x1; x++) {
        if (raster.rgba.at((y * tex.width + x) * 4 + 3)! >= 128) ones++;
      }
    regions.set(key, ones);
    return ones;
  };
  return count;
};

// Masks are final alpha writes. The canonical raster already resolves overlaps
// in declaration order, including opaque writes over previously erased pixels.
const indexTexture = (tex: TextureAsset, lookup: ReturnType<typeof textureLookup>) => {
  const visit = indexEyeBounds(
    (tex.raster?.alphaMasks ?? []).map(({ x, y, width, height }) => ({
      x0: x,
      y0: y,
      x1: x + width,
      y1: y + height,
    })),
  );
  const count = indexCoverage(tex, lookup);
  return ([u, v, s, t]: UvRect) => {
    const x0 = Math.max(0, Math.floor(Math.min(u, s))),
      y0 = Math.max(0, Math.floor(Math.min(v, t)));
    const x1 = Math.min(tex.width, Math.ceil(Math.max(u, s))),
      y1 = Math.min(tex.height, Math.ceil(Math.max(v, t)));
    if (x1 <= x0 || y1 <= y0) return;
    if (!visit({ x0, x1, y0, y1 }, (m) => m.x0 < x1 && m.x1 > x0 && m.y0 < y1 && m.y1 > y0)) return;
    const total = (x1 - x0) * (y1 - y0);
    const ones = count(x0, x1, y0, y1);
    return { tex, uv: [x0, y0, x1, y1] as const, total, ones, count };
  };
};

export const indexEyeMasks = (model: CompiledModel) => {
  const lookup = textureLookup(model);
  const indexes = new Map<TextureAsset, ReturnType<typeof indexTexture>>();
  const chartFor = (node: PlaneNode) => {
    const { enabled, textureId, uv } = node.faces.front;
    if (!enabled || !textureId || !uv) return;
    const tex = model.textures[textureId];
    if (!tex?.raster?.alphaMasks?.length) return;
    let index = indexes.get(tex);
    if (!index) indexes.set(tex, (index = indexTexture(tex, lookup)));
    return index(uv);
  };
  return { lookup, chartFor };
};
export type MaskedChartLookup = ReturnType<typeof indexEyeMasks>['chartFor'];
