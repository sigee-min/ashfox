import { sha256Digest } from '../../../../../provenance/digest';
import { windowAt, type LocalVolume } from './volume';
import { rockAt, skinAt, columnAt, groundBand, turned } from './columns';
import type { ColumnSkin, Columns, LeafInput, Placement, RegionalContext } from './types';
import {
  installedState,
  VOXEL_CAPPED,
  voxelSection,
  type CellState,
  type CellBox,
} from './voxelSection';

function transform(p: Placement, originY: number) {
  const record = new Uint8Array(21);
  const data = new DataView(record.buffer);
  const id = sha256Digest(p.id).slice(7, 23);
  data.setBigUint64(0, BigInt('0x' + id), true);
  const [dx, dz] = turned(...p.pivot, p.turn);
  const translation = [p.anchor[0] - dx, p.y + 2 * originY, p.anchor[1] - dz];
  translation.forEach((value, i) => {
    if ((value | 0) !== value)
      throw new Error(`Unrepresentable voxel placement ${p.id} at ${translation}`);
    data.setInt32(8 + i * 4, value, true);
  });
  record[20] = (4 - p.turn) % 4;
  return record;
}

function terrainStates(section: ReturnType<typeof voxelSection>, context: RegionalContext) {
  const states = new Map<number, CellState>();
  const { ids, skins, under } = context.ground;
  const face = (layer: number, block: string, uv = 0) => {
    const { albedo } = context.cells;
    const i = layer * 3;
    const material = section.material({
      block,
      layer,
      albedo: [albedo[i]!, albedo[i + 1]!, albedo[i + 2]!],
    });
    return [material, uv, 0] as const;
  };
  const transmission = section.transmission(0);
  const named = new Set<number>();
  const at = (skin: ColumnSkin, floor: number, height: number, y: number) => {
    const low = Math.max(floor - 2 * y, 0);
    const high = Math.min(height - 2 * y, 2);
    const cap = 2 * y + high === height;
    const band = (tick: number) => {
      const { layer, owner } = groundBand(skin, height, tick);
      named.add(owner);
      return { layer: cap ? layer : under[layer]!, owner };
    };
    const { layer: bottom, owner: lower } = band(2 * y + low);
    const { layer: upper, owner } = band(2 * y + high - 1);
    const top = cap ? skin.surface : upper;
    const underside =
      2 * y + low === floor && floor !== context.floorTick
        ? rockAt(skin, floor).rock
        : under[bottom]!;
    // A half-block boundary may put native ground and fill in the same voxel.
    const lowerOwner = skin.native ? lower : owner;
    const owners = owner + 256 * lowerOwner;
    const key =
      low +
      2 * high +
      8 * (bottom + 256 * (upper + 256 * (top + 256 * (underside + 256 * owners))));
    const seen = states.get(key);
    if (seen) return seen;
    const block = ids[owner]!;
    const box = (lo: number, hi: number, side: number): CellBox => {
      const wall = face(
        side,
        lo === low ? ids[lowerOwner]! : block,
        side === under[side] ? 0 : VOXEL_CAPPED,
      );
      return {
        low: [0, lo / 2, 0],
        high: [1, hi / 2, 1],
        faces: [
          wall,
          wall,
          lo === low && underside !== side ? face(underside, block) : wall,
          face(top, block),
          wall,
          wall,
        ],
      };
    };
    const boxes =
      bottom === upper && lowerOwner === owner
        ? [box(low, high, bottom)]
        : [box(0, 1, bottom), box(1, 2, upper)];
    const collision = section.collision({ material: block, flags: 1 | 2 | 16, standable: true });
    const state = { collision, transmission, boxes };
    states.set(key, state);
    return state;
  };
  /** A whole exposed block for each name, which a placement takes before any buried one. */
  const whole = () =>
    [...named].map((id) => {
      const { top, side } = skins[id]![0]!;
      const soil = { soil: side, soilId: id, rock: side, rockId: id, soilDepth: 0 };
      return at({ surface: top, surfaceId: id, lip: side, ...soil }, -2, 2, 0);
    });
  return { at, whole };
}

function installPlants(
  section: ReturnType<typeof voxelSection>,
  cells: NonNullable<LeafInput['plants']>,
  layers: RegionalContext['ground']['plants'],
) {
  const plants = new Map<string, CellState[]>();
  for (const [block, x, y, z] of cells) {
    let stack = plants.get(block);
    if (!stack) plants.set(block, (stack = []));
    section.column(x, z, y, y + 1, stack, () => {
      const layer = layers.get(block);
      if (layer === undefined) throw new Error(`Unbound crossed block ${block}`);
      const material = section.material({ block, layer, albedo: [0, 0, 0] });
      return {
        collision: section.collision({ material: block, flags: 0, standable: false }),
        transmission: section.transmission(1),
        boxes: [{ low: [0, 0, 0], high: [1, 1, 1], faces: Array(6).fill([material, 0, 1]) }],
      };
    });
  }
}

function groundLight(volume: LocalVolume, { tx, tz, columns: { side } }: LeafInput) {
  return ([bx, by, bz]: readonly [number, number, number]) => {
    const bottom = by * 32;
    if (!volume.length || bottom + 32 <= volume[0]!.y0) return new Uint8Array(2);
    const page = new DataView(new ArrayBuffer(16384));
    let uniform = true;
    for (let y = 0; y < 32; y++) {
      const tick = bottom + y;
      const w = windowAt(volume, tick);
      for (let j = 0; j < 256; j++) {
        const x = bx * 16 + (j & 15) - tx * side;
        const z = bz * 16 + (j >> 4) - tz * side;
        let value = 0;
        if (w) {
          const at = ((z + w.pad) * w.size + x + w.pad) * w.height + tick - w.y0;
          value = w.sky[at]! | (w.block[at]! << 8) | (w.open[at]! << 12);
        }
        page.setUint16(2 * (256 * y + j), value, true);
        if (value !== page.getUint16(0, true)) uniform = false;
      }
    }
    return new Uint8Array(uniform ? page.buffer.slice(0, 2) : page.buffer);
  };
}

function installCells(
  section: ReturnType<typeof voxelSection>,
  placements: LeafInput['placements'],
  owned: ReadonlySet<string>,
) {
  const blocks = new Map<string, number>();
  for (const { id, cell, minX, minZ, y, turn } of placements) {
    if (!cell || !owned.has(id)) continue;
    const index = blocks.get(cell.id) ?? blocks.size;
    blocks.set(cell.id, index);
    section.column(minX, minZ, y / 2, y / 2 + 1, [], () => installedState(index, cell.state, turn));
  }
  return blocks;
}

/** Grid fixtures and excavated ground share the same editable bricks. */
export function voxelTerrain(
  view: Columns,
  input: LeafInput,
  context: RegionalContext,
  volume: LocalVolume,
) {
  const { tx, tz } = input;
  const { side } = view;

  const section = voxelSection(`tile ${tx},${tz}`);
  const states = terrainStates(section, context);
  // Equal vertical profiles share a stack within this tile. Resolve cells in
  // traversal order so the first occurrence still assigns each palette entry.
  const stacks = new Map<string, CellState[]>();

  for (let z = 0; z < side; z++)
    for (let x = 0; x < side; x++) {
      const i = columnAt(view, x, z);
      for (const { low: floor, high: height } of view.solids[i]!) {
        const skin = skinAt(view, i, height);
        const key = JSON.stringify([floor, height, skin]);
        let stack = stacks.get(key);
        if (!stack) stacks.set(key, (stack = []));
        section.column(
          tx * side + x,
          tz * side + z,
          Math.floor(floor / 2),
          Math.ceil(height / 2),
          stack,
          (y) => states.at(skin, floor, height, y),
        );
      }
    }
  const owned = new Set(input.owned);
  const blocks = installCells(section, input.placements, owned);
  installPlants(section, input.plants ?? [], context.ground.plants);
  const placements = input.placements
    .filter((p) => owned.has(p.id) && p.kind === 'structure')
    .map((p) => ({
      id: p.id,
      transform: section.slice(transform(p, context.solids.get(p.packId)!.originY)),
    }));
  return section.finish(groundLight(volume, input), {
    ...(blocks.size && { blocks: [...blocks.keys()] }),
    placements,
    supportLoss: { prop: 'detach', actor: 'release' },
    lead: states.whole(),
  });
}
