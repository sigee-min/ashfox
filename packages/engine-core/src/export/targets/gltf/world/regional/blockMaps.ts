/**
 * Block formats hold whole 4x4 blocks, so a model map with another side is stored at the next
 * multiple of 4: its last column and row repeat outwards and the UVs of its materials shrink by
 * the same step, which leaves every authored texel where it was. A UV outside 0 to 1 repeats its
 * map, so such a map keeps its size.
 */
import { MeshoptDecoder, MeshoptEncoder } from 'meshoptimizer';
import type { GltfDocument } from '../../contract';
import type { RegionalImage } from './arrays';

type Scale = readonly [number, number];

const stored = (side: number) => Math.ceil(side / 4) * 4;

const grow = ({ width, height, layers, ...image }: RegionalImage): RegionalImage => {
  const [w, h] = [stored(width), stored(height)];
  const out = new Uint8Array(w * h * 4);
  for (let y = 0; y < h; y++) {
    const row = Math.min(y, height - 1) * width * 4;
    out.set(layers[0]!.subarray(row, row + width * 4), y * w * 4);
    const edge = (y * w + width - 1) * 4;
    for (let x = width; x < w; x++) out.copyWithin((y * w + x) * 4, edge, edge + 4);
  }
  return { ...image, width: w, height: h, layers: [out] };
};

/** The buffer views of a model, opened to be read and rewritten. */
const openViews = (document: GltfDocument, binary: Uint8Array) => {
  const opened = new Map<number, Uint8Array>();
  return {
    opened,
    open: (at: number): Uint8Array => {
      let bytes = opened.get(at);
      if (bytes) return bytes;
      const view = document.bufferViews![at]!;
      const packed = view.extensions?.EXT_meshopt_compression;
      const { byteOffset: from = 0, byteLength } = packed ?? view;
      const source = binary.subarray(from, from + byteLength);
      if (packed) {
        const { count, byteStride, mode, filter } = packed;
        bytes = new Uint8Array(count * byteStride);
        MeshoptDecoder.decodeGltfBuffer(bytes, count, byteStride, source, mode, filter);
      } else bytes = source.slice();
      opened.set(at, bytes);
      return bytes;
    },
  };
};

/** The two numbers of each element of a UV accessor, in the format it stores. */
const uvsOf = (document: GltfDocument, index: number, open: (at: number) => Uint8Array) => {
  const accessor = document.accessors![index]!;
  const { componentType, count, byteOffset = 0 } = accessor;
  const short = componentType === 5123 && accessor.normalized === true;
  if (!short && componentType !== 5126) throw new Error('A model UV is neither unorm16 nor float');
  const bytes = open(accessor.bufferView!);
  const view = document.bufferViews![accessor.bufferView!]!;
  const width = short ? 2 : 4;
  const stride =
    view.byteStride ?? view.extensions?.EXT_meshopt_compression?.byteStride ?? 2 * width;
  const data = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const at = (i: number) => byteOffset + (i >> 1) * stride + (i & 1) * width;
  return {
    length: count * 2,
    get: (i: number) =>
      short ? data.getUint16(at(i), true) / 65535 : data.getFloat32(at(i), true),
    set: (i: number, value: number) =>
      short
        ? data.setUint16(at(i), Math.round(value * 65535), true)
        : data.setFloat32(at(i), value, true),
  };
};

/** Every drawn primitive that has UVs, by its material. */
const textured = (document: GltfDocument) =>
  (document.meshes ?? []).flatMap((mesh) =>
    mesh.primitives.flatMap(({ material, attributes }) =>
      material === undefined || attributes.TEXCOORD_0 === undefined
        ? []
        : [{ material, uv: attributes.TEXCOORD_0 }],
    ),
  );

/** The step of each material whose maps grow. The maps of one material share their UVs and size. */
const scalesOf = (
  document: GltfDocument,
  maps: readonly (readonly number[])[],
  images: readonly RegionalImage[],
  open: (at: number) => Uint8Array,
): ReadonlyMap<number, Scale> => {
  const odd = maps.map((used) => used.some((i) => images[i]!.width % 4 || images[i]!.height % 4));
  const repeated = new Set<number>();
  for (const { material, uv } of textured(document)) {
    if (!odd[material]) continue;
    const uvs = uvsOf(document, uv, open);
    for (let i = 0; i < uvs.length; i++)
      if (uvs.get(i) < 0 || uvs.get(i) > 1) maps[material]!.forEach((at) => repeated.add(at));
  }
  const scales = new Map<number, Scale>();
  for (const [material, used] of maps.entries()) {
    if (!odd[material] || used.some((at) => repeated.has(at))) continue;
    const { width, height } = images[used[0]!]!;
    if (used.some((at) => images[at]!.width !== width || images[at]!.height !== height))
      throw new Error('The maps of one model material differ in size');
    scales.set(material, [width / stored(width), height / stored(height)]);
  }
  return scales;
};

/** `maps` names the images of each material, base first. */
export const blockMaps = (
  document: GltfDocument,
  binary: Uint8Array,
  maps: readonly (readonly number[])[],
  images: readonly RegionalImage[],
) => {
  const { open, opened } = openViews(document, binary);
  const scales = scalesOf(document, maps, images, open);
  if (!scales.size) return { document, binary, images };
  const done = new Map<number, string>();
  const views = new Set<number>();
  for (const { material, uv } of textured(document)) {
    const scale = scales.get(material) ?? [1, 1];
    const held = done.get(uv);
    if (held !== undefined && held !== String(scale))
      throw new Error('One model UV stream serves maps of different sizes');
    if (held !== undefined) continue;
    done.set(uv, String(scale));
    if (!scales.has(material)) continue;
    const uvs = uvsOf(document, uv, open);
    for (let i = 0; i < uvs.length; i++) uvs.set(i, uvs.get(i) * scale[i & 1]!);
    views.add(document.accessors![uv]!.bufferView!);
  }
  const bufferViews = [...document.bufferViews!];
  const chunks = [binary];
  let length = binary.length;
  for (const at of views) {
    const view = bufferViews[at]!;
    const packed = view.extensions?.EXT_meshopt_compression;
    const bytes = packed
      ? MeshoptEncoder.encodeGltfBuffer(
          opened.get(at)!,
          packed.count,
          packed.byteStride,
          packed.mode,
        )
      : opened.get(at)!;
    const range = { byteOffset: length, byteLength: bytes.length };
    bufferViews[at] = packed
      ? {
          ...view,
          extensions: { EXT_meshopt_compression: { ...packed, ...range } },
        }
      : { ...view, ...range };
    chunks.push(bytes);
    length += bytes.length;
  }
  const joined = new Uint8Array(length);
  chunks.reduce((from, chunk) => (joined.set(chunk, from), from + chunk.length), 0);
  const scaled = new Set([...scales.keys()].flatMap((material) => maps[material]!));
  return {
    document: { ...document, bufferViews },
    binary: joined,
    images: images.map((image, at) => (scaled.has(at) ? grow(image) : image)),
  };
};
