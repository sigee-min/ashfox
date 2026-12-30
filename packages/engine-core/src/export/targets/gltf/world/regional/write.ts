/**
 * Writes a planned world as the files of one generation: the scene, the texture arrays, archetypes,
 * one pack per tile and one index. Files come out one at a time, each tile after its children and its index line
 * after its pack, so that nothing of the world's size is held.
 */
import { lightFace } from '../../../../../lighting/voxelLight';
import { turnFaces } from './columns';
import type { voxelSection } from './voxelSection';
import { WORLD_DELIVERY_MAX_FILE_BYTES } from '../../../../../../../../packages/library/sdk/spec/worldDelivery';
import { type spatialModel, spatialVolumes } from '../../../../../compiler/structure/meta/spatial';
import { compareText } from '@ashfox/internal-contracts';

import type { WorldModelBinding } from '../../../../../../../../packages/library/sdk/spec/lifeModels';
import {
  REGIONAL_INDEX_FORMAT,
  validAuthoredLayer,
} from '../../../../../../../../packages/library/sdk/spec/regionalIndex';
import type {
  RegionalArchetype,
  RegionalFragment,
  RegionalFragments,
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
import { bindSources } from '../../ownership';
import { parseGlbContainer } from '../../mesh/glb';
import type { PanelModel } from '../../structure/panels';
import { installedPoint } from '../../structure/fragments';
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
import { planVoxelFaces, voxelStructure } from './voxelStructure';
import { blockLights, fromPivot } from './designs';
import { coverageReach } from './coverage';
import { exteriorOf, type Exterior } from './exterior';
import { externalModel, regionalClusterRuns, structureLayers, type ExternalModel } from './maps';
import { PropPages } from './propPages';
import { jsonLine, output, packTile, packVoxels } from './pack';
import type { ResolvedRegionalScene } from './scene';
import { runRegionalJob } from './tile';
import type { RegionalContext, RegionalSurfaces, Solid } from './types';
import { walkTiles, type RegionalMarks, type RegionalPool } from './walk';

/** What a placed kind hands the writer. */
export type RegionalModel = { readonly volumes?: Parameters<typeof spatialVolumes>[1] } &
  /** A structure: its exterior samples the archetype array. */
  (
    | { readonly structure: StructureArchetype }
    /** A model with its own images: `exterior.glb` and the files beside it. */
    | {
        readonly block?: { id: string; state: number; lamps: Parameters<typeof blockLights>[0] };
        readonly physics?: ReturnType<typeof spatialModel>;
        readonly actions?: WorldModelBinding['actions'];
        readonly targets?: readonly RegionalTarget[];
        readonly files: readonly { readonly role: string; readonly bytes: Uint8Array }[];
      }
  );

type ArchetypeModels = Map<string, Promise<RegionalModel>>;

export interface RegionalWrite {
  readonly input: RegionalInput;
  readonly plan: RegionalPlan;
  readonly surfaces: RegionalSurfaces;
  /** From `resolveRegionalScene` for the same input and plan. */
  readonly scene: ResolvedRegionalScene;
  /** Digest of the sources, from `collectWorldDependencies`. */
  readonly revision: string;
  /** The model of a placed structure, prop or actor. */
  readonly archetypeOf: (packId: string, models: ArchetypeModels) => Promise<RegionalModel>;
  /** The model in a file that a structure places. */
  readonly propOf: (file: string, models: ArchetypeModels) => Promise<RegionalModel>;
  /** One verified game pack for this generation. */
  readonly placeable?: readonly string[];
  readonly blockFiles?: (
    panels: Map<string, PanelModel>,
    /** Where a block id is placed, for the errors of its files. */
    ownerOf: (id: string) => string,
  ) => Promise<readonly { path: string; bytes: Uint8Array }[]>;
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
  models: ArchetypeModels,
  id: string,
): Promise<RegionalModel> => {
  const model = await archetypeOf(id, models).catch((cause: unknown) => {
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
  trim: ReturnType<typeof voxelSection> | undefined,
  clustered: boolean,
  omitted: number | undefined,
) {
  let batch: RegionalBatch | undefined;
  const targets: RegionalTarget[] = [];
  const fragments: Record<keyof RegionalFragments, RegionalFragment[]> = {
    exterior: [],
    interior: [],
    distant: [],
  };
  for (const { role, id, min, max, encode } of structure.fragments) {
    write.signal?.throwIfAborted();
    const part = await encode(layers, !!trim, omitted);
    write.signal?.throwIfAborted();
    if (role === 'distant' && clustered && structure.staticShell) {
      const runs = regionalClusterRuns(part.bytes);
      if (runs) batch = { runs, surfaces: [] };
    }
    if (part.bytes.length > WORLD_DELIVERY_MAX_FILE_BYTES)
      throw new RangeError(
        `${structure.grid.id} ${id} emitted bytes ${part.bytes.length} > ${WORLD_DELIVERY_MAX_FILE_BYTES}`,
      );
    targets.push(...part.targets);
    const file = yield* output(path(id + '.glb'), part.bytes, write.partBytes);
    fragments[role].push({
      id,
      min,
      max,
      file,
      layers: structureLayers(part.bytes),
      ...(part.trim ? { trim: trim!.slice(part.trim) } : {}),
    });
  }
  return {
    files: [],
    bounds: structure.bounds,
    batch,
    fragments,
    targets,
  };
}

/** The files of one kind, its box, and for a model with its own images the maps of its materials. */
async function* writeModel(
  write: RegionalWrite,
  at: number,
  model: RegionalModel,
  layers: readonly number[],
  pages: PropPages | undefined,
  furnished: boolean,
  omitted: number | undefined,
  trim: ReturnType<typeof voxelSection> | undefined,
): AsyncGenerator<
  RegionalOutput,
  Pick<RegionalArchetype, 'files' | 'bounds' | 'maps' | 'batch' | 'fragments' | 'targets'> & {
    body?: ReturnType<typeof spatialModel>['body'];
  }
> {
  const path = (name: string) => `archetypes/${at}_${name}`;
  if ('structure' in model)
    return yield* writeStructure(write, model.structure, path, layers, trim, !!pages, omitted);
  const spatial = model.physics;
  const files = [];
  let maps: RegionalMaps[] | undefined;
  let bounds!: RegionalArchetype['bounds'];
  let batch: RegionalBatch | undefined;
  for (const { role, bytes } of model.files) {
    if (role !== 'exterior.glb') {
      files.push({ role, ...(yield* output(path(role), bytes, write.partBytes)) });
      continue;
    }
    const external = await externalModel(bytes, !!pages);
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
  readonly variant?: { id: string; omitted: number };
  readonly id: string;
  readonly model: RegionalModel;
  readonly pivot: readonly [number, number];
}

/** Work from the entire plan so both sides of a tile seam see the same neighbors.
 * The lower cell keeps its double-sided mask. Only the higher cell loses a quad. */
function leafVariants(
  plan: RegionalPlan,
  kinds: readonly Kind[],
  layers: ReadonlyMap<string, readonly number[]>,
) {
  const leaves = new Map(
    kinds
      .filter(({ model }) => 'structure' in model && model.structure.leafCube)
      .map((k) => [k.id, k]),
  );
  const objects = plan.zones
    .flatMap((z) => z.objects)
    .filter((o) => o.kind === 'prop' && leaves.has(o.packId));
  const cells = new Map(
    objects.map(({ footprint: { minX, minZ }, origin: { y }, packId }) => [
      [minX, y, minZ].join(),
      layers.get(packId)![0]!,
    ]),
  );
  const byPlacement = new Map<string, string>();
  const variants = new Map<string, Kind>();
  for (const {
    id,
    packId,
    footprint: { minX: x, minZ: z },
    origin: { y },
    facing: { dx, dz },
  } of objects) {
    const layer = layers.get(packId)![0]!;
    const shared =
      (cells.get([x - 1, y, z].join()) === layer ? lightFace(0, 0) : 0) |
      (cells.get([x, y - 2, z].join()) === layer ? lightFace(1, 0) : 0) |
      (cells.get([x, y, z - 1].join()) === layer ? lightFace(2, 0) : 0);
    if (!shared) continue;
    const omitted = turnFaces(shared, [dz, -dx, -dz, dx].indexOf(1));
    const key = packId + '#' + omitted;
    variants.set(key, { ...leaves.get(packId)!, variant: { id: key, omitted } });
    byPlacement.set(id, key);
  }
  return {
    byPlacement,
    variants: [...variants].sort(([a], [b]) => compareText(a, b)).map(([, kind]) => kind),
  };
}

/** A key by the name given for it, or itself. */
const named = (names: ReadonlyMap<string, string>) => (key: string) => names.get(key) ?? key;

/** The first structure that places each model, so that an error of its block names the place. */
const placesOf = (planned: readonly Kind[]) => {
  const places = new Map<string, string>();
  for (const { id, model } of planned) {
    if (!('structure' in model)) continue;
    const { grid, props } = model.structure;
    for (const { source, position } of props)
      if (!places.has(source))
        places.set(source, `${id}: ${source} at ${installedPoint(grid, position)}`);
  }
  return named(places);
};

const propKinds = async (
  write: RegionalWrite,
  models: ArchetypeModels,
  planned: readonly Kind[],
) => {
  const files = new Set([
    ...(write.placeable ?? []),
    ...planned.flatMap(({ model }) =>
      'structure' in model ? model.structure.props.map((p) => p.source) : [],
    ),
  ]);
  const stored = new Set(planned.map((k) => k.id));
  const added = new Map<string, Kind>();
  const definitions = new Map<string, { id: string; state: number }>();
  const placeOf = placesOf(planned);
  const owners = new Map<string, string>();
  for (const source of [...files].sort(compareText)) {
    const whole = await modelOf(write.propOf, models, source);
    if (!('files' in whole) || !whole.block)
      throw new Error('Missing block definition for ' + placeOf(source));
    const { id } = whole.block;
    if (stored.has(id)) throw new Error('Ambiguous block ' + id);
    owners.set(id, placeOf(source));
    definitions.set(source, whole.block);
    added.set(id, {
      id,
      model: {
        block: whole.block,
        targets: whole.targets,
        files: whole.files.filter((f) => f.role === 'exterior.glb'),
      },
      pivot: [0, 0],
    });
  }
  const panels = new Map<string, PanelModel>();
  for (const { model } of planned)
    if ('structure' in model)
      for (const [id, encode] of model.structure.panels.definitions) {
        if (panels.has(id)) continue;
        if (added.has(id) || stored.has(id)) throw new Error('Ambiguous block ' + id);
        const data = encode();
        panels.set(id, data);
        definitions.set(id, { id, state: 0 });
        added.set(id, {
          id,
          model: { files: [{ role: 'exterior.glb', bytes: data.bytes }] },
          pivot: [0, 0],
        });
      }
  const kinds = [...added.values()].sort((a, b) => compareText(a.id, b.id));
  return { kinds, definitions, panels, ownerOf: named(owners) };
};

const insideOf = (
  { fragments }: StructureArchetype,
  geometry: Pick<RegionalInterior, 'rooms' | 'origin'>,
  [x, z]: readonly [number, number],
): RegionalInterior => ({
  rooms: geometry.rooms,
  origin: [geometry.origin[0] - x, geometry.origin[1], geometry.origin[2] - z],
  shell: fragments.some((f) => f.role === 'interior'),
});

function installedDesign(model: RegionalModel, scene: RegionalWrite['scene']) {
  return 'files' in model && model.block?.lamps.length
    ? { lights: blockLights(model.block.lamps, scene.fixtures) }
    : {};
}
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
  plan: ReturnType<typeof planVoxelFaces> | undefined,
  layers: readonly number[],
  definitions: ReadonlyMap<string, { id: string; state: number }>,
  authoredLayers: Set<string>,
): AsyncGenerator<RegionalOutput, Pick<RegionalArchetype, 'files' | 'voxels'>> {
  if ('structure' in model && !body) throw new Error('Missing spatial grid');

  const meters = write.plan.terrain.blockMeters;
  const source = body ?? { boxes: [], frames: {}, solids: [], sockets: [], ports: [] };
  const data = spatialVolumes(
    source,
    model.volumes ?? [],
    'structure' in model ? meters : 1 / 16,
    meters,
  );
  for (const [layer] of data.boxes) {
    if (typeof layer === 'string') continue;
    if (!validAuthoredLayer(layer.authored)) throw new Error('Invalid authored layer');
    authoredLayers.add(layer.authored);
  }
  const spatial = yield* output(
    'archetypes/' + at + '_spatial.json',
    jsonLine(data),
    write.partBytes,
  );
  const assets = [...files, { role: 'spatial.json', ...spatial }];
  if (plan && 'structure' in model) {
    const packed = packVoxels(
      'archetypes/' + at + '_bricks',
      voxelStructure(model.structure, plan, layers, definitions),
    );
    for (const file of packed.files) yield { kind: 'file', ...file };
    return { files: assets, voxels: packed.voxels };
  }
  return { files: assets };
}

function planArray(sources: readonly Kind[], structures: ReadonlySet<string>, file: string) {
  const plans = new Map<string, ReturnType<typeof planVoxelFaces>>();
  const tiles = sources.map(({ id, model }) => {
    if (!('structure' in model)) return [];
    if (!structures.has(id)) return model.structure.tiles;
    const faces = planVoxelFaces(id, model.structure);
    plans.set(id, faces);
    return faces.tiles;
  });
  const array = archetypeArray(tiles.flat(), file);
  let taken = 0;
  const byKind = new Map(
    sources.map(({ id }, at) => [id, array.placed.slice(taken, (taken += tiles[at]!.length))]),
  );
  return { plans, array, byKind };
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
    authoredLayers: string[];
    archetypes: RegionalArchetype[];
    byPlacement: Map<string, string>;
    shared: RegionalArrays['archetype'];
    propPages: RegionalPropPage[];
    setBy?: string;
  }
> {
  const { plan, scene } = write;
  const placed = plan.zones.flatMap((zone) => [
    ...zone.structures,
    ...zone.objects.filter((o) => !o.cell),
  ]);
  const planned = [...placed, ...plan.flights].map((item) => item.packId);
  const ids = [...new Set([...planned, ...context.decorations.values()])].sort();
  const structures = new Set(plan.zones.flatMap((zone) => zone.structures.map((s) => s.packId)));
  // Only this stage needs the model closures and their mesh buffers.
  const models: ArchetypeModels = new Map();
  const own: Kind[] = [];
  for (const id of ids) {
    const model = await modelOf(write.archetypeOf, models, id);
    own.push({ id, model, pivot: pivotOf(context.solids.get(id)!, structures.has(id)) });
  }
  const props = await propKinds(write, models, own);
  const blockFiles = (await write.blockFiles?.(props.panels, props.ownerOf)) ?? [];
  const sharedFiles: RegionalArchetype['files'][number][] = [];
  for (const { path, bytes } of blockFiles)
    sharedFiles.push({ role: path, ...(yield* output(path, bytes)) });
  const sources = [...own, ...props.kinds];
  const { plans, array, byKind } = planArray(sources, structures, write.input.intent.sourcePath);
  const { variants, byPlacement } = leafVariants(plan, own, byKind);
  own.push(...variants);
  const kinds = [...own, ...props.kinds];
  let shared: RegionalArrays['archetype'];
  if (array.layers.length > 0) {
    const files = yield* writeArray(array, store);
    shared = { ...files, glowFrom: array.glowFrom };
  }
  const pages = new PropPages();
  const moving = new Set(plan.flights.map((f) => f.packId));
  const authoredLayers = new Set<string>();
  const archetypes: RegionalArchetype[] = [];
  for (const [at, { id, model, pivot, variant }] of kinds.entries()) {
    const layers = byKind.get(id)!;
    const design = scene.designs.get(id);
    const eligible =
      !structures.has(id) &&
      !moving.has(id) &&
      !design?.behaviour &&
      !design?.interior?.rooms.length &&
      ('structure' in model || model.files.length === 1);
    const faces = plans.get(id);
    const {
      files: sourceFiles,
      fragments,
      bounds,
      maps,
      batch,
      targets,
      body = design?.spatial,
    } = yield* writeModel(
      write,
      at,
      model,
      layers,
      eligible ? pages : undefined,
      at >= own.length,
      variant?.omitted,
      faces?.section,
    );
    let files = sourceFiles;
    if (!('structure' in model) && sharedFiles.length) files = [...files, ...sharedFiles.splice(0)];
    const [x, z] = pivot;
    const { min, max } = bounds;
    const inside =
      'structure' in model
        ? insideOf(model.structure, scene.designs.get(id)!.interior!, pivot)
        : undefined;
    archetypes.push({
      id: variant?.id ?? id,
      pivot,
      bounds: { min: [min[0] - x, min[1], min[2] - z], max: [max[0] - x, max[1], max[2] - z] },
      ...(yield* modelFiles(
        write,
        at,
        model,
        body,
        files,
        faces,
        layers,
        props.definitions,
        authoredLayers,
      )),
      fragments,
      targets: targets?.length ? targets : undefined,
      maps,
      batch,
      ...(at < own.length ? placedDesign(design!, model, pivot) : installedDesign(model, scene)),
      ...(inside ? { interior: inside } : {}),
    });
  }
  const propPages = yield* pages.write(store);
  return {
    authoredLayers: [...authoredLayers].sort(),
    archetypes: archetypes.map(bindSources),
    byPlacement,
    shared,
    propPages,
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
  const { authoredLayers, archetypes, shared, propPages, setBy, byPlacement } =
    yield* writeArchetypes(write, context, store);
  const numbers = new Map(archetypes.map((archetype, at) => [archetype.id, at]));
  const archetypeOf = (packId: string, placement?: string) =>
    numbers.get(placement ? (byPlacement.get(placement) ?? packId) : packId)!;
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
    bounds: { minTx: bounds.minTx, minTz: bounds.minTz, maxTx: bounds.maxTx, maxTz: bounds.maxTz },
    rootLevel,
    scene,
    arrays: { terrain: ground, ...(shared ? { archetype: shared } : {}) },
    ...(authoredLayers.length ? { authoredLayers } : {}),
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
    for await (const walked of walkTiles(walk, rootLevel, roots)) {
      const { level, x, z } = walked;
      const { file, record, bricks } = packTile(
        walked,
        neighboursOf(exterior, level, x, z),
        archetypeOf,
      );
      yield { kind: 'file', ...file };
      for (const brick of bricks) yield { kind: 'file', ...brick };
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
