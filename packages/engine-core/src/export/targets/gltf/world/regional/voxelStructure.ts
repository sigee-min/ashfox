import { closedLeafTile } from '../../../../../textures/surface/materials/shared';
import { lightCoverage } from '../../../../../compiler/structure/mesh/occluder';
import { cellLightId, skyValue } from '../../../../../compiler/structure/mesh/lighting';
import {
  brickField,
  cellIndices,
  readCell,
  writeCell,
} from '../../../../../compiler/structure/bricks';

import {
  cacheBlockState,
  isPillarSideRotated,
  tileForBoxFace,
} from '../../../../../compiler/structure/mesh/atlasTiles';
import { buildWindowCoverage } from '../../../../../compiler/structure/interior/glazing';
import { isGlazedPane, type BlockDescriptor } from '../../../../../compiler/structure/tiles';
import { createShapeLookup } from '../../../../../compiler/structure/mesh/greedyMask';
import { partitionBoxes, type LocalBoxSpec } from '../../../../../compiler/structure/mesh/shapes';
import { gridOccupancyQuery } from '../../../../../compiler/structure/meta/physics';
import { resolveStructureTrimProfile } from '../../../../../compiler/structure/trim/context';
import { sha256Digest } from '../../../../../provenance/digest';
import { stateKey } from '../../../../../project/structure/block';
import type { CollisionBoxes, Vec3 } from '../../../../../model/identity';
import { compareText } from '@ashfox/internal-contracts';
import type { RegionalArchetype } from '../../../../../../../../packages/library/sdk/spec/regionalIndex';
import { editableState, installedPoint } from '../../structure/fragments';
import type { StructureArchetype } from '../../structure/structureArchetype';
import {
  type Grid,
  type CellState,
  installedState,
  VOXEL_CAPPED,
  voxelSection,
} from './voxelSection';

const directions = ['west', 'east', 'down', 'up', 'north', 'south'] as const;
const full: LocalBoxSpec = { from: [0, 0, 0], to: [16, 16, 16] };
const fraction = (n: number) => Math.fround(n / 16);
const point = ([x, y, z]: Vec3): Vec3 => [fraction(x), fraction(y), fraction(z)];

/** The UV word of a face: an overhanging side, a turned pillar side, or neither. */
function faceUv(desc: BlockDescriptor, dir: (typeof directions)[number], axis: 'x' | 'y' | 'z') {
  if (desc.capped && dir !== 'up' && dir !== 'down') return VOXEL_CAPPED;
  return Number(isPillarSideRotated(desc, dir, axis));
}

/** Shape lookup interns each local trim and lighting variant. Resolve it once, before
 * the shared array assigns indices, even if the static mesh culled every face. */
export function planVoxelFaces(id: string, model: StructureArchetype) {
  const { grid } = model;
  const {
    states,
    size: [w, , d],
  } = grid;
  const parsedStates = states.map(cacheBlockState);
  const descriptors = states.map((s) => s.descriptor);
  const { boxesAt } = createShapeLookup(
    { grid, parsedStates, descriptors },
    resolveStructureTrimProfile(grid),
  );
  const { tiles, resolve } = model.voxelTiles();
  function boxes(v: number, specs: readonly LocalBoxSpec[]) {
    const desc = descriptors[v]!,
      parsed = parsedStates[v]!;
    const caps = desc.shape === 'full' || desc.shape === 'stair' || desc.shape === 'slab';
    return partitionBoxes(specs).map((spec) => {
      const mode = spec.layer ?? (spec.emissive ? 'emissive' : desc.layer);
      const faces = directions.map((dir) => {
        const tile = tileForBoxFace(desc, spec, dir, parsed, grid.auditProfile === 'tree');
        const { surface, index, tint } = resolve(
          tile,
          mode,
          caps && (dir === 'up' || dir === 'down'),
          desc.foliage,
        );
        const uv = faceUv(desc, dir, parsed.axis);
        const rule = tint
          ? 2 + parseInt(tint.slice(1), 16)
          : Number(mode === 'cutout' || desc.foliage);
        const closed = desc.foliage ? resolve(closedLeafTile(tile), mode, false, true).index : null;
        return { surface, index, closed, tint, uv, rule, glow: mode === 'emissive' };
      });
      return { low: point(spec.from), high: point(spec.to), faces };
    });
  }
  const whole = [full];
  const variants = states.map(() => new Map<readonly LocalBoxSpec[], ReturnType<typeof boxes>>());
  const shape = (v: number, x: number, y: number, z: number) =>
    descriptors[v]!.shape === 'full' ? whole : boxesAt(v, x, y, z);
  for (const i of cellIndices(grid.voxels, 1)) {
    const v = editableState(grid, i);
    if (!v) continue;
    const row = Math.floor(i / w);
    const specs = shape(v, i % w, Math.floor(row / d), row % d);
    const cache = variants[v]!;
    if (!cache.has(specs)) cache.set(specs, boxes(v, specs));
  }
  return {
    tiles,
    section: voxelSection(id),
    at: (v: number, x: number, y: number, z: number) => variants[v]!.get(shape(v, x, y, z))!,
  };
}

function cellBoxes(
  grid: StructureArchetype['grid'],
  plan: ReturnType<typeof planVoxelFaces>,
  layers: readonly number[],
) {
  const { section } = plan;
  const [w, h, d] = grid.size;
  const coverage = buildWindowCoverage(grid, h);
  return (v: number, block: string, x: number, y: number, z: number) => {
    const desc = grid.states[v]!.descriptor;
    const light = desc.emissive;
    const source = light && {
      intensity: light.intensity,
      color: light.color,
      radius: light.radius,
    };
    const covered = readCell(coverage, (y * d + z) * w + x) === 1 && isGlazedPane(desc);
    return plan.at(v, x, y, z).map(({ low, high, faces }) => ({
      low,
      high,
      ...(desc.foliage && {
        closed: faces.map(
          ({ surface, closed, uv }) =>
            [section.material({ block, surface, layer: layers[closed!]! }), uv, 0] as const,
        ),
      }),
      faces: faces.map(({ surface, index, tint, uv, rule, glow }) => {
        const layer = index === null ? null : layers[index]!;
        const material = section.material({
          block,
          surface,
          layer,
          tint,
          ...(glow ? { emission: { joint: cellLightId(x, y, z), source } } : {}),
        });
        // Room glazing owns the visible pane. Its cell still carries support and collision.
        return [material, uv, covered ? 0xffffffff : rule] as const;
      }),
    }));
  };
}

function structureCells(
  model: StructureArchetype,
  plan: ReturnType<typeof planVoxelFaces>,
  layers: readonly number[],
) {
  const { grid } = model;
  const { states } = grid;
  const { section } = plan;
  const blockNames = states.map((state) => {
    const key = state.collision
      ? stateKey({ ...state, collision: undefined, mountCollision: undefined }) +
        '#' +
        sha256Digest(JSON.stringify(state.collision)).slice(-64)
      : stateKey(state);
    return 'structure:' + key;
  });
  const occupancy = gridOccupancyQuery(grid);
  const boxesAt = cellBoxes(grid, plan, layers);
  const fullStates = new Map<number, CellState>();
  return function cell(v: number, x: number, y: number, z: number) {
    const known = fullStates.get(v);
    if (known) return known;

    const desc = states[v]!.descriptor;
    const boxes = boxesAt(v, blockNames[v]!, x, y, z);
    const { material, standable, climbable } = desc;
    const proxy = desc.collision;
    const coverage = lightCoverage(states[v]!);
    const sealed = coverage.closed === 1;
    const solid = occupancy.solidAt(x, y, z).length > 0;
    const emissive = desc.layer === 'emissive';
    const collision = section.collision({
      material: material!,
      standable,
      climbable,
      ...(proxy?.length && {
        boxes: proxy.map(({ from, to }) => [...from, ...to] as const),
      }),
      flags:
        Number(sealed && !emissive && !desc.emissive) |
        (Number(sealed) << 1) |
        (Number(desc.foliage || desc.clinging) << 2) |
        (Number(!coverage.id && desc.shape !== 'full') << 3) |
        (Number(solid) << 4) |
        (Number(!proxy && (desc.shape === 'fence' || desc.shape === 'wall')) << 5) |
        (Number(emissive) << 6),
    });
    const transmission = section.transmission(desc.foliage ? 0.34 : coverage.transmission);
    const result = { boxes, collision, transmission };
    if (desc.shape === 'full' && !emissive && !isGlazedPane(desc)) fullStates.set(v, result);
    return result;
  };
}
type Proxy = NonNullable<RegionalArchetype['proxy']>;
/** The block variants of a world, by name. */
export type BlockVariants = Map<string, Proxy>;

/**
 * The one resolution of the collision a mount takes: its model's block, or the variant of that
 * block with the boxes of the palette key. Equal boxes are one variant.
 */
function mountBlock(block: string, collision: CollisionBoxes | undefined, variants: BlockVariants) {
  if (!collision) return block;
  // Authored from the model's origin, the middle of its cell floor.
  const boxes = collision
    .map(({ from: [x, y, z], to: [u, v, w] }) => [x + 8, y, z + 8, u + 8, v, w + 8] as const)
    .sort((a, b) => compareText(a.join(), b.join()));
  const name = block + '~' + sha256Digest(JSON.stringify(boxes)).slice(-16);
  variants.set(name, { block, boxes });
  return name;
}

function installedCells(
  model: StructureArchetype,
  definitions: ReadonlyMap<string, { id: string; state: number }>,
  variants: BlockVariants,
) {
  const {
    grid: {
      size: [w, h, d],
    },
    props,
  } = model;
  const entries = [...props, ...model.panels.cells].map((entry) => {
    const def = definitions.get(entry.source);
    if (!def) throw new Error('Missing block ' + entry.source);
    const collision = 'collision' in entry ? entry.collision : undefined;
    return { entry, def, block: mountBlock(def.id, collision, variants) };
  });
  const blocks = [...new Set(entries.map(({ block }) => block))].sort();
  const ids = new Map(blocks.map((id, i) => [id, i]));
  const installed = brickField(model.grid.size);
  const values: CellState[] = [];
  for (const { entry, def, block } of entries) {
    const { source, position, rotation } = entry;
    const [x, y, z] = installedPoint(model.grid, position);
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
    writeCell(
      installed,
      index,
      values.push(
        installedState(ids.get(block)!, 'state' in entry ? entry.state : def.state, rotation / 90),
      ),
    );
  }
  return { blocks, installed, values };
}

function* structurePages(
  { grid, bricks }: StructureArchetype,
  cell: ReturnType<typeof structureCells>,
  { installed, values }: ReturnType<typeof installedCells>,
): Generator<Grid> {
  const {
    size: [w, h, d],
  } = grid;
  for (const [key, at] of bricks) {
    const [ox, oy, oz] = at.map((n) => n * 16) as [number, number, number];
    const cells: CellState[] = [];
    const custom = installed.pages.get(key);
    custom?.forEach((value, slot) => {
      if (value) cells[slot] = values[value - 1]!;
    });
    for (let slot = 0; slot < 4096; slot++) {
      const x = ox + (slot & 15),
        y = oy + (slot >> 8),
        z = oz + ((slot >> 4) & 15);
      if (x >= w || y >= h || z >= d) continue;
      const i = (y * d + z) * w + x,
        v = editableState(grid, i);
      if (!v) continue;
      if (cells[slot]) throw new Error(grid.id + ' occupied structure cell at ' + [x, y, z]);
      cells[slot] = cell(v, x, y, z);
    }
    if (!cells.length) throw new Error(grid.id + ' empty structure brick at ' + at);
    yield { at, cells };
  }
}
export function voxelStructure(
  model: StructureArchetype,
  plan: ReturnType<typeof planVoxelFaces>,
  layers: readonly number[],
  definitions: ReadonlyMap<string, { id: string; state: number }>,
  variants: BlockVariants,
) {
  const entries = installedCells(model, definitions, variants);
  const { grid } = model;
  const { size, originY = 0 } = grid;
  const [w, h, d] = size;
  const cell = structureCells(model, plan, layers);
  return plan.section.finish(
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
    },
    () => structurePages(model, cell, entries),
  );
}

/** Encodes the palettes of a build. An installed block names no face, so any definition stands in. */
export function checkVoxelStructure(
  model: StructureArchetype,
  plan: ReturnType<typeof planVoxelFaces>,
  layers: readonly number[],
) {
  const placed = [...model.props, ...model.panels.cells];
  const stand = new Map(placed.map(({ source }) => [source, { id: source, state: 0 }]));
  voxelStructure(model, plan, layers, stand, new Map());
}
