import { createLazyValue } from '../../lazy';
import type { CompiledModel } from '../../model/compiled';
import type { CubeFace, PlaneNode } from '../../model/scene';
import type { UvRect } from '../../model/identity';
import type { TextureAsset } from '../../model/texture';
import {
  rasterizeTextureSpec,
  type CanonicalTextureRaster,
} from '../../textures/textureRecipe/raster';
import { indexEyeBounds } from './eyeBounds';

export const pixelColor = (raster: CanonicalTextureRaster, offset: number) => {
  const bytes = raster.rgba;
  return (
    '#' +
    (0x1000000 + bytes.at(offset)! * 65536 + bytes.at(offset + 1)! * 256 + bytes.at(offset + 2)!)
      .toString(16)
      .slice(1)
  );
};

const sampleChart = (tex: TextureAsset, raster: CanonicalTextureRaster, uv: UvRect) => {
  const [x0, y0, x1, y1] = uv;
  const total = (x1 - x0) * (y1 - y0);
  let ones = 0,
    opaque = true;
  const visit = (record: (offset: number) => void) => {
    for (let y = y0; y < y1; y++) for (let x = x0; x < x1; x++) record((y * tex.width + x) * 4);
  };
  visit((offset) => {
    const alpha = raster.rgba.at(offset + 3)!;
    if (alpha >= 128) ones++;
    if (alpha !== 255) opaque = false;
  });
  const colors = createLazyValue((): ReadonlyMap<string, number> => {
    const histogram = new Map<string, number>();
    visit((offset) => {
      if (raster.rgba.at(offset + 3)! < 128) return;
      const color = pixelColor(raster, offset);
      histogram.set(color, (histogram.get(color) ?? 0) + 1);
    });
    return histogram;
  });
  return { tex, total, ones, opaque, colors };
};

const indexTexture = (tex: TextureAsset) => {
  const raster = createLazyValue(() => rasterizeTextureSpec(tex.width, tex.height, tex.raster!));
  const detailsOpaque = createLazyValue(
    () =>
      tex.raster!.backgroundAlpha === 255 &&
      tex.raster!.canvasDetails.every((d) => d.alpha === 255),
  );
  const masks = createLazyValue(() =>
    indexEyeBounds(
      (tex.raster!.alphaMasks ?? []).map(({ x, y, width, height }) => ({
        x0: x,
        y0: y,
        x1: x + width,
        y1: y + height,
      })),
    ),
  );
  const charts = new Map<
    string,
    { masked: boolean; sample: () => ReturnType<typeof sampleChart> }
  >();
  const chart = ([u, v, s, t]: UvRect) => {
    if (!tex.raster!.alphaMasks?.length && detailsOpaque()) return;
    const x0 = Math.max(0, Math.floor(Math.min(u, s))),
      y0 = Math.max(0, Math.floor(Math.min(v, t)));
    const x1 = Math.min(tex.width, Math.ceil(Math.max(u, s))),
      y1 = Math.min(tex.height, Math.ceil(Math.max(v, t)));
    if (x1 <= x0 || y1 <= y0) return;
    const uv: UvRect = [x0, y0, x1, y1];
    const key = uv.join(',');
    if (charts.has(key)) return charts.get(key);
    const masked = masks()(
      { x0, x1, y0, y1 },
      (m) => m.x0 < x1 && m.x1 > x0 && m.y0 < y1 && m.y1 > y0,
    );
    const result = { masked, sample: createLazyValue(() => sampleChart(tex, raster(), uv)) };
    charts.set(key, result);
    return result;
  };
  return { raster, chart, detailsOpaque };
};

// The geometry owns the cache for one audit. Texture identity distinguishes
// replacement atlases even if they reuse the same asset id and chart coordinates.
export class PaintIndex {
  readonly #indexes = new WeakMap<TextureAsset, ReturnType<typeof indexTexture>>();

  get(tex: TextureAsset) {
    let index = this.#indexes.get(tex);
    if (!index) this.#indexes.set(tex, (index = indexTexture(tex)));
    return index;
  }
}

export const createPaintIndex = () => new PaintIndex();

export const faceCoverage = (textures: CompiledModel['textures'], paint: PaintIndex) => {
  return (face: CubeFace) => {
    const tex = face.textureId === null ? undefined : textures[face.textureId];
    if (!tex?.raster) return { cutout: false, solid: false, opaque: false };
    const index = paint.get(tex);
    const crop = face.uv ? index.chart(face.uv) : undefined;
    const chart = crop && (crop.masked || !index.detailsOpaque()) ? crop.sample() : undefined;
    const cutout = chart?.opaque === false;
    const solid = face.enabled && tex.renderMode === 'default' && !cutout;
    return { cutout, solid, opaque: solid && (chart?.opaque ?? index.detailsOpaque()) };
  };
};

export const indexEyeMasks = (model: CompiledModel, paint: PaintIndex) => {
  const lookup = (id: string) => {
    const tex = model.textures[id];
    return tex?.raster ? paint.get(tex).raster() : undefined;
  };
  const chartFor = (node: PlaneNode) => {
    const { enabled, textureId, uv } = node.faces.front;
    if (!enabled || !textureId || !uv) return;
    const tex = model.textures[textureId];
    const chart = tex?.raster ? paint.get(tex).chart(uv) : undefined;
    return chart?.masked ? chart.sample() : undefined;
  };
  return { lookup, chartFor };
};
export type MaskedChartLookup = ReturnType<typeof indexEyeMasks>['chartFor'];
