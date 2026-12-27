import type { TrimTables } from '../../structure/trim';
/**
 * Writes a planned world as the files of one generation: the scene, the texture arrays, archetypes,
 * one pack per tile and one index. Files come out one at a time, each tile after its children and its index line
 * after its pack, so that nothing of the world's size is held.
 */
import { spatialModel, spatialVolumes } from '../../../../../compiler/structure/meta/spatial';
import { compareText } from '@ashfox/internal-contracts';

import type { WorldModelBinding } from '../../../../../../../../packages/library/sdk/spec/lifeModels';
import {
  REGIONAL_INDEX_FORMAT,
  regionalTileKey,
} from '../../../../../../../../packages/library/sdk/spec/regionalIndex';
import type {
  RegionalArchetype,
  RegionalTarget,
  RegionalArrays,
  RegionalBatch,
  RegionalPropPage,
  RegionalFileRef,
  RegionalFlight,
  RegionalHeader,
  RegionalInterior,
  RegionalMaps,
  RegionalOutput,
} from '../../../../../../../../packages/library/sdk/spec/regionalIndex';
import { normalizeTerrain, type TileRange } from '../../../../../compiler/world/regions';
import type { RegionalInput, RegionalPlan } from '../../../../../compiler/world/regional';
import { sha256ByteDigest } from '../../../../../provenance/digest';
import { captureQuads, bindQuads } from './quads';
import { bindSources } from '../../ownership';
import { parseGlbContainer } from '../../mesh/glb';
import type { StructureArchetype } from '../../structure/structureArchetype';
import {
  ArrayLayers,
  archetypeArray,
  arrayReport,
  writeArray,
  type ArrayReport,
  type RegionalEncoder,
} from './arrays';
import { buildContext } from './context';
import { voxelStructure } from './voxelStructure';
import { fromPivot } from './designs';
import { coverageReach } from './coverage';
import { exteriorOf, type Exterior } from './exterior';
import { externalModel, regionalClusterRuns, structureLayers, type ExternalModel } from './maps';
import { PropPages } from './propPages';
import { jsonLine, output, packTile } from './pack';
import type { ResolvedRegionalScene } from './scene';
import { runRegionalJob } from './tile';
import type { RegionalContext, RegionalSurfaces, Solid } from './types';
import type { BlockTileSource, BlockReduction } from './blockTiles';
import { leafCutter, walkTiles, type RegionalMarks, type RegionalPool } from './walk';

/** What a placed kind hands the writer. */
export type RegionalModel = { readonly volumes?: Parameters<typeof spatialVolumes>[1] } &
  /** A structure: its exterior samples the archetype array. */
  (
    | { readonly structure: StructureArchetype }
    /** A model with its own images: `exterior.glb` and the files beside it. */
    | {
        readonly physics?: Parameters<typeof spatialModel>;
        readonly actions?: WorldModelBinding['actions'];
        readonly targets?: readonly RegionalTarget[];
        readonly files: readonly { readonly role: string; readonly bytes: Uint8Array }[];
      }
  );

export interface RegionalWrite {
  /** Optional in-memory inputs for the host compiler. Retain only siblings
   * along editable paths. Neither callback changes the published generation. */
  readonly edits?: {
    begin(source: BlockTileSource): void;
    retain(key: string, child: BlockReduction): void;
  };
  readonly input: RegionalInput;
  readonly plan: RegionalPlan;
  readonly surfaces: RegionalSurfaces;
  /** From `resolveRegionalScene` for the same input and plan. */
  readonly scene: ResolvedRegionalScene;
  /** Digest of the sources, from `collectWorldDependencies`. */
  readonly revision: string;
  /** The model of a placed structure, prop or actor. */
  readonly archetypeOf: (packId: string) => Promise<RegionalModel>;
  /** The model in a file that a structure places. */
  readonly propOf: (file: string) => Promise<RegionalModel>;
  /** Makes the KTX2 file of an array or of a map. */
  readonly encode: RegionalEncoder;
  /** Workers for this context; without it tiles are built here, one after the other. */
  readonly poolOf?: (context: RegionalContext, inline: RegionalPool) => RegionalPool;
  readonly signal?: AbortSignal;
  /** The largest file the generation holds in one piece; `WORLD_PART_MAX_BYTES` unless tested. */
  readonly partBytes?: number;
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

const neighboursOf = ({ holds }: Exterior, level: number, x: number, z: number): number => {
  let mask = 0;
  let bit = 0;
  for (let dz = -1; dz <= 1; dz += 1) {
    for (let dx = -1; dx <= 1; dx += 1) {
      if (dx === 0 && dz === 0) continue;
      if (holds(level, x + dx, z + dz)) mask |= 1 << bit;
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
const modelOf = async (
  archetypeOf: RegionalWrite['archetypeOf'],
  id: string,
): Promise<RegionalModel> => {
  const model = await archetypeOf(id).catch((cause: unknown) => {
    const detail = cause instanceof Error ? ' — ' + cause.message : '';
    throw new Error(`Archetype "${id}" cannot be built${detail}`, { cause });
  });
  if ('structure' in model) return model;
  const exterior = model.files.find(({ role }) => role === 'exterior.glb');
  if (exterior && parseGlbContainer(exterior.bytes)) return model;
  throw new Error(`Archetype "${id}" has no exterior.glb model`);
};

/** Separate maps remain for ordinary scenes, including indoor uses of a shared prop. */
async function* writeMaps(
  write: RegionalWrite,
  external: ExternalModel,
  path: (name: string) => string,
): AsyncGenerator<RegionalOutput, RegionalMaps[]> {
  const maps: RegionalMaps[] = [];
  const refs: RegionalFileRef[] = [];
  for (const [number, image] of external.images.entries()) {
    const ktx = await write.encode(image);
    refs.push(yield* output(path(`map${number}.ktx2`), ktx, write.partBytes));
  }
  for (const { base, mr, normal } of external.maps)
    maps.push({
      base: refs[base]!,
      ...(mr === undefined ? {} : { mr: refs[mr]! }),
      ...(normal === undefined ? {} : { normal: refs[normal]! }),
    });
  return maps;
}

async function* writeStructure(
  write: RegionalWrite,
  structure: StructureArchetype,
  path: (name: string) => string,
  layers: readonly number[],
  pages: boolean,
  trim: TrimTables | undefined,
): AsyncGenerator<
  RegionalOutput,
  Pick<RegionalArchetype, 'files' | 'bounds' | 'batch' | 'targets' | 'leaves'>
> {
  const targets: RegionalTarget[] = [];
  const { glb, interior, bounds } = structure;
  const outside = pages && !structure.leaves && !interior && !structure.props.length;
  let batch: RegionalBatch | undefined;
  const files = [];
  for (const [role, make] of [
    ['exterior.glb', glb],
    ['interior.glb', interior],
  ] as const) {
    if (!make) continue;
    const bytes = await make(layers, targets, trim);
    if (write.edits && !outside) captureQuads(write, bytes);
    if (outside) {
      const runs = regionalClusterRuns(bytes);
      if (runs) batch = { runs, surfaces: [] };
    }
    files.push({
      role,
      layers: structureLayers(bytes),
      ...(yield* output(path(role), bytes, write.partBytes)),
    });
  }
  return { files, bounds, batch, targets, leaves: structure.leaves };
}

/** The files of one kind, its box, and for a model with its own images the maps of its materials. */
async function* writeModel(
  write: RegionalWrite,
  at: number,
  model: RegionalModel,
  layers: () => readonly number[],
  pages: PropPages | undefined,
  furnished: boolean,
  trim: TrimTables | undefined,
): AsyncGenerator<
  RegionalOutput,
  Pick<RegionalArchetype, 'files' | 'bounds' | 'maps' | 'batch' | 'targets' | 'leaves'> & {
    body?: ReturnType<typeof spatialModel>['body'];
  }
> {
  const path = (name: string) => `archetypes/${at}_${name}`;
  if ('structure' in model)
    return yield* writeStructure(write, model.structure, path, layers(), !!pages, trim);
  const spatial = model.physics && spatialModel(...model.physics);
  const files = [];
  let maps: RegionalMaps[] | undefined;
  let bounds!: RegionalArchetype['bounds'];
  let batch: RegionalBatch | undefined;
  for (const { role, bytes } of model.files) {
    if (role !== 'exterior.glb') {
      files.push({ role, ...(yield* output(path(role), bytes, write.partBytes)) });
      continue;
    }
    const external = await externalModel(bytes, !!pages && !spatial?.leaves, spatial?.leaves);
    bounds = external.bounds;
    files.push({ role, ...(yield* output(path(role), external.glb, write.partBytes)) });
    if (external.runs && pages) {
      const surfaces = pages.add(external);
      if (surfaces) batch = { runs: external.runs, surfaces };
    }
    if (!batch || furnished) maps = yield* writeMaps(write, external, path);
  }
  return { files, bounds, batch, maps, ...spatial, targets: model.targets };
}

interface Kind {
  readonly id: string;
  readonly model: RegionalModel;
  readonly pivot: readonly [number, number];
}

/** The digest of a single file. The file can still contain animation clips. */
const singleFileDigest = (model: RegionalModel): string | null =>
  'files' in model && model.files.length === 1
    ? sha256ByteDigest(model.files[0]!.bytes) +
      (model.volumes?.length ? sha256ByteDigest(jsonLine(model.volumes)) : '') +
      (model.physics ? sha256ByteDigest(jsonLine(spatialModel(...model.physics))) : '') +
      (model.targets?.length ? JSON.stringify(model.targets) : '')
    : null;

/**
 * The models that structures place beyond the planned kinds, and the number of the archetype that
 * draws each file. A model is stored once however many files or buildings bring it, and in the
 * order of its content; motion is not drawn, so only its `exterior.glb` goes in.
 */
const propKinds = async (write: RegionalWrite, planned: readonly Kind[]) => {
  const files = planned.flatMap(({ model }) =>
    'structure' in model ? model.structure.props.map((prop) => prop.source) : [],
  );
  const stored = new Map<string, number>();
  for (const [at, { model }] of planned.entries()) {
    const digest = singleFileDigest(model);
    if (digest) stored.set(digest, at);
  }
  const added = new Map<string, Kind>();
  const digests = new Map<string, string>();
  for (const file of [...new Set(files)].sort(compareText)) {
    const whole = await modelOf(write.propOf, file);
    if ('structure' in whole) throw new Error(`A structure cannot stand in another: ${file}`);
    const model = {
      physics: whole.physics,
      volumes: whole.volumes,
      targets: whole.targets,
      files: whole.files.filter(({ role }) => role === 'exterior.glb'),
    };
    const digest = singleFileDigest(model)!;
    digests.set(file, digest);
    if (!stored.has(digest) && !added.has(digest)) {
      added.set(digest, { id: file, model, pivot: [0, 0] });
    }
  }
  const kinds: Kind[] = [];
  for (const [digest, kind] of [...added].sort(([a], [b]) => compareText(a, b))) {
    stored.set(digest, planned.length + kinds.push(kind) - 1);
  }
  const numberOf = (file: string): number => stored.get(digests.get(file)!)!;
  return { kinds, numberOf };
};

/**
 * The inside of a structure as its archetype states it. A reader turns a prop about the pivot of
 * its archetype and puts that pivot at `position` from the pivot of the building, so the position
 * carries the pivot of the prop turned with it.
 */
const insideOf = (
  { props, interior }: StructureArchetype,
  geometry: Pick<RegionalInterior, 'rooms' | 'origin'>,
  [x, z]: readonly [number, number],
  numberOf: (file: string) => number,
  kinds: readonly Kind[],
  propOrder: number[],
): RegionalInterior => ({
  rooms: geometry.rooms,
  origin: [geometry.origin[0] - x, geometry.origin[1], geometry.origin[2] - z],
  shell: !!interior,
  props: props
    .map(({ source, position, rotation, occurrence }, index) => {
      const archetype = numberOf(source);
      const {
        pivot: [px, pz],
        model,
      } = kinds[archetype]!;
      const turn = (rotation * Math.PI) / 180;
      const [cos, sin] = [Math.round(Math.cos(turn)), Math.round(Math.sin(turn))];
      const at = [
        position[0] + cos * px + sin * pz - x,
        position[1],
        position[2] - sin * px + cos * pz - z,
      ] as const;
      return {
        archetype,
        index,
        position: at,
        rotation,
        ...('files' in model && model.targets?.length ? { occurrence } : {}),
      };
    })
    .sort(
      (a, b) =>
        a.archetype - b.archetype ||
        a.position[0] - b.position[0] ||
        a.position[1] - b.position[1] ||
        a.position[2] - b.position[2] ||
        a.rotation - b.rotation,
    )
    .map(({ index, ...prop }) => {
      propOrder.push(index);
      return prop;
    }),
});

const placedDesign = (
  design: Parameters<typeof fromPivot>[0],
  model: RegionalModel,
  pivot: Kind['pivot'],
) => {
  const placed = fromPivot(design, pivot);
  if (!placed.behaviour) return placed;
  if (!('actions' in model) || !model.actions) throw new Error('Actor has no motion selection');
  return { ...placed, behaviour: { ...placed.behaviour, actions: model.actions } };
};

async function* modelFiles(
  write: RegionalWrite,
  at: number,
  model: RegionalModel,
  body: ReturnType<typeof spatialModel>['body'] | undefined,
  files: RegionalArchetype['files'],
  trim: TrimTables | undefined,
  id: string,
  layers: readonly number[],
  order: readonly number[],
): AsyncGenerator<RegionalOutput, RegionalArchetype['files']> {
  if ('structure' in model && !body) throw new Error('Missing spatial grid');

  const meters = write.plan.terrain.blockMeters;
  const source = body ?? { boxes: [], frames: {}, solids: [], sockets: [], ports: [] };
  const spatial = yield* output(
    'archetypes/' + at + '_spatial.json',
    jsonLine(
      spatialVolumes(source, model.volumes ?? [], 'structure' in model ? meters : 1 / 16, meters),
    ),
    write.partBytes,
  );
  const assets = [...files, { role: 'spatial.json', ...spatial }];
  if (trim && 'structure' in model) {
    const bytes = voxelStructure(id, model.structure, layers, order, trim);
    const ref = yield* output('archetypes/' + at + '_bricks.bin', bytes, write.partBytes);
    assets.push({ role: 'bricks.bin', ...ref });
  }
  return assets;
}

/**
 * Everything the plan places, sorted, then the models standing in its structures, with the files
 * of each, and the array its structures share. The array needs every structure's tiles, so all
 * models are built before the first is written.
 */
async function* writeArchetypes(
  write: RegionalWrite,
  context: RegionalContext,
  store: ArrayLayers,
): AsyncGenerator<
  RegionalOutput,
  {
    layersFor: BlockTileSource['layersFor'];
    archetypes: RegionalArchetype[];
    shared: RegionalArrays['archetype'];
    propPages: RegionalPropPage[];
    setBy?: string;
  }
> {
  const { plan, scene } = write;
  const placed = plan.zones.flatMap((zone) => [...zone.structures, ...zone.objects]);
  const planned = [...placed, ...plan.flights].map((item) => item.packId);
  const ids = [...new Set([...planned, ...context.decorations.values()])].sort();
  const structures = new Map(
    plan.zones.flatMap((zone) =>
      zone.structures.map((s) => [s.packId, {} as TrimTables] as const),
    ),
  );
  const own: Kind[] = [];
  for (const id of ids) {
    const model = await modelOf(write.archetypeOf, id);
    own.push({ id, model, pivot: pivotOf(context.solids.get(id)!, structures.has(id)) });
  }
  const props = await propKinds(write, own);
  const kinds = [...own, ...props.kinds];
  const tiles = kinds.map(({ model }) => ('structure' in model ? model.structure.tiles : []));
  const array = archetypeArray(tiles.flat(), write.input.intent.sourcePath);
  let shared: RegionalArrays['archetype'];
  if (array.layers.length > 0) {
    const files = yield* writeArray(array, store);
    shared = { ...files, glowFrom: array.glowFrom };
  }
  const pages = new PropPages();
  const furnished = new Set(
    own.flatMap(({ model }) =>
      'structure' in model ? model.structure.props.map((p) => props.numberOf(p.source)) : [],
    ),
  );
  const moving = new Set(plan.flights.map((f) => f.packId));
  const archetypes: RegionalArchetype[] = [];
  let taken = 0;
  for (const [at, { id, model, pivot }] of kinds.entries()) {
    const layers = array.placed.slice(taken, (taken += tiles[at]!.length));
    const design = scene.designs.get(id);
    const eligible =
      at < own.length &&
      !structures.has(id) &&
      !moving.has(id) &&
      !design?.behaviour &&
      !design?.interior?.rooms.length &&
      ('structure' in model || model.files.length === 1);
    const trim = structures.get(id);
    const {
      files,
      bounds,
      maps,
      batch,
      targets,
      leaves,
      body = design?.spatial,
    } = yield* writeModel(
      write,
      at,
      model,
      () => layers,
      eligible ? pages : undefined,
      furnished.has(at),
      trim,
    );
    const [x, z] = pivot;
    const { min, max } = bounds;
    const propOrder: number[] = [];
    const inside =
      'structure' in model
        ? insideOf(
            model.structure,
            scene.designs.get(id)!.interior!,
            pivot,
            props.numberOf,
            kinds,
            propOrder,
          )
        : undefined;
    archetypes.push({
      id,
      pivot,
      bounds: { min: [min[0] - x, min[1], min[2] - z], max: [max[0] - x, max[1], max[2] - z] },
      files: yield* modelFiles(write, at, model, body, files, trim, id, layers, propOrder),
      ...(leaves ? { leaves } : {}),
      ...(targets?.length ? { targets } : {}),
      ...(maps ? { maps } : {}),
      ...(batch ? { batch } : {}),
      // A model that only stands in structures has no design: its light is in theirs.
      ...(at < own.length ? placedDesign(design!, model, pivot) : {}),
      ...(inside ? { interior: inside } : {}),
    });
  }
  const propPages = yield* pages.write(store);
  bindQuads(write, array.layersFor);
  return {
    archetypes: archetypes.map((k) => bindSources(k, archetypes)),
    shared,
    propPages,
    layersFor: array.layersFor,
    setBy: array.largest,
  };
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
  const bytes = jsonLine(write.scene.file);
  const scene = yield* output('scene.json', bytes, write.partBytes);
  const store = new ArrayLayers(write.encode, write.partBytes);
  const ground = yield* writeArray(built.terrain, store);
  const { archetypes, shared, propPages, setBy, layersFor } = yield* writeArchetypes(
    write,
    context,
    store,
  );
  const numbers = new Map(archetypes.map((archetype, at) => [archetype.id, at]));
  const archetypeOf = (packId: string) => numbers.get(packId)!;
  const terrain = normalizeTerrain(plan.terrain);
  const bounds: TileRange = terrain;
  const exterior = exteriorOf(plan, context, coverageReach(write.input, plan));
  const { rootLevel, roots } = exterior;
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
    scene,
    arrays: { terrain: ground, ...(shared ? { archetype: shared } : {}) },
    roots,
    archetypes,
    ...(propPages.length ? { propPages } : {}),
    flights: flightsOf(plan, archetypeOf),
  };
  yield { kind: 'index', bytes: jsonLine(header) };
  const marks: RegionalMarks = { slices: 0, inWork: 0, tiles: 0 };
  const inline = inlinePool(context);
  const pool = write.poolOf?.(context, inline) ?? inline;
  let tiles = 0;
  try {
    const walk = { plan, context, pool, bounds, exterior, signal, marks };
    write.edits?.begin({
      header,
      context,
      cut: leafCutter(walk),
      rimOf: exterior.rimOf,
      layersFor,
    });
    for await (const walked of walkTiles(walk, rootLevel, roots)) {
      const { level, x, z } = walked;
      if (write.edits) {
        const { columns, lights, errorTicks } = walked.built;
        write.edits.retain(regionalTileKey(level, x, z), {
          columns,
          lights,
          errorTicks,
          placements: walked.placements,
        });
      }
      const { file, record } = packTile(walked, neighboursOf(exterior, level, x, z), archetypeOf);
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
