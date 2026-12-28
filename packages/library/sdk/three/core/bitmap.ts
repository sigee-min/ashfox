import { isSafeWorldDeliveryPath } from '../../spec/worldDelivery';
import * as THREE from 'three';
import { measureBitmap, readUiTokens, checkUiPages, type UiTokens } from '../../spec/bitmap';
import type { SpriteRect } from '../../spec/spriteAtlas';
import type { GameAssetsWire, GameFileWire } from '../../spec/gameManifest';
import type { AshfoxSpriteAtlas } from './spriteTypes';

type BitmapRun = ReturnType<typeof measureBitmap>;
interface BitmapPlacement {
  run: BitmapRun;
  x: number;
  y: number;
  scale: number;
  tint?: THREE.ColorRepresentation;
  clip?: SpriteRect;
}
export interface AshfoxUi {
  readonly tokens: UiTokens;
  readonly atlas: AshfoxSpriteAtlas;
  measure(font: string, text: string): BitmapRun;
  /**
   * Top-left physical pixels, orthographic camera with Y up.
   * Hosts detach meshes and dispose their geometry on replacement or unload, and call loadUi
   * again in onAssetUpdated after hot reload invalidates the shared materials and textures.
   */
  draw(
    labels: readonly BitmapPlacement[],
  ): THREE.Mesh<THREE.BufferGeometry, THREE.MeshBasicMaterial[]>;
}
function bitmapMesh(
  labels: readonly BitmapPlacement[],
  pages: ReadonlyMap<string, number>,
  materials: THREE.MeshBasicMaterial[],
) {
  const geometry = new THREE.BufferGeometry();
  const positions: number[] = [],
    uvs: number[] = [],
    colors: number[] = [],
    indices: number[] = [];
  for (const { run, x, y, scale, tint, clip } of labels) {
    if (!Number.isSafeInteger(scale) || scale < 1) throw new Error('Invalid bitmap scale');
    const color = new THREE.Color(tint ?? 0xffffff);
    const [minX, minY, maxX, maxY] = clip
      ? [clip.x, clip.y, clip.x + clip.w, clip.y + clip.h]
      : [-Infinity, -Infinity, Infinity, Infinity];
    for (const g of run.ink) {
      const page = pages.get(g.page);
      if (page === undefined) throw new Error('Unknown bitmap page');
      const image = materials[page]!.map!.image as {
        width: number;
        height: number;
      };
      const p = g.source,
        left = x + g.x * scale,
        top = y + g.y * scale;
      const x0 = Math.max(left, minX),
        y0 = Math.max(top, minY);
      const x1 = Math.min(left + p.w * scale, maxX),
        y1 = Math.min(top + p.h * scale, maxY);
      if (x0 >= x1 || y0 >= y1) continue;
      const base = positions.length / 3;
      for (const [a, b] of [
        [x0, y0],
        [x0, y1],
        [x1, y1],
        [x1, y0],
      ] as const) {
        positions.push(a, -b, 0);
        uvs.push(
          (p.x + (a - left) / scale) / image.width,
          1 - (p.y + (b - top) / scale) / image.height,
        );
        colors.push(color.r, color.g, color.b);
      }
      const last = geometry.groups.at(-1);
      if (last?.materialIndex === page) last.count += 6;
      else geometry.addGroup(indices.length, 6, page);
      indices.push(base, base + 1, base + 2, base, base + 2, base + 3);
    }
  }
  geometry.setIndex(indices);
  geometry.setAttribute('position', new THREE.Float32BufferAttribute(positions, 3));
  geometry.setAttribute('uv', new THREE.Float32BufferAttribute(uvs, 2));
  geometry.setAttribute('color', new THREE.Float32BufferAttribute(colors, 3));
  const mesh = new THREE.Mesh(geometry, materials);
  mesh.renderOrder = 1;
  return mesh;
}
export async function loadBitmapProduct(
  manifest: GameAssetsWire,
  value: unknown,
  atlas: AshfoxSpriteAtlas,
  load: (file: GameFileWire) => Promise<THREE.Texture>,
) {
  const materials: THREE.MeshBasicMaterial[] = [];
  const dispose = () => {
    atlas.texture.dispose();
    for (const m of materials) {
      m.map!.dispose();
      m.dispose();
    }
  };
  try {
    const { tokens, fonts } = readUiTokens(value, manifest.spriteAtlas!.manifest.path, atlas.doc);
    const pages = new Map<string, number>(),
      sizes = new Map<string, { width: number; height: number }>();
    const files = new Map(manifest.sharedTextures?.map((f) => [f.path, f]));
    for (const { face } of fonts.values()) {
      for (const path of face.pages) {
        if (pages.has(path)) continue;
        const file = files.get(path);
        if (
          !file ||
          !path.startsWith('shared/fonts/') ||
          path.includes('%') ||
          !isSafeWorldDeliveryPath(path)
        )
          throw new Error('Missing UI page ' + path);
        const map = await load(file);
        pages.set(path, materials.length);
        materials.push(
          new THREE.MeshBasicMaterial({
            map,
            vertexColors: true,
            transparent: true,
            depthTest: false,
            depthWrite: false,
            toneMapped: false,
          }),
        );
        sizes.set(path, map.image as { width: number; height: number });
      }
      checkUiPages(face, sizes);
    }
    const ui: AshfoxUi = {
      tokens,
      atlas,
      measure(id, text) {
        const font = fonts.get(id);
        if (!font) throw new Error('Unknown UI font ' + id);
        return measureBitmap(font, text);
      },
      draw: (labels) => bitmapMesh(labels, pages, materials),
    };
    return { ui, dispose };
  } catch (error) {
    dispose();
    throw error;
  }
}
