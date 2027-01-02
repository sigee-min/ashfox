import { regionalLayerReach } from '../regionalRelief';
import type { SimulationInput } from '../../../spec/simulation';
import {
  regionalTileKey,
  type RegionalFragment,
  type RegionalPlacement,
  type RegionalHeader,
} from '../../../spec/regionalIndex';
import { CARD_LAYOUT_NAMES } from '../../../spec/cards';
import { checkVoxel } from '../../../spec/regionalVoxels';
import { regionalFragmentView } from '../regionalSource';
import {
  openVoxelData,
  voxelLocalInterest,
  type VoxelResident,
  type VoxelSection,
} from './resident';
import { VoxelRuntime, type VoxelGeneration, type VoxelPoint } from './runtime';
import {
  voxelTrims,
  type VoxelModels,
  type VoxelTrimPlacement,
  type VoxelTrimSource,
} from './trim';
import { VoxelArena, type VoxelFace, type VoxelMount } from './arena';

interface VoxelSight {
  eye: VoxelPoint;
  ahead?: VoxelPoint;
  sees(at: VoxelPoint, max?: VoxelPoint): boolean;
  casts(at: VoxelPoint): boolean;
  position: VoxelPoint;
  target?: VoxelPoint;
}

function voxelLocalView(transform: DataView, sight: VoxelSight) {
  const yaw = transform.getUint8(20);
  checkVoxel(yaw < 4);
  const tx = transform.getInt32(8, true),
    ty = transform.getInt32(12, true) / 2,
    tz = transform.getInt32(16, true);
  const world = ([x, y, z]: VoxelPoint): VoxelPoint => {
    for (let i = 0; i < yaw; i++) [x, z] = [-z, x];
    return [(x + tx) / 16, (y + ty) / 16, (z + tz) / 16];
  };
  return {
    ...voxelLocalInterest(transform, {
      eye: sight.position,
      ahead: sight.target,
    }),
    world,
  };
}

type VoxelNear = ReturnType<typeof voxelNear>;
/** What stays drawn whatever way the camera looks: the ground about the eye and about the
 * support under it. A box in bricks enters at half a finest tile and leaves at a whole one, so
 * a step or a turn back finds it drawn. `held` says that the last cover drew it. Where memory is
 * `short` it gives way from the outside: first what is only kept, then all but the bricks touching
 * the eye and the support. */
function voxelNear(
  residents: readonly VoxelResident[],
  keys: Set<string>,
  { eye, ahead }: VoxelSight,
  header: RegionalHeader,
  short: number,
) {
  const side = header.tileBlocks / 16;
  const admit = short < 2 ? Math.max(1, Math.floor(side / 2)) : 1;
  const keep = short ? admit : 2 * admit;
  const [x, y, z] = eye;
  const key = regionalTileKey(0, Math.floor(x / side), Math.floor(z / side));
  let under: VoxelPoint | undefined;
  for (const { tile, directory } of keys.has(key) ? residents : [])
    if (tile && regionalTileKey(0, tile.x, tile.z) === key)
      for (const { at } of directory.bricks)
        if (at[0] === x && at[2] === z && at[1] <= y && at[1] >= (under?.[1] ?? at[1])) under = at;
  const gap = (at: VoxelPoint | undefined, min: VoxelPoint, max: VoxelPoint) =>
    at ? Math.max(...at.map((v, i) => Math.max(min[i]! - v - 1, v - max[i]!))) : Infinity;
  return (min: VoxelPoint, max: VoxelPoint, held: () => boolean) => {
    const away = Math.min(gap(eye, min, max), gap(under, min, max));
    return away < admit || gap(ahead, min, max) < 1 || (away < keep && held());
  };
}

/** Whether a published cover draws the near ground of one finest tile, so that the tile may
 * take the place of its parent. */
function voxelHolds(
  cover: VoxelCover,
  key: string,
  residents: readonly VoxelResident[],
  sight: VoxelSight,
  header: RegionalHeader,
  short: number,
) {
  if (!cover.keys.has(key)) return false;
  const near = voxelNear(residents, cover.keys, sight, header, short);
  const leaf = residents.find(({ tile }) => tile && regionalTileKey(0, tile.x, tile.z) === key);
  return !!leaf?.directory.bricks.every(
    ({ at }) =>
      (cover.visible.has(at) && !cover.shadowOnly.has(at)) ||
      !near(at, [at[0] + 1, at[1] + 1, at[2] + 1], () => false),
  );
}

function voxelFragmentCover(
  residents: readonly VoxelResident[],
  keys: Set<string>,
  sight: VoxelSight,
  header: RegionalHeader,
  near: VoxelNear,
  last: readonly VoxelCover[],
) {
  let signature = '';
  const side = header.tileBlocks;
  const fragments = new Map<RegionalFragment, RegionalPlacement[]>();
  const selected = new Map<string, RegionalFragment[]>();
  const sees = (min: VoxelPoint, max: VoxelPoint, held: () => boolean) => {
    const low: VoxelPoint = [min[0] / 16, min[1] / 16, min[2] / 16];
    const high: VoxelPoint = [max[0] / 16, max[1] / 16, max[2] / 16];
    return (
      voxelIntersects(keys, side, low, high) && (near(low, high, held) || sight.sees(low, high))
    );
  };
  for (const { placed, tile } of residents)
    for (const p of tile ? (placed ?? []) : []) {
      const design = header.archetypes[p.archetype]!;
      if (!design.fragments) continue;
      const rows = regionalFragmentView(
        design,
        p,
        sight.position,
        header.blockMeters,
        (min, max, f) =>
          sees(min, max, () => last.some((c) => !!c.selected.get(p.id)?.includes(f))),
        true,
        sight.target,
      );
      selected.set(p.id, rows);
      signature += '|' + JSON.stringify(rows.map((f) => f.id));
      for (const f of rows) {
        const placements = fragments.get(f) ?? [];
        placements.push(p);
        fragments.set(f, placements);
      }
    }
  return { fragments, selected, signature };
}
function voxelTerrainCover(
  directory: VoxelResident['directory'],
  sight: VoxelSight,
  visible: Set<VoxelPoint>,
  shadowOnly: Set<VoxelPoint>,
  near: VoxelNear,
  last: readonly VoxelCover[],
  only?: VoxelCover,
) {
  let signature = '';
  for (const [index, { at }] of directory.bricks.entries()) {
    if (only && !only.visible.has(at)) continue;
    const end: VoxelPoint = [at[0] + 1, at[1] + 1, at[2] + 1];
    if (!near(at, end, () => last.some((c) => c.visible.has(at))) && !sight.sees(at)) {
      if (!sight.casts(at)) continue;
      shadowOnly.add(at);
      signature += 's';
    }
    visible.add(at);
    signature += ':' + index;
  }
  return signature;
}
type VoxelChoice = {
  keys: Set<string>;
  sight: VoxelSight;
  side: number;
  near: VoxelNear;
  selected: VoxelCover['selected'];
  last: readonly VoxelCover[];
  only?: VoxelCover;
};
/** Puts the bricks of one resident that the cover draws into it, and names them for the
 * cover's signature. */
function voxelResidentCover(
  { tile, directory, placements, placed }: VoxelResident,
  { keys, sight, side, near, selected, last, only }: VoxelChoice,
  { visible, shadowOnly, views }: Pick<VoxelCover, 'visible' | 'shadowOnly' | 'views'>,
) {
  let signature = '';
  if (tile && keys.has(regionalTileKey(0, tile.x, tile.z))) {
    signature += '|' + tile.x + ',' + tile.z;
    signature += voxelTerrainCover(directory, sight, visible, shadowOnly, near, last, only);
  }
  for (const [slot, transform] of (placements ?? []).entries()) {
    const { eye, ahead, world } = voxelLocalView(transform, sight);
    const seen = new Set<VoxelPoint>();
    views.set(transform, { eye, ahead, visible: seen });
    signature += JSON.stringify([eye, ahead]);
    if (!selected.get(placed![slot]!.id)?.length) continue;
    for (const [index, { at }] of directory.bricks.entries()) {
      const [x, y, z] = world([at[0] * 16 + 8, at[1] * 16 + 8, at[2] * 16 + 8]);
      const min: VoxelPoint = [x - 0.5, y - 0.5, z - 0.5];
      const max: VoxelPoint = [x + 0.5, y + 0.5, z + 0.5];
      const held = () => last.some((c) => !!c.views.get(transform)?.visible.has(at));
      if (only && !only.views.get(transform)?.visible.has(at)) continue;
      if (!near(min, max, held) && !sight.sees(min)) continue;
      if (!voxelIntersects(keys, side, min, max)) continue;
      seen.add(at);
      signature += ':' + index;
    }
  }
  return signature;
}
function voxelCover(
  residents: readonly VoxelResident[],
  keys: Set<string>,
  sight: VoxelSight,
  header: RegionalHeader,
  pins: ReadonlySet<string>,
  last: readonly VoxelCover[] = [],
  short = 0,
): VoxelCover {
  const near = voxelNear(residents, keys, sight, header, short);
  const only = short === 3 ? last[0] : undefined;
  const visible = new Set<VoxelPoint>();
  const shadowOnly = new Set<VoxelPoint>();
  const views: VoxelCover['views'] = new Map();
  let signature = JSON.stringify([sight.eye, sight.ahead, ...pins]);
  const {
    fragments,
    selected,
    signature: parts,
  } = voxelFragmentCover(residents, keys, sight, header, near, last);
  signature += parts;
  const choice = { keys, sight, side: header.tileBlocks, near, selected, last, only };
  for (const resident of residents)
    signature += voxelResidentCover(resident, choice, { visible, shadowOnly, views });
  return {
    keys,
    pins,
    signature,
    visible,
    shadowOnly,
    eye: sight.eye,
    ahead: sight.ahead,
    views,
    fragments,
    selected,
  };
}
function voxelIntersects(keys: Set<string>, side: number, min: VoxelPoint, max: VoxelPoint) {
  for (let x = Math.floor((min[0] * 16) / side); x < (max[0] * 16) / side; x++)
    for (let z = Math.floor((min[2] * 16) / side); z < (max[2] * 16) / side; z++)
      if (keys.has(regionalTileKey(0, x, z))) return true;
  return false;
}
interface VoxelCover {
  keys: Set<string>;
  pins: ReadonlySet<string>;
  signature: string;
  visible: Set<VoxelPoint>;
  shadowOnly: Set<VoxelPoint>;
  eye: VoxelPoint;
  ahead?: VoxelPoint;
  views: Map<DataView, { eye: VoxelPoint; ahead?: VoxelPoint; visible: Set<VoxelPoint> }>;
  fragments: Map<RegionalFragment, RegionalPlacement[]>;
  selected: Map<string, RegionalFragment[]>;
}

/** The trim the last cover drew for a resident. The next one builds only what changed. */
const drawnTrims = new WeakMap<VoxelResident, ReadonlyMap<string, VoxelTrimSource | undefined>>();

async function voxelPlacementTrims(
  input: VoxelResident,
  section: VoxelSection,
  models: VoxelModels,
  cover: VoxelCover,
  demands: Uint8Array[],
  sources: VoxelMount['sources'],
) {
  const { directory } = input;
  const trims = new Map<DataView, { source: VoxelTrimSource; at: VoxelPoint }>();
  const shared = new Map<string, VoxelTrimSource | undefined>();
  for (const [i, transform] of (input.placements ?? []).entries()) {
    const rows = cover.selected.get(input.placed![i]!.id) ?? [];
    if (!rows.length) continue;
    const first = directory.bricks.find((_, index) => demands[i]![index] === 3);
    const key = JSON.stringify([first?.at, rows.map((f) => f.id)]);
    if (!shared.has(key))
      shared.set(
        key,
        // A released cover only drops the GPU copy. Three uploads it again when drawn.
        drawnTrims.get(input)?.get(key) ??
          (await voxelTrims(
            directory,
            section.trim,
            models,
            rows,
            input.layers,
            first?.at,
            sources.get(transform.getBigUint64(0, true))?.design,
          )),
      );
    const source = shared.get(key);
    if (source) trims.set(transform, { source, at: first!.at });
  }
  drawnTrims.set(input, shared);
  return trims;
}
function appendVoxelFaces(
  section: VoxelSection,
  faces: VoxelFace[],
  layers: VoxelResident['layers'],
) {
  const d = section.directory;
  const uv = d.uv.map(([a, b, c, e, x, y]) => {
    checkVoxel(x === 0 && y === 0);
    const turned = a === 0 && b === 1 && c === -1 && e === 0;
    checkVoxel(turned || (a === 1 && b === 0 && c === 0 && e === 1));
    return Number(turned);
  });
  for (const material of d.materials) {
    const rgb = material.tint && parseInt(material.tint.slice(1), 16);
    const layer = material.layer == null ? undefined : layers[material.layer];
    const bounds = layer?.plantBounds;
    faces.push({
      support: !d.size && !bounds && !!layer?.family.foliage,
      // The left edge stays below 128, so its top bit holds the layout.
      crop:
        bounds &&
        bounds[0] |
          (CARD_LAYOUT_NAMES.indexOf(layer.cards!) << 7) |
          (bounds[1] << 8) |
          (bounds[2] << 16),
      reach: material.layer == null ? 0 : regionalLayerReach(layers[material.layer]!),
      ground: !d.size,
      layer: material.layer,
      uv,
      tint:
        typeof rgb === 'number' ? ((rgb & 255) << 16) | (rgb & 0xff00) | (rgb >>> 16) : undefined,
    });
  }
}
function linkVoxelAnchors(
  runtime: VoxelRuntime,
  arena: VoxelArena,
  placements: ReadonlyMap<number, VoxelTrimPlacement>,
) {
  for (const [tile, trim] of placements) {
    for (const [id, row] of trim.source.rows.entries()) {
      arena.carriers(trim, id);
      for (const [x, y, z] of row.cells) checkVoxel(runtime.support({ tile, x, y, z }));
    }
  }
}
async function openVoxelRegion(
  module: SimulationInput,
  generation: VoxelGeneration,
  mount: VoxelMount,
  residents: readonly VoxelResident[],
  cover: VoxelCover,
  models: VoxelModels,
  signal: AbortSignal,
  shown?: { runtime: VoxelRuntime; arena: VoxelArena },
): Promise<Awaited<ReturnType<typeof openVoxelData>> & { arena: VoxelArena }> {
  const faces: VoxelFace[] = [];
  const previous = shown?.runtime;
  const arena = new VoxelArena(mount, faces, shown?.arena);
  const terrain = new Set<number>(),
    archetype = new Set<number>();
  const trims = new Map<DataView, { source: VoxelTrimSource; at: VoxelPoint }>();
  const placements = new Map<number, VoxelTrimPlacement>();
  let owned: VoxelRuntime | VoxelArena = arena;
  try {
    const linked = await openVoxelData(module, generation, residents, cover, signal, previous, {
      sink: arena,
      current: () => mount.current(),
      async section(input, section, demands) {
        appendVoxelFaces(section, faces, input.layers);
        const layers = input.tile ? terrain : archetype;
        for (const palette of section.palettes.values())
          for (const layer of palette.layers) layers.add(layer);
        for (const [key, trim] of await voxelPlacementTrims(
          input,
          section,
          models,
          cover,
          demands,
          mount.sources,
        ))
          trims.set(key, trim);
      },
      async prepare(bricks) {
        for (const [tile, brick] of bricks.entries()) {
          const row = trims.get(brick.transform);
          const trim = row?.at === brick.at ? arena.trim(row.source) : undefined;
          if (trim) placements.set(tile, trim);
          arena.add({ ...brick, trim });
        }
        // Any linked state can enter a drawable brick through a synchronous edit.
        if (bricks.some((brick) => brick.demand === 3))
          await Promise.all([
            mount.layers('terrain', [...terrain]),
            mount.layers('archetype', [...archetype]),
          ]);
      },
    });
    const { runtime } = linked;
    owned = runtime;
    linkVoxelAnchors(runtime, arena, placements);
    return { ...linked, arena };
  } catch (error) {
    owned.dispose();
    throw error;
  }
}
export { openVoxelRegion, voxelCover, voxelHolds };
export type { VoxelCover, VoxelSight };
