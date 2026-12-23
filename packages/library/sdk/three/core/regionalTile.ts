/**
 * Turns the sections of a regional tile into what a world draws and asks.
 *
 * Owner: three/core. Every tile draws with the materials of the first one. The terrain samples the
 * KTX2 arrays of the header, so the images that a tile names for them are never read. Nothing the
 * pack holds is computed again.
 */
import * as THREE from 'three';

import type {
  RegionalDecoration,
  RegionalHeader,
  RegionalPlacement,
  RegionalTileRecord,
} from '../../spec/regionalIndex';
import { threeAdapter } from './adapter';
import type { RegionalSource } from './regionalSource';
import { decodeAshfoxSubSpans, type AshfoxSubChunkData } from './worldSubQuery';

/** Sections a tile needs to be drawn and asked; light bricks follow for the near ones. */
const TILE_SECTIONS = ['mesh', 'height', 'nav', 'sub', 'placements', 'decoration'] as const;

export const regionalTileSections = (tile: RegionalTileRecord): string[] =>
  TILE_SECTIONS.filter((name) => tile.sections[name]);

export const regionalTileBytes = (tile: RegionalTileRecord): number =>
  regionalTileSections(tile).reduce((sum, name) => sum + tile.sections[name]!.length, 0);

export interface RegionalTileData {
  /** The meshes of the tile, placed in blocks. */
  readonly root: THREE.Group;
  readonly meshes: readonly THREE.Mesh[];
  /** Half-block ticks, `z * tileBlocks + x`. */
  readonly height?: Int16Array;
  /** A bit per column, low bit first. */
  readonly nav?: Uint8Array;
  readonly sub?: AshfoxSubChunkData;
  readonly placements: readonly RegionalPlacement[];
  /** The small plants of the tile, placed like the rest; they shelter nothing. */
  readonly plants: readonly RegionalPlacement[];
  /** Bytes of the vertex and index buffers, and of the grids kept for queries. */
  readonly bytes: number;
}

/**
 * GLTFLoader wraps a view that holds several component types once for each type, and three uploads
 * every wrapper whole. Each attribute gets its own array instead, on a stride of whole words.
 */
export const separateAttributes = (geometry: THREE.BufferGeometry): void => {
  for (const [name, attribute] of Object.entries(geometry.attributes)) {
    if (!(attribute instanceof THREE.InterleavedBufferAttribute)) continue;
    const { data, itemSize, offset, normalized, count } = attribute;
    const size = data.array.BYTES_PER_ELEMENT;
    const stride = (Math.ceil((itemSize * size) / 4) * 4) / size;
    const Packed = data.array.constructor as new (length: number) => typeof data.array;
    const own = new Packed(count * stride);
    for (let at = 0; at < count; at += 1) {
      for (let c = 0; c < itemSize; c += 1) {
        own[at * stride + c] = data.array[at * data.stride + offset + c]!;
      }
    }
    const buffer = new THREE.InterleavedBuffer(own, stride);
    geometry.setAttribute(
      name,
      new THREE.InterleavedBufferAttribute(buffer, itemSize, 0, normalized),
    );
  }
};

const geometryBytes = (geometry: THREE.BufferGeometry): number => {
  const arrays = new Set<ArrayBufferView>();
  for (const attribute of Object.values(geometry.attributes)) {
    arrays.add('data' in attribute ? attribute.data.array : attribute.array);
  }
  if (geometry.index) arrays.add(geometry.index.array);
  return [...arrays].reduce((sum, array) => sum + array.byteLength, 0);
};

/** Each cell of a decoration stands in the middle of its column, on the ground of it. */
const plantsOf = (
  { tileBlocks }: Pick<RegionalHeader, 'tileBlocks'>,
  { x, z }: RegionalTileRecord,
  kinds: readonly RegionalDecoration[],
  height: Int16Array,
): RegionalPlacement[] =>
  kinds.flatMap(({ archetype, cells, turns }) =>
    cells.map((cell, at) => ({
      id: `${x}/${z}/${cell}`,
      archetype,
      x: x * tileBlocks + (cell % tileBlocks) + 0.5,
      y: height[cell]!,
      z: z * tileBlocks + Math.floor(cell / tileBlocks) + 0.5,
      turn: turns[at] as RegionalPlacement['turn'],
    })),
  );

const decoded = <T>(bytes: Uint8Array | undefined): T[] =>
  bytes ? JSON.parse(new TextDecoder().decode(bytes)) : [];

/** `arrayed` are the images, as a tile names them, that the terrain arrays stand in for. */
export const createRegionalTileReader = (source: RegionalSource, arrayed: ReadonlySet<string>) => {
  const materials = new Map<string, THREE.Material>();
  const urls = new Map<string, string>();
  const manager = new THREE.LoadingManager();
  manager.setURLModifier((url) => urls.get(url) ?? url);
  const bridge = threeAdapter().loader;
  const loader = bridge.createGltfLoader();
  bridge.attachMeshopt(loader);
  loader.manager = manager;
  // A made material gets a bare stand-in of its name, replaced after the parse: the loader copies
  // materials for each file, and a copy of the real one would encode the textures it holds.
  loader.register?.((parser) => ({
    name: 'ashfox_regional_materials',
    loadMaterial: (index: number) => {
      const { name } = parser.json.materials[index];
      if (!materials.has(name)) return null;
      return Promise.resolve(Object.assign(new THREE.MeshStandardMaterial(), { name }));
    },
    // The terrain binds its arrays in place of this texel; the material only has to have a map.
    loadTexture: (index: number) => {
      const image = parser.json.images[parser.json.textures[index].source];
      if (!arrayed.has(image.uri)) return null;
      const texel = new THREE.DataTexture(new Uint8Array([255, 255, 255, 255]), 1, 1);
      texel.needsUpdate = true;
      return Promise.resolve(texel);
    },
  }));

  /** A tile names its other images next to `tiles/`; the loader gets the verified bytes instead. */
  const openTextures = async (signal: AbortSignal): Promise<void> => {
    const images = source.index.header.textures.filter(
      ({ path }) => path.endsWith('.png') && !arrayed.has(`../${path}`),
    );
    await Promise.all(
      images.map(async (file) => {
        const bytes = await source.file(file, signal);
        urls.set(`../${file.path}`, URL.createObjectURL(new Blob([bytes], { type: 'image/png' })));
      }),
    );
  };
  const closeTextures = (): void => {
    for (const url of urls.values()) URL.revokeObjectURL(url);
    urls.clear();
  };

  const parse = async (bytes: Uint8Array<ArrayBuffer>): Promise<THREE.Mesh[]> => {
    const gltf = await loader.parseAsync!(bytes.slice().buffer, '');
    gltf.scene.updateMatrixWorld(true);
    const meshes: THREE.Mesh[] = [];
    gltf.scene.traverse((object) => {
      const mesh = object as THREE.Mesh;
      if (mesh.isMesh) meshes.push(mesh);
    });
    return meshes;
  };

  /** Until the textured material is made, tiles are parsed one after another. */
  let textured = false;
  let first: Promise<unknown> = Promise.resolve();
  const parseFirst = (
    bytes: Uint8Array<ArrayBuffer>,
    signal: AbortSignal,
  ): Promise<THREE.Mesh[]> => {
    const made = first.then(async () => {
      try {
        if (!textured) await openTextures(signal);
        const meshes = await parse(bytes);
        for (const mesh of meshes) {
          const material = mesh.material as THREE.MeshStandardMaterial;
          if (materials.has(material.name)) continue;
          materials.set(material.name, material);
          textured ||= Boolean(material.map);
        }
        return meshes;
      } finally {
        closeTextures();
      }
    });
    first = made.catch(() => undefined);
    return made;
  };

  const read = async (tile: RegionalTileRecord, signal: AbortSignal): Promise<RegionalTileData> => {
    const sections = await source.sections(tile, regionalTileSections(tile), signal);
    const mesh = sections.get('mesh')!;
    const meshes = textured ? await parse(mesh) : await parseFirst(mesh, signal);
    signal.throwIfAborted();
    const root = new THREE.Group();
    root.name = `tile_${tile.level}_${tile.x}_${tile.z}`;
    let bytes = 0;
    for (const part of meshes) {
      part.matrix.copy(part.matrixWorld);
      part.matrixAutoUpdate = false;
      const material = part.material as THREE.Material;
      // The loader hands out per-file copies of a material; every tile draws with the first one.
      if (!materials.has(material.name)) materials.set(material.name, material);
      part.material = materials.get(material.name)!;
      separateAttributes(part.geometry);
      bytes += geometryBytes(part.geometry);
      root.add(part);
    }
    const height = sections.get('height')?.slice();
    const nav = sections.get('nav')?.slice();
    const sub = sections.get('sub');
    const heights = height && new Int16Array(height.buffer);
    const decoration = decoded<RegionalDecoration>(sections.get('decoration'));
    return {
      root,
      meshes,
      ...(heights ? { height: heights } : {}),
      ...(nav ? { nav } : {}),
      ...(sub ? { sub: decodeAshfoxSubSpans(sub) } : {}),
      placements: decoded<RegionalPlacement>(sections.get('placements')),
      plants: heights ? plantsOf(source.index.header, tile, decoration, heights) : [],
      bytes: bytes + (height?.length ?? 0) + (nav?.length ?? 0) + (sub?.length ?? 0),
    };
  };

  return { read, materials };
};
