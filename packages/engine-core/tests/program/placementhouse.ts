import assert from 'node:assert/strict';
import { testStructureCatalog } from '../support/look';
import { compileStructureUnits, parseStructureSource } from '../../src';
import type { WorldProduct } from '../../src/compiler/world/contract';
import { buildWorldGltfBundle } from '../../src/export/targets/gltf/world/worldGltf';
import { buildStructureGlbBytes } from '../../src';
import { parseGlb, chunkTerrainMesh } from './blockglb';
import { parseGlbJson } from '../support/worldgltf';
import { decodePngBytesRgba } from '../../src/audit/raster/pngDecode';

export function checkHouseTextures(structure: ReturnType<typeof house>, world: WorldProduct) {
  const bytes = buildStructureGlbBytes(structure, { includeLods: false });
  const { doc, bin } = parseGlb(bytes);
  const images = (parseGlbJson(bytes) as { images: { bufferView: number }[] }).images.map(
    ({ bufferView }) => {
      const view = doc.bufferViews[bufferView]!;
      return decodePngBytesRgba(
        new Uint8Array(bin.buffer, bin.byteOffset + (view.byteOffset ?? 0), view.byteLength),
      )!;
    },
  );
  const bundle = buildWorldGltfBundle(world);
  const glb = bundle.chunks[0]!.glbBytes;
  const mesh = chunkTerrainMesh(glb, 0, 0, 0);
  const layers = new Set<number>();
  for (let i = 1; i < mesh.uv1.length; i += 2) layers.add(Math.round(mesh.uv1[i]! * 255));
  const chunk = parseGlbJson(glb) as {
    images: { name: string; uri: string }[];
    materials: { extras?: { ashfoxTerrainArray?: { cols: number; tilePx: number } } }[];
  };
  const { cols, tilePx: n } = chunk.materials
    .map((m) => m.extras?.ashfoxTerrainArray)
    .find(Boolean)!;
  for (const name of ['terrain_base', 'terrain_normal', 'terrain_mr']) {
    const uri = chunk.images.find((i) => i.name === name)!.uri;
    const png = decodePngBytesRgba(bundle.textures.find((t) => t.path === 'chunks/' + uri)!.bytes)!;
    for (const id of ['ArchStoneBrickSurface', 'Block_oak_planks']) {
      const layer = bundle.surfaceIds.indexOf(id);
      assert.ok(layers.has(layer), id);
      const start = (Math.floor(layer / cols) * png.width + (layer % cols)) * n * 4;
      const rows = Array.from({ length: n }, (_, y) => {
        const offset = start + y * png.width * 4;
        const row = Buffer.from(png.rgba.subarray(offset, offset + n * 4));
        // ORMH alpha is normalized to the maximum relief in each standalone sheet.
        if (name === 'terrain_mr') for (let i = 3; i < row.length; i += 4) row[i] = 255;
        return row;
      });
      assert.ok(
        images.some((image) => {
          const pixels = Buffer.from(image.rgba);
          if (name === 'terrain_mr') for (let i = 3; i < pixels.length; i += 4) pixels[i] = 255;
          for (
            let pos = pixels.indexOf(rows[0]!);
            pos >= 0;
            pos = pixels.indexOf(rows[0]!, pos + 4)
          ) {
            if (
              rows.every((row, y) =>
                row.equals(
                  pixels.subarray(pos + y * image.width * 4, pos + y * image.width * 4 + n * 4),
                ),
              )
            )
              return true;
          }
          return false;
        }),
        id + ' ' + name,
      );
    }
  }
}
export const house = (id: string, w: number, d: number) => {
  const file = `${id}.ashfox`;
  const unit = parseStructureSource(
    `ashfox 1
structure ${id} {
  size = (${w}b, 5b, ${d}b);
  palette {
    stone = "minecraft:stone_bricks";
    door = "minecraft:oak_door[facing=south,half=lower,hinge=left,open=false]";
  }
  floor main {
    y = 0b; height = 4b;
    room hall {
      from = (0b, 0b); size = (${w}b, ${d}b); kind = living;
      floor = stone; wall = stone; ceiling = stone;
    }
    facade hall.south { door { at = center; width = 1b; height = 2b; block = door; } }
  }
}`,
    file,
  );
  return compileStructureUnits(
    testStructureCatalog,
    file,
    new Map([[file, unit]]),
    {},
    (_owner, spec) => spec,
  );
};
