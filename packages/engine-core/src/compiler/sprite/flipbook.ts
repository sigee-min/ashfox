import { canonicalJsonString } from '../../canonicalJson';
import type { SpriteDocument } from '../../project/sprite/contract';
import { sha256ByteDigest } from '../../provenance/digest';
import { encodeCanonicalPng } from '../../textures/textureRecipe/png';
import { canonicalRgbaBackingBuffer } from '../../textures/textureRecipe/raster';
import type { SpriteProduct } from './contract';
import { bleedTransparentRgb } from './raster';
import { rasterizeIndexed } from './rasterIndexed';

type Frame = SpriteProduct['frames'][number];

function paint(doc: SpriteDocument, file: string) {
  const painted = rasterizeIndexed(doc, file);
  const raster = bleedTransparentRgb(painted.raster);
  return { ...painted, raster, png: encodeCanonicalPng(raster) };
}

/** Keep the first declared pose for preview. Equal pixels can still carry different sockets. */
export function compileFlipbook(
  doc: SpriteDocument,
  file: string,
  coverage: (
    bytes: Uint8Array,
    width: number,
    height: number,
  ) => Pick<SpriteProduct['receipt'], 'colors' | 'bounds'> & { visible: number },
): Pick<SpriteProduct, 'frames' | 'clips'> & {
  preview: ReturnType<typeof paint>;
  summary: ReturnType<typeof coverage>;
} {
  const { item } = doc;
  const [width, height] = item.canvas;
  const aliases = new Map<string, string>();
  const unique = new Map<string, Frame>();
  const pixels = new Map<string, Uint8Array>();
  let preview: ReturnType<typeof paint> | undefined;
  let summary: ReturnType<typeof coverage> | undefined;
  for (const pose of doc.frames.length ? doc.frames : [item]) {
    const final = paint(
      { ...doc, item: { ...item, layers: pose.layers, anchors: pose.anchors } },
      file,
    );
    const bytes = canonicalRgbaBackingBuffer(final.raster.rgba) ?? final.raster.rgba.copy();
    const stats = coverage(bytes, width, height);
    preview ??= final;
    summary ??= stats;
    const sockets = Object.fromEntries(
      pose.anchors.map(({ id, at: [x, y] }) => [id, { x: x + 0.5, y: y + 0.5 }]),
    );
    const geometry = {
      sprite: item.id,
      width,
      height,
      bounds: stats.bounds,
      pivot: { x: width / 2, y: height / 2 },
      sockets,
      hitboxes: item.hitboxes,
      ...(item.layout ? { layout: item.layout } : {}),
      ...(item.slice ? { nineSlice: item.slice } : {}),
    };
    const hash = sha256ByteDigest(final.png);
    const key = hash + canonicalJsonString(geometry);
    if (!pixels.has(hash)) pixels.set(hash, final.png);
    if (!unique.has(key)) unique.set(key, { ...geometry, id: pose.id, png: pixels.get(hash)! });
    aliases.set(pose.id, unique.get(key)!.id);
  }
  const clips = Object.fromEntries(
    Object.entries(doc.clips).map(([name, clip]) => [
      name,
      {
        ...clip,
        frames: clip.frames.map(({ frame, duration }) => ({
          frame: aliases.get(frame)!,
          duration,
        })),
      },
    ]),
  );
  return { preview: preview!, summary: summary!, frames: [...unique.values()], clips };
}
