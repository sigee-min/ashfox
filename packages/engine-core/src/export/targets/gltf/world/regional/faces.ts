/**
 * One axis-aligned face of the voxel grid. Faces are given in columns along X and Z and in ticks
 * along Y; positions come out in metres from the centre of the tile.
 */
import {
  REGIONAL_SIDES,
  REGIONAL_WATER_BODY_SCALE,
} from '../../../../../../../library/sdk/spec/regionalIndex';
import type {
  RegionalSide,
  RegionalTileRecord,
} from '../../../../../../../library/sdk/spec/regionalIndex';
import {
  createTerrainMeshBuffers,
  packWaterDepth,
  pushQuadDepth,
  pushQuadFlat,
} from '../worldBuffer';
import { pushTerrainQuad } from '../worldBuffer';
import { TERRAIN_UV_UNIT_SCALE } from '../terrainMaterial';
import { REGION_TILE_METERS, WATER_OCEAN } from '../../../../../compiler/world/regions';
import type { GreedyMeshBuffers, TerrainMeshBuffers } from '../worldBuffer';
import { aoQuadUv1 } from '../worldTerrainAo';
import type { Bake } from './bake';
import type { WaterRim, RegionalLayers } from './types';

export interface MeshSpec {
  /** Blocks per column. */
  readonly cell: number;
  readonly blockMeters: number;
  /** World block of the first column of the tile. */
  readonly originX: number;
  readonly originZ: number;
  readonly floorTick: number;
  readonly soilDepthTicks: number;
  readonly layers: RegionalLayers;
  /** Corner contact shade, which needs columns around the tile. */
  readonly contact: boolean;
  readonly rim?: WaterRim;
  readonly waterKinds: readonly number[];
}

export interface TileMesh {
  readonly spec: MeshSpec;
  /** Columns per side. */
  readonly side: number;
  readonly bake: Bake;
  readonly terrain: TerrainMeshBuffers;
  /** The water of every body. */
  readonly water: GreedyMeshBuffers;
  /** Ground faces that are held back, to end the index list side by side. */
  readonly decks: Closing[];
  readonly closing: Readonly<Record<RegionalSide, Closing[]>>;
}

interface Closing {
  readonly foot?: number;
  readonly face: Face;
  readonly layer: number;
}

/** The longest face, in metres, whose texture coordinates still fit their encoding. */
const UV_REACH = 254;

export const maxRunOf = (spec: MeshSpec): number =>
  Math.max(1, Math.floor(UV_REACH / (spec.cell * spec.blockMeters)));

export const createTileMesh = (spec: MeshSpec, side: number, bake: Bake): TileMesh => ({
  spec,
  side,
  bake,
  terrain: createTerrainMeshBuffers(),
  water: {
    positions: [],
    normals: [],
    uvs: [],
    uv1: [],
    depth: [],
    cascade: [],
    colors: [],
    skipColors: true,
    indices: [],
  },
  decks: [],
  closing: { east: [], west: [], south: [], north: [] },
});

export type Facing = 'up' | 'down' | 'east' | 'west' | 'south' | 'north';

/** `a` runs along X, or along Z for east and west; `b` along Z for up and down, else along Y. */
export interface Face {
  readonly facing: Facing;
  /** The plane: ticks for up and down, else columns. */
  readonly at: number;
  readonly a0: number;
  readonly a1: number;
  readonly b0: number;
  readonly b1: number;
  /** Column top for a surface side offset from the world pattern. */
  readonly top?: number;
}

const NORMALS: Record<Facing, readonly [number, number, number]> = {
  up: [0, 1, 0],
  down: [0, -1, 0],
  east: [1, 0, 0],
  west: [-1, 0, 0],
  south: [0, 0, 1],
  north: [0, 0, -1],
};

const fraction = (value: number): number => value - Math.floor(value);

interface Quad {
  readonly corners: readonly number[];
  readonly uvs: readonly number[];
}

/** Counter-clockwise corners seen from outside, with texture coordinates that join across faces. */
const quadOf = ({ spec, side }: TileMesh, face: Face): Quad => {
  const { cell, blockMeters, originX, originZ } = spec;
  const step = cell * blockMeters;
  const half = (side * step) / 2;
  const x = (column: number) => column * step - half;
  const y = (tick: number) => (tick * blockMeters) / 2;
  const { facing, at, a0, a1, b0, b1 } = face;
  if (facing === 'up' || facing === 'down') {
    const u = fraction(originX * blockMeters + a0 * step);
    const v = fraction(originZ * blockMeters + b0 * step);
    const w = (a1 - a0) * step;
    const h = (b1 - b0) * step;
    const top = y(at);
    const [p, q, r, s] = [x(a0), x(a1), x(b0), x(b1)];
    return facing === 'up'
      ? {
          corners: [p, top, r, p, top, s, q, top, s, q, top, r],
          uvs: [u, v, u, v + h, u + w, v + h, u + w, v],
        }
      : {
          corners: [p, top, r, q, top, r, q, top, s, p, top, s],
          uvs: [u, v, u + w, v, u + w, v + h, u, v + h],
        };
  }
  const alongZ = facing === 'east' || facing === 'west';
  const mirrored = facing === 'east' || facing === 'north';
  const origin = (alongZ ? originZ : originX) * blockMeters;
  const u = fraction(mirrored ? -(origin + a1 * step) : origin + a0 * step);
  const v = face.top === undefined ? fraction(-y(b1)) : y(face.top - b1);
  const w = (a1 - a0) * step;
  const h = y(b1) - y(b0);
  const [from, to] = mirrored ? [x(a1), x(a0)] : [x(a0), x(a1)];
  const plane = x(at);
  const point = (along: number, height: number) =>
    alongZ ? [plane, height, along] : [along, height, plane];
  return {
    corners: [
      ...point(from, y(b0)),
      ...point(to, y(b0)),
      ...point(to, y(b1)),
      ...point(from, y(b1)),
    ],
    uvs: [u, v + h, u + w, v + h, u + w, v, u, v],
  };
};

const OPEN = [1, 1, 1, 1] as const;

/** Faces of one class are lit alike and may merge; class 0 is lit unevenly and merges with none. */
export const lightClass = (mesh: TileMesh, face: Face): number =>
  mesh.bake.classOf(quadOf(mesh, face).corners, NORMALS[face.facing]);

// A tile spans whole ticks and whole pattern periods even at the smallest scale (16 / 512).
const BAND_METERS = Math.floor(UV_REACH / REGION_TILE_METERS) * REGION_TILE_METERS;
const overReach = (meters: number) => Math.round(meters * TERRAIN_UV_UNIT_SCALE) > 65535;

/** A face of ground, wall or roof; `shade` is the contact light of its corners, 1 for open. */
export const solidFace = (
  mesh: TileMesh,
  face: Face,
  layer: number,
  shade: readonly [number, number, number, number] = OPEN,
): void => {
  const { blockMeters } = mesh.spec;
  const wall = face.facing !== 'up' && face.facing !== 'down';
  const quad = quadOf(mesh, face);
  if (wall && overReach(quad.uvs[1]!)) {
    // Cut neighbouring walls at the same world heights. V runs down from each band's ceiling.
    const ticks = Math.round((2 * BAND_METERS) / blockMeters);
    let b0 = face.b0;
    while (b0 < face.b1) {
      const ceiling = (Math.floor(b0 / ticks) + 1) * ticks;
      const b1 = Math.min(ceiling, face.b1);
      const { corners, uvs } = quadOf(mesh, { ...face, b0, b1 });
      const bottom = ((ceiling - b0) * blockMeters) / 2;
      const top = ((ceiling - b1) * blockMeters) / 2;
      const split = [uvs[0]!, bottom, uvs[2]!, bottom, uvs[4]!, top, uvs[6]!, top];
      emitSolid(mesh, face, layer, b0 === face.b0 ? shade : OPEN, {
        corners,
        uvs: split,
      });
      b0 = b1;
    }
    return;
  }
  emitSolid(mesh, face, layer, shade, quad);
};

const emitSolid = (
  mesh: TileMesh,
  face: Face,
  layer: number,
  shade: readonly [number, number, number, number],
  { corners, uvs }: Quad,
): void => {
  // Runs already stop at a column when even one column of a distant level is too wide.
  const width = mesh.spec.cell * mesh.spec.blockMeters;
  if (overReach(width)) {
    const flat = face.facing === 'up' || face.facing === 'down';
    uvs = uvs.map((value, at) =>
      flat || at % 2 === 0 ? Math.round(value / width) * BAND_METERS : value,
    );
  }
  const [a, b, c, d] = shade;
  const uv1 = aoQuadUv1(a, b, c, d, layer);
  const normal = NORMALS[face.facing];
  const { bake, terrain } = mesh;
  const flip = a + c < b + d;
  const lit = [0, 1, 2, 3].map((vertex) => bake.corner(corners, vertex * 3, normal));
  for (const { light } of lit) bake.append(light, terrain.lightBake!);
  const sky = lit.map((corner) => corner.sky);
  const rain = Math.min(...lit.map((corner) => corner.rain));
  pushTerrainQuad(terrain, corners, normal, uvs, uv1, flip, sky, rain);
};

export const waterSlot = (mesh: TileMesh, kind: number): number => {
  const body = mesh.spec.waterKinds.indexOf(kind);
  if (body < 0) throw new Error(`Water of kind ${kind} has no body in the scene.`);
  return body / REGIONAL_WATER_BODY_SCALE;
};

export const headingOf = (dx: number, dz: number): number => {
  const turns = Math.atan2(dz, dx) / (2 * Math.PI);
  return dx || dz ? (turns > 0 ? turns : turns + 1) : 0;
};

/** A vertical sheet falls along its outward normal, from crest to impact. */
export const waterFace = (mesh: TileMesh, face: Face, depth: number, kind: number): void => {
  const { corners, uvs } = quadOf(mesh, face);
  const packed = packWaterDepth(depth, Number(kind === WATER_OCEAN));
  const normal = NORMALS[face.facing];
  const heading = headingOf(normal[0], normal[2]);
  const slot = waterSlot(mesh, kind);
  // Do not let an arbitrarily wide cascade renormalize the whole tile's
  // contact distances. Its horizontal texture axis comes from world position.
  const fallUv = uvs.flatMap((v, i) =>
    i % 2 ? [Math.floor(v), Math.round(fraction(v) * 64)] : [],
  );
  pushQuadFlat(mesh.water, corners, normal, fallUv);
  for (let vertex = 0; vertex < 4; vertex += 1) {
    mesh.water.uv1!.push(heading, slot);
    const crest = Number(vertex >= 2);
    mesh.water.cascade!.push(crest, 1, 1 - crest);
  }
  pushQuadDepth(mesh.water, packed, packed, packed, packed);
};

/** Appends the closing walls after all other ground, and says where each side of them stands. */
export const appendClosing = (mesh: TileMesh): RegionalTileRecord['closing'] => {
  for (const { face, layer, foot = 1 } of mesh.decks)
    solidFace(mesh, face, layer, [foot, foot, 1, 1]);
  const { indices } = mesh.terrain;
  const [east, west, south, north] = REGIONAL_SIDES.map((side) => {
    const first = indices.length;
    for (const { face, layer } of mesh.closing[side]) solidFace(mesh, face, layer);
    return { first, count: indices.length - first };
  });
  return { east: east!, west: west!, south: south!, north: north! };
};
