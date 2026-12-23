/**
 * Writes a planned world as the files of one generation: the scene, the texture arrays, archetypes,
 * one pack per tile and one index. Files come out one at a time, each tile after its children and its index line
 * after its pack, so that nothing of the world's size is held.
 */
import { REGIONAL_INDEX_FORMAT } from '../../../../../../../../packages/library/sdk/spec/regionalIndex';
import type {
  RegionalArchetype,
  RegionalArrays,
  RegionalFileRef,
  RegionalFlight,
  RegionalHeader,
  RegionalMaps,
  RegionalOutput,
} from '../../../../../../../../packages/library/sdk/spec/regionalIndex';
import { floorDiv, normalizeTerrain, type TileRange } from '../../../../../compiler/world/regions';
import type { RegionalInput, RegionalPlan } from '../../../../../compiler/world/regional';
import { parseGlbContainer } from '../../mesh/glb';
import type { StructureArchetype } from '../../structure/structureArchetype';
import {
  archetypeArray,
  arrayReport,
  writeArray,
  type ArrayReport,
  type RegionalEncoder,
} from './arrays';
import { buildContext } from './context';
import { fromPivot } from './designs';
import { externalModel } from './maps';
import { fileRef, jsonLine, packTile } from './pack';
import type { ResolvedRegionalScene } from './scene';
import { runRegionalJob } from './tile';
import type { RegionalContext, RegionalSurfaces, Solid } from './types';
import { inBounds, walkTiles, type RegionalMarks, type RegionalPool } from './walk';

const ROOT_LIMIT = 4;

/** What a placed kind hands the writer. */
export type RegionalModel =
  /** A structure: its exterior samples the archetype array. */
  | { readonly structure: StructureArchetype }
  /** A model with its own images: `exterior.glb` and the files beside it. */
  | { readonly files: readonly { readonly role: string; readonly bytes: Uint8Array }[] };

export interface RegionalWrite {
  readonly input: RegionalInput;
  readonly plan: RegionalPlan;
  readonly surfaces: RegionalSurfaces;
  /** From `resolveRegionalScene` for the same input and plan. */
  readonly scene: ResolvedRegionalScene;
  /** Digest of the sources, from `collectWorldDependencies`. */
  readonly revision: string;
  /** The model of a placed structure, prop or actor. */
  readonly archetypeOf: (packId: string) => Promise<RegionalModel>;
  /** Makes the KTX2 file of an array or of a map. */
  readonly encode: RegionalEncoder;
  /** Workers for this context; without it tiles are built here, one after the other. */
  readonly poolOf?: (context: RegionalContext) => RegionalPool;
  readonly signal?: AbortSignal;
}

export interface RegionalReport {
  readonly tiles: number;
  readonly marks: Readonly<RegionalMarks>;
  readonly arrays: {
    readonly terrain: ArrayReport;
    /** `setBy` is the surface whose size every layer of the array takes. */
    readonly archetype?: ArrayReport & { readonly setBy: string };
  };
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

/** The model of one kind. A kind that cannot be built fails under its own name. */
const modelOf = async ({ archetypeOf }: RegionalWrite, id: string): Promise<RegionalModel> => {
  const model = await archetypeOf(id).catch((cause: unknown) => {
    throw new Error(`Archetype "${id}" cannot be built`, { cause });
  });
  if ('structure' in model) return model;
  const exterior = model.files.find(({ role }) => role === 'exterior.glb');
  if (exterior && parseGlbContainer(exterior.bytes)) return model;
  throw new Error(`Archetype "${id}" has no exterior.glb model`);
};

/** A file of the generation, and what the header says of it. */
function* output(path: string, bytes: Uint8Array): Generator<RegionalOutput, RegionalFileRef> {
  yield { kind: 'file', path, bytes };
  return fileRef({ path, bytes });
}

/** The files of one kind, its box, and for a model with its own images the maps of its materials. */
async function* writeModel(
  write: RegionalWrite,
  at: number,
  model: RegionalModel,
  layers: () => readonly number[],
): AsyncGenerator<RegionalOutput, Pick<RegionalArchetype, 'files' | 'bounds' | 'maps'>> {
  const path = (name: string) => `archetypes/${at}_${name}`;
  if ('structure' in model) {
    const bytes = await model.structure.glb(layers());
    const file = yield* output(path('exterior.glb'), bytes);
    return { files: [{ role: 'exterior.glb', ...file }], bounds: model.structure.bounds };
  }
  const files = [];
  const maps: RegionalMaps[] = [];
  let bounds!: RegionalArchetype['bounds'];
  for (const { role, bytes } of model.files) {
    if (role !== 'exterior.glb') {
      files.push({ role, ...(yield* output(path(role), bytes)) });
      continue;
    }
    const external = await externalModel(bytes);
    bounds = external.bounds;
    files.push({ role, ...(yield* output(path(role), external.glb)) });
    const refs: RegionalFileRef[] = [];
    for (const [number, image] of external.images.entries())
      refs.push(yield* output(path(`map${number}.ktx2`), await write.encode(image)));
    for (const { base, mr, normal } of external.maps)
      maps.push({
        base: refs[base]!,
        ...(mr === undefined ? {} : { mr: refs[mr]! }),
        ...(normal === undefined ? {} : { normal: refs[normal]! }),
      });
  }
  return { files, bounds, maps };
}

/**
 * Everything the plan places, sorted, with the files of each, and the array its structures share.
 * The array needs every structure's tiles, so all models are built before the first is written.
 */
async function* writeArchetypes(
  write: RegionalWrite,
  context: RegionalContext,
): AsyncGenerator<
  RegionalOutput,
  { archetypes: RegionalArchetype[]; shared: RegionalArrays['archetype']; setBy?: string }
> {
  const { plan, scene } = write;
  const placed = plan.zones.flatMap((zone) => [...zone.structures, ...zone.objects]);
  const planned = [...placed, ...plan.flights].map((item) => item.packId);
  const ids = [...new Set([...planned, ...context.decorations.values()])].sort();
  const structures = new Set(plan.zones.flatMap((zone) => zone.structures.map((s) => s.packId)));
  const models: RegionalModel[] = [];
  for (const id of ids) models.push(await modelOf(write, id));
  const tiles = models.map((model) => ('structure' in model ? model.structure.tiles : []));
  const array = archetypeArray(tiles.flat(), write.input.intent.sourcePath);
  let shared: RegionalArrays['archetype'];
  if (array.layers.length > 0) {
    const files = yield* writeArray('archetype', array, write.encode);
    shared = { ...files, glowFrom: array.glowFrom };
  }
  const archetypes: RegionalArchetype[] = [];
  let taken = 0;
  for (const [at, id] of ids.entries()) {
    const own = array.placed.slice(taken, (taken += tiles[at]!.length));
    const model = models[at]!;
    const { files, bounds, maps } = yield* writeModel(write, at, model, () => own);
    const lampGroups = 'structure' in model ? model.structure.lampGroups : undefined;
    const pivot = pivotOf(context.solids.get(id)!, structures.has(id));
    const [x, z] = pivot;
    const { min, max } = bounds;
    archetypes.push({
      id,
      pivot,
      bounds: { min: [min[0] - x, min[1], min[2] - z], max: [max[0] - x, max[1], max[2] - z] },
      files,
      ...(maps ? { maps } : {}),
      ...(lampGroups ? { lampGroups } : {}),
      ...fromPivot(scene.designs.get(id)!, pivot),
    });
  }
  return { archetypes, shared, setBy: array.largest };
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
  const { lamps } = write.scene;
  const built = buildContext(write.input, plan, write.surfaces, { atmosphere, lamps });
  const { context } = built;
  const scene = { path: 'scene.json', bytes: jsonLine(write.scene.file) };
  yield { kind: 'file', ...scene };
  const ground = yield* writeArray('terrain', built.terrain, write.encode);
  const { archetypes, shared, setBy } = yield* writeArchetypes(write, context);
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
    arrays: { terrain: ground, ...(shared ? { archetype: shared } : {}) },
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
  const arrays = {
    terrain: arrayReport(ground),
    ...(shared ? { archetype: { ...arrayReport(shared), setBy: setBy! } } : {}),
  };
  return { tiles, marks, arrays };
}
