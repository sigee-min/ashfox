/**
 * A structure as a regional world draws it (#3721): the exterior model, the inside that loads only
 * near a placement, the models that stand in it, and the surface tiles the two shapes show. Neither
 * shape has an image of its own; each vertex names a layer of the shared array in `COLOR_0.a`.
 */
import type {
  RegionalLayer,
  RegionalFragment,
  RegionalFragments,
  RegionalMaterialExtras,
} from '../../../../../../../packages/library/sdk/spec/regionalIndex';
import type {
  BlockRenderLayer,
  StructureBakedBatch,
  RegionalStructure,
} from '../../../../compiler/structure/contract';
import { lightFace } from '../../../../lighting/voxelLight';
import {
  buildStructureTileTextures,
  structureTileTextureId,
} from '../../../../compiler/structure/mesh/atlasSheet';
import {
  baseTileId,
  closedLeafTile,
  isClosedLeaf,
  hasMasonryCapSurface,
  masonryCapTileId,
} from '../../../../textures/surface/materials/shared';
import { surfaceOf } from '../../../../compiler/surface/surfaceLookup';
import { appendRepeatBounds } from '../../../../compiler/structure/mesh/atlasTiles';
import { structureFaceSampler } from '../../../../compiler/structure/mesh/lighting';
import { prepareStructureLightBake } from '../../../../compiler/structure/mesh/lightBake';
import {
  OUTWARD,
  structureFrameOffset,
  resolveStructureLayerMaterial,
} from '../../../../compiler/structure/spatial';
import type { MaterialPolicy } from '../../../../model/materialPolicy';
import type { SurfaceTile, TextureAsset } from '../../../../model/texture';
import { linearVertexColors } from '../../../../textures/vertexColor';
import type { RegionalTarget } from '../../../../../../library/sdk/spec/regionalIndex';
import { packedTargets } from '../ownership';
import { packedTrim } from './trim';
import type { GltfMaterial, GltfMesh, GltfNode, TriangleOwners } from '../contract';
import { appendHooksToGltfDocument } from '../hooksEmit';
import { buildGltfMaterial, buildTreeLeafBlockMaterial } from '../material/material';
import {
  computePositionsBounds,
  GltfBinaryWriter,
  normalizePositionsWithBounds,
} from '../mesh/binary';
import { encodeRegionalGlb } from '../mesh/glb';
import { compressGltfWithMeshoptSync, waitForMeshoptEncoder } from '../mesh/meshopt';
import { compileGltfPrimitive } from '../mesh/primitive';
import { computeOrthogonalTangents } from '../mesh/tangent';
import { panelBlocks } from './panels';
import {
  occupiedBricks,
  partitionFaces,
  type FaceGroup,
  type Backing,
  type Bin,
} from './fragments';

/**
 * The `uvScale` of the array: TEXCOORD_0 is a normalized uint16 whose step is 1/256 of a tile.
 * Normalized, because a glTF loader reads no other uint16 as a UV.
 */
export const ARCHETYPE_UV_UNIT_SCALE = 65535 / 256;

/** One layer of a texture array before the array has placed it. */
export interface ArrayTile {
  /** Name of the surface it was baked from. */
  readonly surface: string;
  /** Side of the square tile in texels. */
  readonly size: number;
  /** RGBA of `size * size` texels, packed as the three files of an array are. */
  readonly base: Uint8Array;
  readonly mr: Uint8Array;
  readonly normal: Uint8Array;
  readonly layer: Omit<RegionalLayer, 'borderLayer' | 'emissive'>;
  /** The layer that frames this one. */
  readonly border?: ArrayTile;
  /** Gives off the `emissiveFactor` of its material times its base texel. */
  readonly glows: boolean;
  /** Alpha test of the faces that show it; every mip keeps the coverage at this value. */
  readonly cutoff?: number;
}

/** A model standing in a structure, in the frame of the structure's own files. */
export interface StructureProp {
  readonly collision?: import('../../../../model/identity').CollisionBoxes;
  readonly occurrence?: string;
  /** The file of the model. */
  readonly source: string;
  /** Where its origin stands, in blocks. */
  readonly position: readonly [number, number, number];
  /** Yaw in degrees about +Y. */
  readonly rotation: number;
}

export interface StructureArchetype {
  readonly grid: RegionalStructure['grid'];
  readonly sky: RegionalStructure['lighting']['sky'];
  readonly bricks: ReturnType<typeof occupiedBricks>;
  readonly voxelTiles: () => ReturnType<typeof voxelTiles>;
  readonly tiles: readonly ArrayTile[];
  /** Box of the model in its own frame, in blocks. */
  readonly bounds: {
    readonly min: readonly [number, number, number];
    readonly max: readonly [number, number, number];
  };
  readonly staticShell: boolean;
  readonly leafCube: boolean;
  readonly fragments: readonly (Pick<RegionalFragment, 'id' | 'min' | 'max'> & {
    role: keyof RegionalFragments;
    encode: (
      layers: readonly number[],
      editable: boolean,
      omitted?: number,
    ) => Promise<{ bytes: Uint8Array; targets: RegionalTarget[]; trim?: Uint8Array }>;
  })[];
  readonly panels: ReturnType<typeof panelBlocks>;
  readonly props: readonly StructureProp[];
}

/** The faces of one material, as parallel streams. */
class MaterialFaces {
  owners?: TriangleOwners;
  constructor(
    readonly policy: MaterialPolicy,
    readonly foliage: boolean,
  ) {}
  glows = false;
  readonly positions: number[] = [];
  readonly normals: number[] = [];
  readonly uvs: number[] = [];
  readonly uv1: number[] = [];
  readonly colors: number[] = [];
  readonly indices: number[] = [];
  /** The tile of each vertex; a pane shows none, which is -1. */
  readonly tiles: number[] = [];
  readonly access: number[] = [];
  readonly exposure: number[] = [];
  readonly light: number[] = [];
  readonly bounds: number[] = [];
  readonly faceEdge: number[] = [];
  readonly faceSt: number[] = [];
  /** The first vertex of the second sides of two-sided faces, which come last. */
  back?: number;
}

const append = (out: number[], values: ArrayLike<number>): void => {
  for (let i = 0; i < values.length; i += 1) out.push(values[i]!);
};

/** The texels of one tile of a sheet; `scale` restores the height to the tile's own depth. */
const cut = (
  raster: { readonly width: number; readonly rgba: ArrayLike<number> },
  [x, y]: readonly [number, number],
  size: number,
  alphaScale = 1,
): Uint8Array => {
  const out = new Uint8Array(size * size * 4);
  for (let row = 0; row < size; row += 1) {
    const from = ((y + row) * raster.width + x) * 4;
    for (let i = 0; i < size * 4; i += 1) out[row * size * 4 + i] = raster.rgba[from + i]!;
  }
  if (alphaScale !== 1)
    for (let i = 3; i < out.length; i += 4)
      out[i] = Math.max(0, 255 - Math.round((255 - out[i]!) * alphaScale));
  return out;
};

const arrayTiles = new WeakMap<TextureAsset, Map<string, ArrayTile>>();

/** The tiles of the textures of one structure, each made once. */
const createTiles = (tiles: ArrayTile[] = []) => {
  const made = new Map<string, number>();
  const tileOf = (
    texture: TextureAsset,
    at: number,
    look: { readonly glows: boolean; readonly cutoff?: number },
  ): number => {
    const key = [texture.id, at, look.glows, look.cutoff].join();
    const known = made.get(key);
    if (known !== undefined) return known;
    const { surface, rect, layer } = texture.surfaceTiles![at]!;
    const { baseColor, metallicRoughness, normal, pomDepthM = 0 } = texture.pbr ?? {};
    if (!baseColor || !metallicRoughness || !normal)
      throw new Error(`Structure texture "${texture.id}" lacks a map of its surfaces`);
    const size = Math.round(rect[2] * baseColor.width);
    const origin = [
      Math.round(rect[0] * baseColor.width),
      Math.round(rect[1] * baseColor.height),
    ] as const;
    const foliage = layer.family.foliage;
    const depth = foliage ? 0 : layer.reliefDepthM!;
    const border =
      layer.borderLayer < 0
        ? undefined
        : tiles[tileOf(texture, layer.borderLayer, { ...look, glows: false })];
    const cache = arrayTiles.get(texture) ?? new Map<string, ArrayTile>();
    const tile: ArrayTile = cache.get(key) ?? {
      surface,
      size,
      base: cut(baseColor, origin, size),
      mr: cut(metallicRoughness, origin, size, depth ? pomDepthM / depth : 1),
      normal: cut(normal, origin, size),
      layer: {
        wet: !foliage && layer.wet,
        ...(layer.translucency !== undefined ? { translucency: layer.translucency } : {}),
        snow: layer.snow,
        triplanar: !foliage && layer.triplanar,
        variation: foliage ? 'none' : layer.variation,
        family: layer.family,
        connectClass: layer.connectClass!,
        reliefSteps: layer.reliefSteps!,
        reliefFadeStartM: layer.reliefFadeStartM!,
        reliefFadeEndM: layer.reliefFadeEndM!,
        patchScaleM: layer.patchScaleM!,
        fillThreshold: layer.fillThreshold!,
        wetDarkening: layer.wetDarkening!,
        wetRoughnessFloor: layer.wetRoughnessFloor!,
        wallCoating: layer.wallCoating!,
        porosity: layer.porosity!,
        reliefDepthM: depth,
      },
      glows: look.glows,
      ...(border ? { border } : {}),
      ...(look.cutoff !== undefined ? { cutoff: look.cutoff } : {}),
    };
    cache.set(key, tile);
    arrayTiles.set(texture, cache);
    made.set(key, tiles.push(tile) - 1);
    return tiles.length - 1;
  };
  return { tiles, tileOf };
};

const within = ([x, y, w, h]: SurfaceTile['rect'], u: number, v: number): boolean =>
  u >= x && v >= y && u <= x + w && v <= y + h;

/** The quads of a batch by the tile they show, their UVs counting that tile. */
const isPanel = (key: unknown): key is { readonly panel: true } =>
  !!key && typeof key === 'object' && 'panel' in key;
const quadsByTile = (
  batch: StructureBakedBatch,
  texture: TextureAsset,
  hidden: (quad: number) => boolean,
) => {
  const tiles = texture.surfaceTiles;
  if (!tiles?.length) throw new Error(`Structure texture "${texture.id}" names no surface`);
  const quads = batch.indices.length / 6;
  if (batch.positions.length !== quads * 12)
    throw new Error('Structure batch is not made of quads');
  const uvs = Float64Array.from(batch.uvs);
  const byTile = new Map<number, [number[], number[]]>();
  const add = (tile: number, quad: number): void => {
    const owner = batch.owners?.[quad];
    if (isPanel(owner)) return;
    if (tile < 0) throw new Error(`A face of "${texture.id}" lies in no surface`);
    const list = byTile.get(tile) ?? [[], []];
    byTile.set(tile, list);
    list[Number(hidden(quad))]!.push(quad);
  };
  const repeated = new Set<number>();
  for (const { start, end, rect, localUvs } of batch.repeats ?? []) {
    uvs.set(localUvs, start * 8);
    const tile = tiles.findIndex(
      ({ rect: [x, y] }) => Math.abs(x - rect.u0) < 1e-9 && Math.abs(y - rect.v0) < 1e-9,
    );
    for (let quad = start; quad < end; quad += 1) {
      add(tile, quad);
      repeated.add(quad);
    }
  }
  for (let quad = 0; quad < quads; quad += 1) {
    if (repeated.has(quad)) continue;
    // A texture of one surface repeats by itself; a sheet places each face inside one rectangle.
    let tile = 0;
    if (tiles.length > 1) {
      let [u, v] = [0, 0];
      for (let i = quad * 8; i < quad * 8 + 8; i += 2)
        [u, v] = [u + uvs[i]! / 4, v + uvs[i + 1]! / 4];
      tile = tiles.findIndex(({ rect }) => within(rect, u, v));
    }
    if (tile >= 0) {
      const [x, y, w, h] = tiles[tile]!.rect;
      for (let i = quad * 8; i < quad * 8 + 8; i += 2) {
        uvs[i] = (uvs[i]! - x) / w;
        uvs[i + 1] = (uvs[i + 1]! - y) / h;
      }
    }
    add(tile, quad);
  }
  return { uvs, byTile };
};

/** Each quad moved by whole tiles to count from zero; a tile repeats, so it shows the same. */
const fromZero = (uvs: readonly number[]): number[] => {
  const base = [0, 0];
  return uvs.map((count, i) => {
    const at = i % 8;
    if (at < 2) base[at] = Math.floor(Math.min(count, uvs[i + 2]!, uvs[i + 4]!, uvs[i + 6]!));
    return count - base[at % 2]!;
  });
};

const appendQuads = (
  faces: MaterialFaces,
  { batch, uvs: source, tile, own }: FaceGroup,
  omitted: number,
  distant: boolean,
  relief: boolean,
  rawUvs: number[],
) => {
  const baseVertex = faces.positions.length / 3;
  const uvs: number[] = [],
    uv1: number[] = [];
  for (const quad of own) {
    if (omitted && omitted & quadSide(batch, quad)) continue;
    if (!distant && !faces.foliage) trackQuad(faces, batch, quad);
    const base = faces.positions.length / 3;
    for (let i = quad * 12; i < quad * 12 + 12; i++) {
      faces.positions.push(batch.positions[i]!);
      faces.normals.push(batch.normals[i]!);
      faces.colors.push(batch.colors.length ? batch.colors[i]! : 1);
    }
    for (let i = quad * 8; i < quad * 8 + 8; i++) {
      uvs.push(source[i]!);
      if (batch.uv1) uv1.push(batch.uv1[i]!);
    }
    for (let i = quad * 6; i < quad * 6 + 6; i++)
      faces.indices.push(batch.indices[i]! - quad * 4 + base);
    faces.tiles.push(tile, tile, tile, tile);
  }
  const local = fromZero(uvs);
  const bounds: number[] = [];
  if (relief) appendRepeatBounds(bounds, local);
  join(faces, bounds, 'bounds', baseVertex);
  join(faces, uv1, 'uv1', baseVertex);
  append(faces.uvs, local);
  if (!faces.foliage) append(rawUvs, uvs);
};

/**
 * Whether a quad of an interior batch shows only from within a room: the block that owns it lies in
 * one. A lamp in a yard or on a post carries the same tag and stays outside, and so does every block
 * that glows, for its light is seen from afar. A pane of glass stands outside too, at every
 * distance.
 */
const withinRooms = (
  { grid }: RegionalStructure,
  batch: StructureBakedBatch,
  { color }: MaterialPolicy,
) => {
  const inside = batch.role === 'interior' && batch.layer !== 'emissive' && !color;
  const origin = structureFrameOffset(grid);
  return (quad: number): boolean => {
    if (!inside) return false;
    const owner = [0, 1, 2].map((axis) => {
      let middle = 0;
      for (let v = quad * 4; v < quad * 4 + 4; v += 1) middle += batch.positions[v * 3 + axis]! / 4;
      // Half a texel behind the face lies the block it belongs to.
      return Math.floor(middle - batch.normals[quad * 12 + axis]! / 32 - origin[axis]!);
    });
    return grid.rooms.some(({ from, to }) =>
      owner.every((cell, axis) => cell >= from[axis]! && cell <= to[axis]!),
    );
  };
};

/** Whether every texel of a tile, and of its frame, passes an alpha test. */
const solid = ({ base, border }: ArrayTile, threshold: number): boolean =>
  base.every((value, at) => at % 4 !== 3 || value >= threshold) &&
  (!border || solid(border, threshold));

/** One stream of two sets of faces in one; a set without it gets zeros where the other has it. */
const join = (
  into: MaterialFaces,
  values: readonly number[],
  stream: 'uv1' | 'bounds',
  had: number,
) => {
  const out = into[stream];
  if (!out.length && !values.length) return;
  const size = stream === 'uv1' ? 2 : 4;
  const start = values.length ? had : into.positions.length / 3;
  while (out.length < start * size) out.push(0);
  append(out, values);
};

/** Adds faces to faces; `turned` adds their other side, wound and facing the other way. */
const addFaces = (into: MaterialFaces, from: MaterialFaces, turned = false): void => {
  const base = into.positions.length / 3;
  for (let i = 0; i < from.indices.length; i += 3) {
    const owner = from.owners?.[i / 3];
    if (owner) (into.owners ??= [])[into.indices.length / 3] = owner;
    const b = from.indices[i + 1]! + base;
    const c = from.indices[i + 2]! + base;
    into.indices.push(from.indices[i]! + base, turned ? c : b, turned ? b : c);
  }
  for (const normal of from.normals) into.normals.push(turned ? -normal : normal);
  const streams = ['positions', 'uvs', 'colors', 'tiles', 'access', 'exposure', 'light'] as const;
  for (const stream of [...streams, 'faceEdge', 'faceSt'] as const)
    append(into[stream], from[stream]);
  join(into, from.uv1, 'uv1', base);
  join(into, from.bounds, 'bounds', base);
  into.glows ||= from.glows;
};

/**
 * One draw for the cut-out and the solid blocks of a model. A solid tile passes the alpha test at
 * every mip, for a mip averages its texels, so the test changes nothing there. A two-sided face
 * is written a second time, turned, and the material draws one side.
 */
const joinCutouts = (
  materials: readonly MaterialFaces[],
  tiles: readonly ArrayTile[],
): MaterialFaces[] => {
  const blocks = materials.filter(({ foliage, policy }) => !foliage && !policy.color);
  const cut = blocks.find(({ policy }) => policy.alphaMode === 'MASK');
  const whole = blocks.find(({ policy }) => policy.alphaMode === 'OPAQUE');
  if (!cut || !whole || whole.policy.doubleSided) return [...materials];
  const threshold = Math.ceil(cut.policy.alphaCutoff! * 255);
  if (![...new Set(whole.tiles)].every((tile) => solid(tiles[tile]!, threshold)))
    return [...materials];
  const joined = { ...whole, policy: { ...cut.policy, doubleSided: false } };
  addFaces(joined, cut);
  if (cut.policy.doubleSided) {
    joined.back = joined.positions.length / 3;
    addFaces(joined, cut, true);
  }
  return materials.flatMap((faces) => (faces === whole ? [joined] : faces === cut ? [] : [faces]));
};

/** The second side of a face reads its normal map as the back of a two-sided face does. */
const tangentsOf = ({ positions, normals, uvs, indices, back }: MaterialFaces): number[] => {
  const tangents = computeOrthogonalTangents(positions, normals, uvs, indices);
  for (let at = (back ?? tangents.length / 4) * 4; at < tangents.length; at += 4)
    for (let axis = 0; axis < 3; axis += 1) tangents[at + axis] = -tangents[at + axis]!;
  return tangents;
};

const trackQuad = (faces: MaterialFaces, batch: StructureBakedBatch, quad: number) => {
  const key = batch.owners?.[quad];
  if (!key) throw new Error('Unowned structure quad ' + batch.textureId + ' ' + quad);
  if (key === true || isPanel(key)) return;
  const owner =
    typeof key === 'string'
      ? { key, emits: batch.layer === 'emissive', exclude: true }
      : { key: key.fixture ?? '', trim: key.trim, emits: !!key.fixture, exclude: !!key.fixture };
  const t = faces.indices.length / 3;
  (faces.owners ??= [])[t] = owner;
  faces.owners[t + 1] = owner;
};

const layerKey = (surface: string, glow: boolean) => [surface, glow].join();

function renderedLayers(tiles: readonly ArrayTile[]) {
  const keys = new Map<string, { first: number; last: number }>();
  // Opaque and cutout batches can bake the same surface on different sheets.
  // Preserve their published directional order. The voxel face owns the cutout rule.
  for (const [i, t] of tiles.entries()) {
    const key = layerKey(t.surface, t.glows);
    keys.set(key, { first: keys.get(key)?.first ?? i, last: i });
  }
  return keys;
}

function tileSurface(tile: string, record: ReturnType<typeof surfaceOf>, cap: boolean) {
  if (isClosedLeaf(tile)) return closedLeafTile(record.id);
  return cap && hasMasonryCapSurface(record) ? masonryCapTileId(record.id) : record.id;
}

/** Start with the rendered tiles. Only placed, editable structures request the remaining faces. */
function voxelTiles(product: RegionalStructure, rendered: readonly ArrayTile[]) {
  const { tiles, tileOf } = createTiles([...rendered]);
  const keys = renderedLayers(rendered);
  function resolve(
    tile: string,
    mode: BlockRenderLayer,
    cap: boolean,
    foliage: boolean,
  ): { surface: string; index: number | null; tint?: string } {
    const record = surfaceOf(product, baseTileId(tile));
    const surface = record.id;
    const tileId = tileSurface(tile, record, cap);
    const glows = mode === 'emissive';
    const key = layerKey(tileId, glows);
    const pane = !glows && record.value.pane !== undefined;
    const known = keys.get(key);
    if (!pane && known)
      return { surface, index: cap && tileId === surface ? known.last : known.first };
    const id = structureTileTextureId(mode, tileId);
    const texture = buildStructureTileTextures(
      [{ layer: mode, tileId }],
      product,
      product.blockSettings,
    )[id]!;
    if (pane) {
      const tint = texture.metadata!.ashfoxPane;
      if (typeof tint !== 'string')
        throw new Error(product.id + ' missing pane tint for ' + tileId);
      return { surface, index: null, tint };
    }
    const cutoff = isClosedLeaf(tile)
      ? undefined
      : foliage
        ? buildTreeLeafBlockMaterial(0).alphaCutoff
        : resolveStructureLayerMaterial(mode, texture).alphaCutoff;
    const border = record.value.border;
    const frame = border && resolve(border, mode === 'emissive' ? 'opaque' : mode, false, foliage);
    const index = tileOf(texture, 0, { glows, cutoff });
    if (frame && frame.index !== null)
      tiles[index] = { ...tiles[index]!, border: tiles[frame.index]! };
    keys.set(key, { first: index, last: index });
    return { surface, index };
  }
  return { tiles, resolve };
}

// Regional arrays repeat each block's texture even when a shell rectangle spans
// several cells. The first two edges determine which dimension follows each UV.
function repeatCrown(batch: StructureBakedBatch, uvs: Float64Array) {
  const p = batch.positions;
  for (let i = 0; i < p.length; i += 12) {
    const start = (i / 12) * 8;
    for (const edge of [1, 3]) {
      const j = i + 3 * edge;
      const span =
        Math.abs(p[j]! - p[i]!) + Math.abs(p[j + 1]! - p[i + 1]!) + Math.abs(p[j + 2]! - p[i + 2]!);
      if (span <= 1) continue;
      const axis = Number(uvs[start] === uvs[start + 2 * edge]);
      for (let k = start + axis; k < start + 8; k += 2)
        if (uvs[k]! > 0.5) uvs[k] = span - (1 - uvs[k]!);
    }
  }
}

function* faceGroups(
  product: RegionalStructure,
  batch: StructureBakedBatch,
  texture: TextureAsset,
  tiles: ReturnType<typeof createTiles>,
) {
  const policy = resolveStructureLayerMaterial(batch.layer, texture);
  const masked = policy.alphaMode === 'MASK' ? policy.alphaCutoff : undefined;
  const look = {
    glows: !batch.isFoliage && policy.emissiveFactor !== undefined,
    cutoff: batch.isFoliage ? buildTreeLeafBlockMaterial(0).alphaCutoff : masked,
  };
  const { alphaMode, doubleSided, opacity, color } = policy;
  const material = [!!batch.isFoliage, alphaMode, doubleSided, opacity, color].join();
  const hidden = withinRooms(product, batch, policy);
  const { uvs, byTile } = quadsByTile(batch, texture, hidden);
  if (batch === product.bakedMesh.crownShell) repeatCrown(batch, uvs);
  for (const [at, [outside, within]] of byTile) {
    const tile = policy.color
      ? -1
      : tiles.tileOf(
          texture,
          at,
          isClosedLeaf(texture.surfaceTiles![at]!.surface) ? { glows: false } : look,
        );
    const group = { batch, uvs, tile, policy, material };
    yield { group, within, outside };
  }
}

/** Assign shared layers before the writer requests either GLB. Keep only source quad references. */
const planFaces = (product: RegionalStructure) => {
  const tiles = createTiles();
  const mesh = product.bakedMesh;
  const { textures } = mesh;
  const exterior: FaceGroup[] = [];
  const interior: FaceGroup[] = [];
  const distant: FaceGroup[] = [];
  const batches = mesh.crownShell ? [...mesh.batches, mesh.crownShell] : mesh.batches;
  for (const batch of batches) {
    if (batch.indices.length === 0) continue;
    const texture = textures[batch.textureId];
    if (!texture) throw new Error(`Missing structure texture ${batch.textureId}`);
    for (const { group, within, outside } of faceGroups(product, batch, texture, tiles)) {
      if (within.length) interior.push({ ...group, own: within });
      if (outside.length) {
        const visible = { ...group, own: outside };
        if (batch !== mesh.crownShell) exterior.push(visible);
        if (!batch.isFoliage || batch === mesh.crownShell) distant.push(visible);
      }
    }
  }
  return { tiles: tiles.tiles, exterior, interior, distant };
};

/** The foliage mesher emits one full quad per exposed cell side. */
function leafCube(grid: RegionalStructure['grid'], groups: readonly FaceGroup[]) {
  return (
    !grid.originY &&
    grid.size.every((n) => n === 1) &&
    groups.length === 1 &&
    !!groups[0]!.batch.isFoliage &&
    groups[0]!.own.length === 6
  );
}

function quadSide(batch: StructureBakedBatch, quad: number) {
  const i = 12 * quad;
  const axis = batch.normals[i] ? 0 : batch.normals[i + 1] ? 1 : 2;
  return lightFace(axis, Number(batch.normals[i + axis]! > 0));
}

const expandFaces = (
  sampleLight: ReturnType<typeof prepareStructureLightBake>,
  sampleFaces: ReturnType<typeof structureFaceSampler>,
  { role, materials }: Bin,
  tiles: readonly ArrayTile[],
  omitted: number,
) => {
  const draws: MaterialFaces[] = [];
  for (const groups of materials.values()) {
    const first = groups[0]!;
    const faces = new MaterialFaces(first.policy, !!first.batch.isFoliage);
    draws.push(faces);
    const rawUvs: number[] = [];
    for (const group of groups) {
      const surface = tiles[group.tile];
      faces.glows ||= surface?.glows ?? false;
      appendQuads(faces, group, omitted, role === 'distant', !!surface?.layer.reliefDepthM, rawUvs);
    }
    if (faces.foliage) continue;
    append(faces.light, sampleLight(faces));
    const data = sampleFaces({ ...faces, uvs: rawUvs });
    for (const stream of ['access', 'exposure', 'faceEdge', 'faceSt'] as const)
      append(faces[stream], data[stream]);
  }
  return joinCutouts(draws, tiles);
};

/** Linear colour of an unlit room behind its glass. */
const DARK_ROOM = [0.02, 0.018, 0.016] as const;

/**
 * A quad facing outward on the inner side of each window opening, one batch a room: two rooms
 * switch their lamps apart, so they share no batch even in one colour.
 */
const backingsOf = ({ grid }: RegionalStructure): readonly Backing[] => {
  const origin = structureFrameOffset(grid);
  const rooms = new Map<string, Backing>();
  for (const { room, wall, from, to, glazing } of grid.openings) {
    if (!glazing?.exterior) continue;
    let backing = rooms.get(room);
    if (!backing) {
      backing = { room, positions: [], normals: [], indices: [] };
      rooms.set(room, backing);
    }
    const [nx, nz] = OUTWARD[wall];
    const axis = nx ? 0 : 2;
    const across = 2 - axis;
    const plane = from[axis] + (nx + nz > 0 ? 0 : 1) + origin[axis];
    // Counterclockwise seen from outside: along the wall as a viewer there reads it.
    const ends = [from[across] + origin[across], to[across] + 1 + origin[across]];
    if ((nx ? -nx : nz) < 0) ends.reverse();
    const base = backing.positions.length / 3;
    for (const [end, y] of [
      [0, from[1]],
      [1, from[1]],
      [1, to[1] + 1],
      [0, to[1] + 1],
    ] as const) {
      const corner = [0, y + origin[1], 0];
      corner[axis] = plane;
      corner[across] = ends[end]!;
      backing.positions.push(...corner);
      backing.normals.push(nx, 0, nz);
    }
    backing.indices.push(...[0, 1, 2, 0, 2, 3].map((i) => base + i));
  }
  return [...rooms.values()];
};

const materialOf = (name: string, faces: MaterialFaces | Backing): GltfMaterial => {
  if ('room' in faces)
    return {
      name: `${name}_backing_${faces.room}`,
      pbrMetallicRoughness: {
        baseColorFactor: [...DARK_ROOM, 1],
        metallicFactor: 0,
        roughnessFactor: 1,
      },
      extras: { ashfoxBackingRoom: faces.room } satisfies RegionalMaterialExtras,
    };
  if (faces.policy.color) return buildGltfMaterial(faces.policy, `${name}_pane`, { base: 0 });
  const extras = { ashfoxArray: 'archetype' } satisfies RegionalMaterialExtras;
  const factors = { metallicFactor: 1, roughnessFactor: 1 };
  if (faces.foliage) {
    const leaf = buildTreeLeafBlockMaterial(0);
    return { ...leaf, pbrMetallicRoughness: factors, extras: { ...leaf.extras, ...extras } };
  }
  const { alphaMode, alphaCutoff, doubleSided, opacity } = faces.policy;
  return {
    name: `${name}_${alphaMode.toLowerCase()}`,
    pbrMetallicRoughness: {
      ...factors,
      ...(opacity !== 1 ? { baseColorFactor: [1, 1, 1, opacity] } : {}),
    },
    ...(alphaMode !== 'OPAQUE' ? { alphaMode } : {}),
    ...(alphaCutoff !== undefined ? { alphaCutoff } : {}),
    ...(doubleSided ? { doubleSided } : {}),
    ...(faces.glows ? { emissiveFactor: [1, 1, 1] } : {}),
    extras,
  };
};

/** Tile counts as the fractions of `ARCHETYPE_UV_UNIT_SCALE` that the writer quantizes. */
const inUvUnits = (id: string, counts: readonly number[]): number[] =>
  counts.map((count) => {
    const unit = count / ARCHETYPE_UV_UNIT_SCALE;
    if (unit > 1) throw new Error(`A face of structure "${id}" spans over 255 tiles`);
    return unit;
  });

const writeFaces = (
  writer: GltfBinaryWriter,
  id: string,
  faces: MaterialFaces | Backing,
  layers: readonly number[],
  gltfMaterials: GltfMaterial[],
  bounds: ReturnType<typeof computePositionsBounds>,
) => {
  const material = gltfMaterials.push(materialOf(id, faces)) - 1;
  const positions = normalizePositionsWithBounds(faces.positions, bounds);
  if ('room' in faces)
    return compileGltfPrimitive(
      writer,
      positions,
      faces.normals,
      undefined,
      undefined,
      material,
      faces.indices,
    );
  const colors: number[] = [];
  for (const [vertex, tile] of faces.tiles.entries()) {
    const i = vertex * 3;
    colors.push(
      faces.colors[i]!,
      faces.colors[i + 1]!,
      faces.colors[i + 2]!,
      tile < 0 ? 1 : layers[tile]! / 255,
    );
  }
  return compileGltfPrimitive(
    writer,
    positions,
    faces.normals,
    inUvUnits(id, faces.uvs),
    undefined,
    material,
    { indices: faces.indices, owners: faces.owners?.slice() },
    linearVertexColors(colors, 4),
    tangentsOf(faces),
    faces.uv1.length ? faces.uv1 : undefined,
    undefined,
    undefined,
    faces.access.length ? faces.access : undefined,
    faces.exposure.length ? faces.exposure : undefined,
    faces.light.length ? faces.light : undefined,
    faces.bounds.length ? inUvUnits(id, faces.bounds) : undefined,
    faces.faceEdge.length ? faces.faceEdge : undefined,
    faces.faceSt.length ? faces.faceSt : undefined,
  );
};

const structureGeometry = (
  id: string,
  materials: readonly MaterialFaces[],
  layers: readonly number[],
  backings: readonly Backing[],
) => {
  const writer = new GltfBinaryWriter({ deferVertexCache: true, repeatingBounds: true });
  const meshes: GltfMesh[] = [];
  const shell = { ashfoxRole: 'structure_shell' as const, ashfoxCastShadow: true };
  const nodes: GltfNode[] = [{ name: id, extras: shell }];
  const parts = [
    [`${id}_mesh`, shell, materials.filter((faces) => !faces.foliage)],
    [
      `${id}_leaves`,
      { ashfoxRole: 'leaf_block', ashfoxCastShadow: true },
      materials.filter((faces) => faces.foliage),
    ],
    [`${id}_backing`, { ashfoxRole: 'window_backing', ashfoxCastShadow: false }, backings],
  ] as const;
  const gltfMaterials: GltfMaterial[] = [];
  const children: number[] = [];
  for (const [name, extras, own] of parts) {
    if (!own.length) continue;
    const bounds = computePositionsBounds(own.map((faces) => faces.positions));
    const primitives = own.map((faces) =>
      writeFaces(writer, id, faces, layers, gltfMaterials, bounds),
    );
    const mesh = meshes.push({ name, primitives, extras }) - 1;
    children.push(
      nodes.push({
        name,
        mesh,
        translation: [...bounds.center],
        scale: [...bounds.halfExtent],
        extras,
      }) - 1,
    );
  }
  nodes[0]!.children = children;
  return writer.assembleDocument({
    name: id,
    nodes,
    meshes,
    rootNodes: [0],
    materials: gltfMaterials,
    usesTextureTransform: false,
    usesGpuInstancing: false,
  });
};

const writeGlb = async (
  { id, hooks, grid }: Pick<RegionalStructure, 'id' | 'hooks' | 'grid'>,
  materials: readonly MaterialFaces[],
  layers: readonly number[],
  { id: fragment, role, backings }: Bin,
  editable: boolean,
  buriedLights?: readonly string[],
) => {
  await waitForMeshoptEncoder();
  const compiled = structureGeometry(id, materials, layers, backings);
  const document = appendHooksToGltfDocument(compiled.document, hooks, { unitScale: 1 });
  const packed = compressGltfWithMeshoptSync({ ...compiled, document });
  const targets =
    role === 'distant'
      ? []
      : packedTargets(packed.document, role, buriedLights).map((t) => ({ ...t, fragment }));
  const trim = editable && role !== 'distant' ? packedTrim(packed.document, grid) : undefined;
  return { bytes: encodeRegionalGlb(packed), targets, trim };
};

/** The models the structure places, each by the file it comes from. */
const propsOf = (
  { bakedMesh }: RegionalStructure,
  sources: Readonly<Record<string, string>>,
): readonly StructureProp[] =>
  bakedMesh.instances.map(({ assetKey, occurrence, translation, rotation, collision }) => {
    const source = sources[assetKey];
    if (!source) throw new Error(`Structure places "${assetKey}" from no file`);
    return { source, occurrence, position: translation, rotation, collision };
  });

/** A structure's blocks and models, and the surface tiles its blocks show. */
export const structureArchetype = (
  product: RegionalStructure,
  sources: Readonly<Record<string, string>>,
): StructureArchetype => {
  const { tiles, exterior, interior, distant } = planFaces(product);
  const panels = panelBlocks(product);
  const props = propsOf(product, sources);
  const bricks = occupiedBricks(product.grid, [...props, ...panels.cells]);
  const { bins, min, max } = partitionFaces(
    product.grid,
    bricks,
    { exterior, interior, distant },
    backingsOf(product),
  );
  const { center, halfExtent } = computePositionsBounds(exterior.length ? [min, max] : []);
  const staticShell = !product.hooks && !interior.length && !product.bakedMesh.instances.length;
  const sampleFaces = structureFaceSampler(product);
  let sampleLight: ReturnType<typeof prepareStructureLightBake> | undefined;
  return {
    tiles,
    grid: product.grid,
    sky: product.lighting.sky,
    voxelTiles: () => voxelTiles(product, tiles),
    bounds: {
      min: [center[0] - halfExtent[0], center[1] - halfExtent[1], center[2] - halfExtent[2]],
      max: [center[0] + halfExtent[0], center[1] + halfExtent[1], center[2] + halfExtent[2]],
    },
    staticShell,
    leafCube: staticShell && leafCube(product.grid, exterior),
    fragments: bins.map((bin, index) => ({
      role: bin.role,
      id: bin.id,
      min: bin.min,
      max: bin.max,
      encode: (layers, editable, omitted = 0) =>
        writeGlb(
          index === 0 ? product : { id: product.id, grid: product.grid },
          expandFaces(
            (sampleLight ??= prepareStructureLightBake(product)),
            sampleFaces,
            bin,
            tiles,
            omitted,
          ),
          layers,
          bin,
          editable,
          index === 0 ? product.bakedMesh.buriedLights : undefined,
        ),
    })),
    bricks,
    panels,
    props,
  };
};
