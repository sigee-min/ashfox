/**
 * Writes a planned world as the files of one generation: the scene, textures, archetypes, one pack
 * per tile and one index. Files come out one at a time, each tile after its children and its index line
 * after its pack, so that nothing of the world's size is held.
 */
import { REGIONAL_INDEX_FORMAT } from '../../../../../../../../packages/library/sdk/spec/regionalIndex';
import type {
  RegionalArchetype,
  RegionalFlight,
  RegionalHeader,
  RegionalOutput,
} from '../../../../../../../../packages/library/sdk/spec/regionalIndex';
import { floorDiv, normalizeTerrain, type TileRange } from '../../../../../compiler/world/regions';
import type { RegionalInput, RegionalPlan } from '../../../../../compiler/world/regional';
import { parseGlbContainer } from '../../mesh/glb';
import type { TerrainLayerIndex } from '../terrainLayers';
import { buildContext } from './context';
import type { RegionalTexture } from './surfaces';
import { fromPivot } from './designs';
import { fileRef, jsonLine, packTile } from './pack';
import type { ResolvedRegionalScene } from './scene';
import { runRegionalJob } from './tile';
import type { RegionalContext, RegionalSurfaces, Solid } from './types';
import { inBounds, walkTiles, type RegionalMarks, type RegionalPool } from './walk';

const ROOT_LIMIT = 4;

export interface RegionalWrite {
  readonly input: RegionalInput;
  readonly plan: RegionalPlan;
  readonly surfaces: RegionalSurfaces;
  /** From `resolveRegionalScene` for the same input and plan. */
  readonly scene: ResolvedRegionalScene;
  /** Digest of the sources, from `collectWorldDependencies`. */
  readonly revision: string;
  /** The runtime files of a placed structure, prop or actor. */
  readonly archetypeOf: (
    packId: string,
  ) => Promise<readonly { readonly role: string; readonly bytes: Uint8Array }[]>;
  /** The sheets of the world and what a runtime loads beside them, such as their arrays. */
  readonly texturesOf: (
    sheets: readonly RegionalTexture[],
    index: TerrainLayerIndex,
  ) => Promise<readonly RegionalTexture[]>;
  /** Workers for this context; without it tiles are built here, one after the other. */
  readonly poolOf?: (context: RegionalContext) => RegionalPool;
  readonly signal?: AbortSignal;
}

export interface RegionalReport {
  readonly tiles: number;
  readonly marks: Readonly<RegionalMarks>;
}

const inlinePool = (context: RegionalContext): RegionalPool => ({
  size: 1,
  run: async (job) => runRegionalJob(job, context),
  close: async () => undefined,
});

/** The first level at which at most four tiles cover the world. */
const rootsOf = (bounds: TileRange) => {
  for (let level = 0; ; level += 1) {
    const side = 2 ** level;
    const [minX, minZ] = [floorDiv(bounds.minTx, side), floorDiv(bounds.minTz, side)];
    const maxX = floorDiv(bounds.maxTx - 1, side);
    const maxZ = floorDiv(bounds.maxTz - 1, side);
    if ((maxX - minX + 1) * (maxZ - minZ + 1) > ROOT_LIMIT) continue;
    const roots: [number, number][] = [];
    for (let z = minZ; z <= maxZ; z += 1) {
      for (let x = minX; x <= maxX; x += 1) roots.push([x, z]);
    }
    return { rootLevel: level, roots };
  }
};

const neighboursOf = (bounds: TileRange, level: number, x: number, z: number): number => {
  let mask = 0;
  let bit = 0;
  for (let dz = -1; dz <= 1; dz += 1) {
    for (let dx = -1; dx <= 1; dx += 1) {
      if (dx === 0 && dz === 0) continue;
      if (inBounds(bounds, level, x + dx, z + dz)) mask |= 1 << bit;
      bit += 1;
    }
  }
  return mask;
};

/**
 * The point of a file that lands on the anchor. A grid file has its origin in the middle of its
 * grid; a structure is anchored by its first cell, a prop by the middle of what stands.
 */
const pivotOf = ({ size, pivot }: Solid, structure: boolean): readonly [number, number] => {
  const [x, z] = structure ? [0.5, 0.5] : pivot;
  return [x - size[0] / 2, z - size[2] / 2];
};

/** The files of one kind. A kind without its model fails the build under its own name. */
const filesOf = async ({ archetypeOf }: RegionalWrite, id: string) => {
  const files = await archetypeOf(id).catch((cause: unknown) => {
    throw new Error(`Archetype "${id}" cannot be built`, { cause });
  });
  const model = files.find(({ role }) => role === 'exterior.glb');
  if (model && parseGlbContainer(model.bytes)) return files;
  throw new Error(`Archetype "${id}" has no exterior.glb model`);
};

/** Everything the plan places, sorted, with the files of each. */
async function* writeArchetypes(
  write: RegionalWrite,
  context: RegionalContext,
): AsyncGenerator<RegionalOutput, RegionalArchetype[]> {
  const { plan, scene } = write;
  const placed = plan.zones.flatMap((zone) => [...zone.structures, ...zone.objects]);
  const planned = [...placed, ...plan.flights].map((item) => item.packId);
  const ids = [...new Set([...planned, ...context.decorations.values()])].sort();
  const structures = new Set(plan.zones.flatMap((zone) => zone.structures.map((s) => s.packId)));
  const archetypes: RegionalArchetype[] = [];
  for (const [at, id] of ids.entries()) {
    const files = [];
    for (const { role, bytes } of await filesOf(write, id)) {
      const file = { path: `archetypes/${at}_${role}`, bytes };
      yield { kind: 'file', ...file };
      files.push({ role, ...fileRef(file) });
    }
    const pivot = pivotOf(context.solids.get(id)!, structures.has(id));
    archetypes.push({ id, pivot, files, ...fromPivot(scene.designs.get(id)!, pivot) });
  }
  return archetypes;
}

const flightsOf = (plan: RegionalPlan, archetypeOf: (id: string) => number): RegionalFlight[] =>
  plan.flights.map(({ id, packId, count, home, radius, reach, altitude, extent }) => ({
    id,
    archetype: archetypeOf(packId),
    count,
    home,
    radius,
    reach,
    altitude,
    extent,
  }));

export async function* writeRegional(
  write: RegionalWrite,
): AsyncGenerator<RegionalOutput, RegionalReport> {
  const { plan, signal } = write;
  const { atmosphere } = write.scene.file;
  const built = buildContext(write.input, plan, write.surfaces, atmosphere);
  const { context } = built;
  const textures = await write.texturesOf(built.textures, built.arrayIndex);
  const scene = { path: 'scene.json', bytes: jsonLine(write.scene.file) };
  yield { kind: 'file', ...scene };
  for (const texture of textures) yield { kind: 'file', ...texture };
  const archetypes = yield* writeArchetypes(write, context);
  const numbers = new Map(archetypes.map((archetype, at) => [archetype.id, at]));
  const archetypeOf = (packId: string) => numbers.get(packId)!;
  const terrain = normalizeTerrain(plan.terrain);
  const bounds: TileRange = terrain;
  const { rootLevel, roots } = rootsOf(bounds);
  const header: RegionalHeader = {
    format: REGIONAL_INDEX_FORMAT,
    revision: write.revision,
    seed: plan.seed,
    blockMeters: context.blockMeters,
    floorTick: context.floorTick,
    tileBlocks: terrain.tileBlocks,
    bounds: {
      minTx: bounds.minTx,
      minTz: bounds.minTz,
      maxTx: bounds.maxTx,
      maxTz: bounds.maxTz,
    },
    rootLevel,
    roots,
    scene: fileRef(scene),
    textures: textures.map(fileRef),
    archetypes,
    flights: flightsOf(plan, archetypeOf),
  };
  yield { kind: 'index', bytes: jsonLine(header) };
  const marks: RegionalMarks = { slices: 0, inWork: 0, tiles: 0 };
  const pool = (write.poolOf ?? inlinePool)(context);
  let tiles = 0;
  try {
    const walk = { plan, context, pool, bounds, signal, marks };
    for await (const walked of walkTiles(walk, rootLevel, roots)) {
      const { level, x, z } = walked;
      const { file, record } = packTile(walked, neighboursOf(bounds, level, x, z), archetypeOf);
      yield { kind: 'file', ...file };
      yield { kind: 'index', bytes: jsonLine(record) };
      tiles += 1;
    }
  } finally {
    await pool.close();
  }
  signal?.throwIfAborted();
  yield { kind: 'index', bytes: jsonLine({ tiles }) };
  return { tiles, marks };
}
