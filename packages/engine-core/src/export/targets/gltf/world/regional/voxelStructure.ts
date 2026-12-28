import { skyValue } from '../../../../../compiler/structure/mesh/lighting';
import {
  brickField,
  brickOrigin,
  readCell,
  writeCell,
} from '../../../../../compiler/structure/bricks';

import {
  isPaneTile,
  structureTileTextureId,
} from '../../../../../compiler/structure/mesh/atlasSheet';
import { surfaceOf } from '../../../../../compiler/surface/surfaceLookup';
import { baseTileId, masonryCapTileId } from '../../../../../textures/surface/materials/shared';
import {
  cacheBlockState,
  isPillarSideRotated,
  tileForBoxFace,
} from '../../../../../compiler/structure/mesh/atlasTiles';
import { buildWindowCoverage } from '../../../../../compiler/structure/interior/glazing';
import { isGlazedPane } from '../../../../../compiler/structure/tiles';
import { createShapeLookup } from '../../../../../compiler/structure/mesh/greedyMask';
import { cellLightId } from '../../../../../compiler/structure/mesh/lighting';
import { partitionBoxes, type LocalBoxSpec } from '../../../../../compiler/structure/mesh/shapes';
import { gridOccupancyQuery } from '../../../../../compiler/structure/meta/physics';
import { resolveStructureTrimProfile } from '../../../../../compiler/structure/trim/context';
import { sha256Digest } from '../../../../../provenance/digest';
import { stateKey } from '../../../../../project/structure/block';
import type { Vec3 } from '../../../../../model/identity';
import type { StructureArchetype } from '../../structure/structureArchetype';
import type { Grid, CellState, voxelSection } from './voxelSection';

const directions = ['west', 'east', 'down', 'up', 'north', 'south'] as const;
const full: LocalBoxSpec = { from: [0, 0, 0], to: [16, 16, 16] };
const fraction = (n: number) => Math.fround(n / 16);
const point = ([x, y, z]: Vec3): Vec3 => [fraction(x), fraction(y), fraction(z)];

function paneTint(model: StructureArchetype, mode: 'opaque' | 'cutout' | 'emissive', tile: string) {
  const { grid, surfaces, textures } = model;
  if (mode === 'emissive' || !isPaneTile({ id: grid.id, surfaces }, tile)) return;
  const tint = textures[structureTileTextureId(mode, tile)]?.metadata?.ashfoxPane;
  if (typeof tint !== 'string') throw new Error(grid.id + ' missing pane tint for ' + tile);
  return tint;
}

// The static atlas contains only exposed layers. Use the matching end or
// side when both exist, and the sole baked layer for a newly exposed face.
function faceLayer(
  tiles: StructureArchetype['tiles'],
  surface: string,
  glow: boolean,
  cap: boolean,
) {
  const end = masonryCapTileId(surface);
  const preferred = cap ? end : surface;
  let only = -1;
  for (const [i, t] of tiles.entries()) {
    if (t.glows !== glow) continue;
    if (t.surface === preferred) return i;
    if (t.surface === surface || t.surface === end) only = i;
  }
  return only;
}

function boxOf(
  id: string,
  model: StructureArchetype,
  layers: readonly number[],
  section: ReturnType<typeof voxelSection>,
  v: number,
  block: string,
  x: number,
  y: number,
  z: number,
  parsed: ReturnType<typeof cacheBlockState>,
  covered: boolean,
) {
  const { grid, tiles, surfaces } = model;
  const desc = grid.states[v]!.descriptor;
  return (spec: LocalBoxSpec) => {
    const mode = spec.layer ?? (spec.emissive ? 'emissive' : desc.layer);
    const faces = directions.map((dir) => {
      const tile = tileForBoxFace(desc, spec, dir, parsed, grid.auditProfile === 'tree');
      const surface = surfaceOf({ id, surfaces }, baseTileId(tile)).id;
      const tint = paneTint(model, mode, tile);
      const glow = mode === 'emissive';
      const index = faceLayer(
        tiles,
        surface,
        glow,
        (dir === 'up' || dir === 'down') &&
          (desc.shape === 'full' || desc.shape === 'stair' || desc.shape === 'slab'),
      );
      const layer = tint ? null : layers[index];
      if (layer === undefined)
        throw new Error(id + ' missing voxel layer for ' + tile + ' at ' + [x, y, z]);
      const material = section.material({
        block,
        surface,
        layer,
        tint,
        ...(glow
          ? {
              emission: {
                joint: cellLightId(x, y, z),
                source: desc.emissive,
              },
            }
          : {}),
      });
      const uv = Number(isPillarSideRotated(desc, dir, parsed.axis));
      const rule = tint
        ? 2 + parseInt(tint.slice(1), 16)
        : Number(mode === 'cutout' || desc.foliage);
      // Room glazing already owns this pane in the delivered GLB. Its cell
      // still carries support and the same collision boxes as an ordinary pane.
      return [material, uv, covered ? 0xffffffff : rule] as const;
    });
    return { low: point(spec.from), high: point(spec.to), faces };
  };
}
function structureCells(
  id: string,
  model: StructureArchetype,
  layers: readonly number[],
  section: ReturnType<typeof voxelSection>,
) {
  const { grid } = model;
  const { states } = grid;
  const parsedStates = states.map(cacheBlockState);
  const blockNames = states.map((state) =>
    state.collision
      ? stateKey({ ...state, collision: undefined, mountCollision: undefined }) +
        '#' +
        sha256Digest(JSON.stringify(state.collision)).slice(-64)
      : stateKey(state),
  );
  const descriptors = states.map((s) => s.descriptor);
  const lookup = createShapeLookup(
    { grid, parsedStates, descriptors },
    resolveStructureTrimProfile(grid),
  );
  const occupancy = gridOccupancyQuery(grid);
  const [w, h, d] = grid.size;
  const coverage = buildWindowCoverage(grid, h);
  const fullStates = new Map<number, CellState>();
  return function cell(v: number, x: number, y: number, z: number) {
    const known = fullStates.get(v);
    if (known) return known;
    const desc = descriptors[v]!;
    const parsed = parsedStates[v]!;

    const specs = desc.shape === 'full' ? [full] : partitionBoxes(lookup(v, x, y, z));
    const covered = readCell(coverage, (y * d + z) * w + x) === 1 && isGlazedPane(desc);
    const boxes = specs.map(
      boxOf(id, model, layers, section, v, blockNames[v]!, x, y, z, parsed, covered),
    );
    const { material, standable, climbable } = desc;
    const proxy = states[v]!.collision;
    const solid = occupancy.solidAt(x, y, z).length > 0;
    const emissive = desc.layer === 'emissive';
    const collision = section.collision({
      material,
      standable,
      climbable,
      ...(proxy?.length && {
        boxes: proxy.map(({ from, to }) => [...from, ...to] as const),
      }),
      flags:
        Number(desc.solidOpaque && !emissive && !desc.emissive) |
        (Number(desc.solidOpaque) << 1) |
        (Number(desc.foliage || desc.clinging) << 2) |
        (Number(desc.shape !== 'full') << 3) |
        (Number(solid) << 4) |
        (Number(!proxy && (desc.shape === 'fence' || desc.shape === 'wall')) << 5) |
        (Number(emissive) << 6),
    });
    const transmission = section.transmission(desc.foliage ? 0.34 : desc.solidOpaque ? 0 : 1);
    const result = { boxes, collision, transmission };
    if (desc.shape === 'full' && !emissive && !isGlazedPane(desc)) fullStates.set(v, result);
    return result;
  };
}
function anchorsOf({ grid, props }: StructureArchetype, order: readonly number[]) {
  const {
    size: [w, , d],
    originY = 0,
  } = grid;
  const mounts = new Map(
    grid.interiors?.flatMap((room) =>
      room.custom_mounts.map((m) => [room.lightScope + ':' + m.id, m] as const),
    ),
  );
  return order.map((source, prop) => {
    const { occurrence, position } = props[source]!;
    const mount = occurrence ? mounts.get(occurrence) : undefined;
    const on = mount?.mount_on ?? 'floor';
    const [x, y, z] = position;
    const at = [x + w / 2, y - originY, z + d / 2];
    const cell = at.map(Math.floor);
    if (on === 'floor' || on === 'counter_top') cell[1] = Math.ceil(at[1]!) - 1;
    if (on === 'wall' && mount) {
      const axis = mount.facing === 'north' || mount.facing === 'south' ? 2 : 0;
      if (mount.facing === 'south' || mount.facing === 'east')
        cell[axis] = Math.ceil(at[axis]!) - 1;
    }
    return { prop, occurrence, on, cell, loss: 'detach' as const };
  });
}
function installedCells(
  model: StructureArchetype,
  definitions: ReadonlyMap<string, { id: string; state: number }>,
) {
  const {
    grid: {
      size: [w, h, d],
      originY = 0,
    },
    props,
  } = model;
  const blocks: string[] = [];
  const ids = new Map<string, number>();
  const installed = brickField(model.grid.size);
  const values: CellState[] = [];
  for (const { source, position, rotation } of props) {
    const def = definitions.get(source);
    if (!def) throw new Error('Missing block ' + source);
    const x = position[0] + w / 2 - 0.5,
      y = position[1] - originY,
      z = position[2] + d / 2 - 0.5;
    if (
      ![x, y, z, rotation / 90].every(Number.isInteger) ||
      x < 0 ||
      y < 0 ||
      z < 0 ||
      x >= w ||
      y >= h ||
      z >= d
    )
      throw new Error(source + ' is not aligned to a cell at ' + [x, y, z]);
    const index = (y * d + z) * w + x;
    if (readCell(installed, index))
      throw new Error(source + ' overlaps another block at ' + [x, y, z]);
    let id = ids.get(def.id);
    if (id === undefined) ids.set(def.id, (id = blocks.push(def.id) - 1));
    writeCell(
      installed,
      index,
      values.push({
        boxes: [],
        collision: id,
        transmission: (def.state << 2) | ((-rotation / 90) & 3),
      }),
    );
  }
  return { blocks, installed, values };
}

function* structurePages(
  grid: StructureArchetype['grid'],
  cell: ReturnType<typeof structureCells>,
  { installed, values }: ReturnType<typeof installedCells>,
): Generator<Grid> {
  const {
    voxels,
    size: [w, h, d],
  } = grid;
  for (const key of [...new Set([...voxels.pages.keys(), ...installed.pages.keys()])].sort(
    (a, b) => a - b,
  )) {
    const [ox, oy, oz] = brickOrigin(voxels, key);
    const cells: CellState[] = [];
    const custom = installed.pages.get(key);
    custom?.forEach((value, slot) => {
      if (value) cells[slot] = values[value - 1]!;
    });
    for (let y = oy; y < Math.min(h, oy + 16); y++)
      for (let z = oz; z < Math.min(d, oz + 16); z++)
        for (let x = ox; x < Math.min(w, ox + 16); x++) {
          const i = (y * d + z) * w + x,
            v = readCell(voxels, i);
          if (v <= 0 || grid.customTags.has(i) || grid.leafCells?.[i]) continue;
          const slot = (y - oy) * 256 + (z - oz) * 16 + x - ox;
          if (cells[slot]) throw new Error(grid.id + ' occupied structure cell at ' + [x, y, z]);
          cells[slot] = cell(v, x, y, z);
        }
    if (cells.length) yield { at: [ox >> 4, oy >> 4, oz >> 4], cells };
  }
}
export function voxelStructure(
  id: string,
  model: StructureArchetype,
  layers: readonly number[],
  order: readonly number[],
  section: ReturnType<typeof voxelSection>,
  definitions: ReadonlyMap<string, { id: string; state: number }>,
) {
  const entries = installedCells(model, definitions);
  const { grid } = model;
  const { size, originY = 0 } = grid;
  const [w, h, d] = size;
  const cell = structureCells(id, model, layers, section);
  return section.finish(
    ([bx, by, bz]) => {
      const sky = Uint8Array.from({ length: 4096 }, (_, i) => {
        const x = bx * 16 + (i & 15),
          y = by * 16 + (i >> 8),
          z = bz * 16 + ((i >> 4) & 15);
        return x < w && y < h && z < d ? skyValue(model.sky, (y * d + z) * w + x) : 255;
      });
      return sky.every((n) => n === sky[0]) ? sky.slice(0, 1) : sky;
    },
    {
      size,
      originY,
      blocks: entries.blocks.length ? entries.blocks : undefined,
      anchors: anchorsOf(model, order),
    },
    () => structurePages(grid, cell, entries),
  );
}
