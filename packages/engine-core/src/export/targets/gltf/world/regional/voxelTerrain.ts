import { sha256Digest } from '../../../../../provenance/digest';
import type { LocalVolume } from './volume';
import { columnAt, turned } from './columns';
import {
  LIP_TICKS,
  type Columns,
  type LeafInput,
  type Placement,
  type RegionalContext,
  type Sidecar,
} from './types';
import { voxelSection, type CellState, type CellBox } from './voxelSection';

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
  const ids = new Map<number, string>();
  context.ground.skins.forEach((skins, i) => {
    for (const skin of skins) {
      ids.set(skin.top, context.ground.ids[i]!);
      if (!ids.has(skin.side)) ids.set(skin.side, context.ground.ids[i]!);
    }
  });
  const face = (layer: number) => {
    const { albedo } = context.cells;
    const i = layer * 3;
    const material = section.material({
      block: ids.get(layer)!,
      layer,
      albedo: [albedo[i]!, albedo[i + 1]!, albedo[i + 2]!],
    });
    return [material, 0, 0] as const;
  };
  const transmission = section.transmission(0);
  return (low: number, high: number, bottom: number, upper: number, top: number) => {
    const key = low + 2 * high + 8 * (bottom + 256 * (upper + 256 * top));
    const seen = states.get(key);
    if (seen) return seen;
    const box = (lo: number, hi: number, side: number): CellBox => {
      const wall = face(side);
      return {
        low: [0, lo / 2, 0],
        high: [1, hi / 2, 1],
        faces: [wall, wall, wall, face(top), wall, wall],
      };
    };
    const boxes =
      bottom === upper ? [box(low, high, bottom)] : [box(0, 1, bottom), box(1, 2, upper)];
    const collision = section.collision({
      material: ids.get(top)!,
      flags: 1 | 2 | 16,
      standable: true,
    });
    const state = { collision, transmission, boxes };
    states.set(key, state);
    return state;
  };
}

function groundLight(volume: LocalVolume, { tx, tz, columns: { side } }: LeafInput) {
  return ([bx, by, bz]: readonly [number, number, number]) => {
    const { size, pad, height, y0, sky, block, open } = volume;
    const bottom = by * 32 - y0;
    if (bottom + 32 <= 0) return new Uint8Array(2);
    const page = new DataView(new ArrayBuffer(16384));
    let uniform = true;
    for (let i = 0; i < 8192; i++) {
      const x = bx * 16 + (i & 15) - tx * side + pad;
      const z = bz * 16 + ((i >> 4) & 15) - tz * side + pad;
      const y = bottom + (i >> 8);
      const at = (z * size + x) * height + y;
      const value =
        y < 0 ? 0 : y >= height ? 0x10ff : sky[at]! | (block[at]! << 8) | (open[at]! << 12);
      page.setUint16(i * 2, value, true);
      if (value !== page.getUint16(0, true)) uniform = false;
    }
    return new Uint8Array(uniform ? page.buffer.slice(0, 2) : page.buffer);
  };
}

/** Only the excavated ground owns cells. Decks, water, and instanced cover keep their own contacts. */
export function voxelTerrain(
  view: Columns,
  input: LeafInput,
  context: RegionalContext,
  volume: LocalVolume,
): Sidecar {
  const { tx, tz } = input;
  const { side } = view;
  const { floorTick: floor, ground } = context;
  const section = voxelSection(`tile ${tx},${tz}`);
  const state = terrainStates(section, context);
  for (let z = 0; z < side; z++)
    for (let x = 0; x < side; x++) {
      const i = columnAt(view, x, z);
      const height = view.ground[i]!;
      if (height <= floor) continue;
      const layer = (tick: number) =>
        tick >= height - LIP_TICKS
          ? view.lip[i]!
          : tick >= height - LIP_TICKS - ground.soilDepthTicks
            ? view.soil[i]!
            : view.rock[i]!;
      for (let y = Math.floor(floor / 2); 2 * y < height; y++) {
        const low = Math.max(floor - 2 * y, 0),
          high = Math.min(height - 2 * y, 2);
        const bottom = layer(2 * y + low),
          upper = layer(2 * y + high - 1);
        const top = 2 * y + high === height ? view.surface[i]! : upper;
        section.set(tx * side + x, y, tz * side + z, state(low, high, bottom, upper, top));
      }
    }
  const owned = new Set(input.owned);
  const placements = input.placements
    .filter((p) => owned.has(p.id) && p.kind === 'structure')
    .map((p) => ({
      id: p.id,
      transform: section.slice(transform(p, context.solids.get(p.packId)!.originY)),
    }));
  return {
    role: 'bricks',
    bytes: section.finish(groundLight(volume, input), {
      placements,
      supportLoss: { prop: 'detach', actor: 'release' },
    }),
  };
}
