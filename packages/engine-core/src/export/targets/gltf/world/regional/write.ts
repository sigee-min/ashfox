/**
 * Stream each generation in bounded regional containers, indexing each tile after its pack.
 * Whole codec buffers kept: GLB meshes (header holds total length), KTX2 layers (supercompression
 * tables require full payload), and JSON records (scene/spatial/index lines).
 */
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
import {
  checkVoxelStructure,
  planVoxelFaces,
  voxelStructure,
  type BlockVariants,
} from './voxelStructure';
import { blockLights, fromPivot } from './designs';
import { exteriorOf, type Exterior } from './exterior';
import { externalModel, regionalClusterRuns, structureLayers, type ExternalModel } from './maps';
import { PropPages } from './propPages';
import { jsonLine, output, regionalContainers, packVoxels } from './pack';
import type { ResolvedRegionalScene } from './scene';
import { runRegionalJob } from './tile';
import type { RegionalContext, RegionalSurfaces, Solid } from './types';
import { walkTiles, type RegionalMarks, type RegionalPool } from './walk';

/** What a placed kind hands the writer. */
export type RegionalModel = {
  readonly volumes?: Parameters<typeof spatialVolumes>[1];
} &
  /** A structure: its exterior samples the archetype array. */
  (
    | { readonly structure: StructureArchetype }
    /** A model with its own images: `exterior.glb` and the files beside it. */
    | {
        readonly block?: {
          id: string;
          state: number;
          lamps: Parameters<typeof blockLights>[0];
        };
        readonly physics?: ReturnType<typeof spatialModel>;
        readonly actions?: WorldModelBinding['actions'];
        readonly targets?: readonly RegionalTarget[];
        readonly files: readonly {
          readonly role: string;
          readonly bytes: Uint8Array;
        }[];
      }
  );

type ArchetypeModels = Map<string, Promise<RegionalModel>>;

export interface StructureArchetypeRequest {
  readonly id: string;
  readonly layers: readonly number[];
  readonly editable: boolean;
  readonly clustered: boolean;
  readonly definitions: ReadonlyMap<string, { id: string; state: number }>;
}

export interface EncodedStructureArchetype {
  readonly bounds: RegionalArchetype['bounds'];
  readonly volumes?: Parameters<typeof spatialVolumes>[1];
  readonly shell: boolean;
  readonly batch?: RegionalBatch;
  readonly targets: readonly RegionalTarget[];
  readonly fragments: readonly {
    readonly role: keyof RegionalFragments;
    readonly id: string;
    readonly min: readonly [number, number, number];
    readonly max: readonly [number, number, number];
    readonly bytes: Uint8Array;
    readonly layers: readonly number[];
    readonly trim?: number;
  }[];
  readonly voxels?: ReturnType<typeof voxelStructure>;
  readonly mounted: readonly (readonly [
    string,
    BlockVariants extends Map<string, infer V> ? V : never,
  ])[];
}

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
  /** True when `packId` comes from a structure file. */
  readonly isStructure?: (packId: string) => boolean;
  /** Offloads one structure archetype when its compiled spool file is available. */
  readonly encodeStructure?: (
    request: StructureArchetypeRequest,
  ) => Promise<EncodedStructureArchetype | undefined>;
  /** Bounded concurrent archetype preparations; defaults to 1. */
  readonly concurrency?: number;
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

async function mapBounded<T, R>(
  items: readonly T[],
  limit: number,
  fn: (item: T) => Promise<R>,
): Promise<R[]> {
  const results = new Array<R>(items.length);
  let next = 0;
  const worker = async () => {
    while (next < items.length) {
      const i = next++;
      results[i] = await fn(items[i]!);
    }
  };
  await Promise.all(Array.from({ length: Math.min(Math.max(1, limit), items.length) }, worker));
  return results;
}

/** Separate maps remain for ordinary scenes, including indoor uses of a shared prop. */
async function* writeMaps(
  write: RegionalWrite,
  external: ExternalModel,
  path: (name: string) => string,
): AsyncGenerator<RegionalOutput, RegionalMaps[]> {
  const maps: RegionalMaps[] = [];
  const refs: RegionalFileRef[] = [];
  const encoded = await mapBounded(external.images, write.concurrency ?? 1, (image) =>
    write.encode(image),
  );
  for (const [number, ktx] of encoded.entries()) {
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

/** Encodes every fragment and voxel brick pack of one structure archetype. */
export async function encodeStructureArchetype(
  id: string,
  model: Extract<RegionalModel, { readonly structure: StructureArchetype }>,
  layers: readonly number[],
  editable: boolean,
  clustered: boolean,
  definitions: ReadonlyMap<string, { id: string; state: number }>,
  signal?: AbortSignal,
): Promise<EncodedStructureArchetype> {
  const { structure } = model;
  const faces = editable ? planVoxelFaces(id, structure) : undefined;
  const trim = faces?.section;
  let batch: RegionalBatch | undefined;
  const targets: RegionalTarget[] = [];
  const fragments: EncodedStructureArchetype['fragments'][number][] = [];
  for (const { role, id: fragId, min, max, encode } of structure.fragments) {
    signal?.throwIfAborted();
    const part = await encode(layers, !!trim);
    signal?.throwIfAborted();
    if (role === 'distant' && clustered && structure.staticShell) {
      const runs = regionalClusterRuns(part.bytes);
      if (runs) batch = { runs, surfaces: [] };
    }
    if (part.bytes.length > WORLD_DELIVERY_MAX_FILE_BYTES)
      throw new RangeError(
        `${structure.grid.id} ${fragId} emitted bytes ${part.bytes.length} > ${WORLD_DELIVERY_MAX_FILE_BYTES}`,
      );
    targets.push(...part.targets);
    fragments.push({
      role,
      id: fragId,
      min,
      max,
      bytes: part.bytes,
      layers: structureLayers(part.bytes),
      ...(part.trim ? { trim: trim!.slice(part.trim) } : {}),
    });
  }
  const mounted: BlockVariants = new Map();
  const voxels = faces ? voxelStructure(structure, faces, layers, definitions, mounted) : undefined;
  return {
    bounds: structure.bounds,
    volumes: model.volumes,
    shell: structure.fragments.some((f) => f.role === 'interior'),
    batch,
    targets,
    fragments,
    voxels,
    mounted: [...mounted],
  };
}

async function* yieldEncodedStructure(
  write: RegionalWrite,
  encoded: EncodedStructureArchetype,
  path: (name: string) => string,
) {
  const fragments: Record<keyof RegionalFragments, RegionalFragment[]> = {
    exterior: [],
    interior: [],
    distant: [],
  };
  for (const part of encoded.fragments) {
    const file = yield* output(path(part.id + '.glb'), part.bytes, write.partBytes);
    fragments[part.role].push({
      id: part.id,
      min: part.min,
      max: part.max,
      file,
      layers: part.layers,
      ...(part.trim !== undefined ? { trim: part.trim } : {}),
    });
  }
  return {
    files: [] as RegionalArchetype['files'][number][],
    bounds: encoded.bounds,
    batch: encoded.batch,
    fragments,
    targets: encoded.targets,
  };
}

/** The files of one kind, its box, and for a model with its own images the maps of its materials. */
async function* writeModel(
  write: RegionalWrite,
  at: number,
  model: Exclude<RegionalModel, { readonly structure: StructureArchetype }>,
  pages: PropPages | undefined,
  furnished: boolean,
): AsyncGenerator<
  RegionalOutput,
  Pick<RegionalArchetype, 'files' | 'bounds' | 'maps' | 'batch' | 'targets'> & {
    body?: ReturnType<typeof spatialModel>['body'];
  }
> {
  const path = (name: string) => `archetypes/${at}_${name}`;
  const spatial = model.physics;
  const files = [];
  let maps: RegionalMaps[] | undefined;
  let bounds!: RegionalArchetype['bounds'];
  let batch: RegionalBatch | undefined;
  for (const { role, bytes } of model.files) {
    if (role !== 'exterior.glb') {
      files.push({
        role,
        ...(yield* output(path(role), bytes, write.partBytes)),
      });
      continue;
    }
    const external = await externalModel(bytes, !!pages);
    bounds = external.bounds;
    files.push({
      role,
      ...(yield* output(path(role), external.glb, write.partBytes)),
    });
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

/** A key by the name given for it, or itself. */
const named = (names: ReadonlyMap<string, string>) => (key: string) => names.get(key) ?? key;

const propKinds = async (
  write: RegionalWrite,
  stored: Set<string>,
  places: Map<string, string>,
  panels: Map<string, PanelModel>,
) => {
  const files = new Set([...(write.placeable ?? []), ...places.keys()]);
  const models: ArchetypeModels = new Map();
  const added = new Map<string, Kind>();
  const definitions = new Map<string, { id: string; state: number }>();
  const placeOf = named(places);
  const owners = new Map<string, string>();
  const sorted = [...files].sort(compareText);
  const resolved = await mapBounded(sorted, write.concurrency ?? 1, (source) =>
    modelOf(write.propOf, models, source),
  );
  for (const [idx, source] of sorted.entries()) {
    const whole = resolved[idx]!;
    if (!('files' in whole) || !whole.block)
      throw new Error('Missing block definition for ' + placeOf(source));
    const { id } = whole.block;
    if (stored.has(id)) throw new Error('Ambiguous block ' + id);
    if (!owners.has(id)) owners.set(id, placeOf(source));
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
  for (const [id, data] of panels) {
    if (added.has(id) || stored.has(id)) throw new Error('Ambiguous block ' + id);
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
  shell: boolean,
  geometry: Pick<RegionalInterior, 'rooms' | 'origin'>,
  [x, z]: readonly [number, number],
): RegionalInterior => ({
  rooms: geometry.rooms,
  origin: [geometry.origin[0] - x, geometry.origin[1], geometry.origin[2] - z],
  shell,
});

function installedDesign(model: RegionalModel | undefined, scene: RegionalWrite['scene']) {
  return model && 'files' in model && model.block?.lamps.length
    ? { lights: blockLights(model.block.lamps, scene.fixtures) }
    : {};
}
const placedDesign = (
  design: Parameters<typeof fromPivot>[0],
  model: RegionalModel | undefined,
  pivot: Kind['pivot'],
) => {
  const placed = fromPivot(design, pivot);
  if (!placed.behaviour) return placed;
  if (!model || !('actions' in model) || !model.actions)
    throw new Error('Actor has no motion selection');
  return {
    ...placed,
    behaviour: { ...placed.behaviour, actions: model.actions },
  };
};

async function* spatialFiles(
  write: RegionalWrite,
  at: number,
  isStructure: boolean,
  volumes: RegionalModel['volumes'],
  body: ReturnType<typeof spatialModel>['body'] | undefined,
  files: RegionalArchetype['files'],
  voxelsData: EncodedStructureArchetype['voxels'],
  authoredLayers: Set<string>,
): AsyncGenerator<RegionalOutput, Pick<RegionalArchetype, 'files' | 'voxels'>> {
  if (isStructure && !body) throw new Error('Missing spatial grid');
  const meters = write.plan.terrain.blockMeters;
  const source = body ?? {
    boxes: [],
    frames: {},
    solids: [],
    sockets: [],
    ports: [],
  };
  const data = spatialVolumes(source, volumes ?? [], isStructure ? meters : 1 / 16, meters);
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
  if (voxelsData) {
    const voxels = yield* packVoxels('archetypes/' + at + '_bricks', voxelsData);
    return { files: assets, voxels };
  }
  return { files: assets };
}

function collectProps(
  owner: string,
  { grid, props, panels }: StructureArchetype,
  places: Map<string, string>,
  definitions: Map<string, PanelModel>,
) {
  for (const { source, position } of props)
    if (!places.has(source))
      places.set(source, `${owner}: ${source} at ${installedPoint(grid, position)}`);
  for (const [id, encode] of panels.definitions)
    if (!definitions.has(id)) definitions.set(id, encode());
}

const structuresOf = (plan: RegionalPlan) =>
  new Set(plan.zones.flatMap((zone) => zone.structures.map((s) => s.packId)));

/** Refuses the placed structures a build would refuse, with no file encoded. */
export async function checkRegionalStructures(write: RegionalWrite): Promise<void> {
  for (const id of [...structuresOf(write.plan)].sort(compareText)) {
    write.signal?.throwIfAborted();
    const model = await modelOf(write.archetypeOf, new Map(), id);
    if (!('structure' in model)) continue;
    const faces = planVoxelFaces(id, model.structure);
    // Equal tiles of one structure share a layer, whatever else the array of the world holds.
    async function* own() {
      yield faces.tiles;
    }
    const { placed } = await archetypeArray(own(), write.input.intent.sourcePath);
    checkVoxelStructure(model.structure, faces, placed);
  }
}

/** Keep shared materials and prop definitions, releasing each building after the census. */
async function census(
  write: RegionalWrite,
  context: RegionalContext,
  ids: string[],
  structures: Set<string>,
) {
  const places = new Map<string, string>();
  const panels = new Map<string, PanelModel>();
  const sizes = new Map<string, number>();
  const planned = ids.map((id) => ({
    id,
    pivot: pivotOf(context.solids.get(id)!, structures.has(id)),
  }));
  async function* groups() {
    for (const item of planned) {
      write.signal?.throwIfAborted();
      if (write.isStructure && !write.isStructure(item.id)) continue;
      const model = await modelOf(write.archetypeOf, new Map(), item.id);
      if (!('structure' in model)) continue;
      collectProps(item.id, model.structure, places, panels);
      const tiles = structures.has(item.id)
        ? planVoxelFaces(item.id, model.structure).tiles
        : model.structure.tiles;
      sizes.set(item.id, tiles.length);
      yield tiles;
    }
  }
  const array = await archetypeArray(groups(), write.input.intent.sourcePath);
  let taken = 0;
  const byKind = new Map(
    ids.map((id) => [id, array.placed.slice(taken, (taken += sizes.get(id) ?? 0))]),
  );
  const props = await propKinds(write, new Set(ids), places, panels);
  const kinds = [...planned, ...props.kinds];
  return { array, byKind, own: planned, kinds, props };
}

type PreparedKind =
  | {
      readonly id: string;
      readonly pivot: Kind['pivot'];
      readonly encoded: EncodedStructureArchetype;
    }
  | {
      readonly id: string;
      readonly pivot: Kind['pivot'];
      readonly model: Exclude<RegionalModel, { readonly structure: StructureArchetype }>;
    };

async function prepareKind(
  write: RegionalWrite,
  kind: Pick<Kind, 'id' | 'pivot'> & Partial<Pick<Kind, 'model'>>,
  layers: readonly number[],
  structures: ReadonlySet<string>,
  moving: ReadonlySet<string>,
  definitions: ReadonlyMap<string, { id: string; state: number }>,
): Promise<PreparedKind> {
  const { id, pivot } = kind;
  write.signal?.throwIfAborted();
  const design = write.scene.designs.get(id);
  const editable = structures.has(id);
  const clustered =
    !editable && !moving.has(id) && !design?.behaviour && !design?.interior?.rooms.length;
  if (!kind.model && write.encodeStructure && write.isStructure?.(id)) {
    const encoded = await write.encodeStructure({ id, layers, editable, clustered, definitions });
    if (encoded) return { id, pivot, encoded };
  }
  const model = kind.model ?? (await modelOf(write.archetypeOf, new Map(), id));
  if ('structure' in model) {
    const encoded = await encodeStructureArchetype(
      id,
      model,
      layers,
      editable,
      clustered,
      definitions,
      write.signal,
    );
    return { id, pivot, encoded };
  }
  return { id, pivot, model };
}

async function* emitPreparedKind(
  write: RegionalWrite,
  at: number,
  ready: PreparedKind,
  ownCount: number,
  structures: ReadonlySet<string>,
  moving: ReadonlySet<string>,
  pages: PropPages,
  sharedFiles: RegionalArchetype['files'][number][],
  authoredLayers: Set<string>,
  mounted: BlockVariants,
): AsyncGenerator<RegionalOutput, RegionalArchetype> {
  const { id, pivot } = ready;
  const { scene } = write;
  const design = scene.designs.get(id);
  const [x, z] = pivot;
  if ('encoded' in ready) {
    const { encoded } = ready;
    for (const [k, v] of encoded.mounted) mounted.set(k, v);
    const { files, fragments, bounds, batch, targets } = yield* yieldEncodedStructure(
      write,
      encoded,
      (name) => `archetypes/${at}_${name}`,
    );
    const { min, max } = bounds;
    return {
      id,
      pivot,
      bounds: {
        min: [min[0] - x, min[1], min[2] - z],
        max: [max[0] - x, max[1], max[2] - z],
      },
      ...(yield* spatialFiles(
        write,
        at,
        true,
        encoded.volumes,
        design?.spatial,
        files,
        encoded.voxels,
        authoredLayers,
      )),
      fragments,
      targets: targets.length ? targets : undefined,
      batch,
      ...(at < ownCount ? placedDesign(design!, undefined, pivot) : {}),
      interior: insideOf(encoded.shell, design!.interior!, pivot),
    };
  }
  const { model } = ready;
  const eligible =
    !structures.has(id) &&
    !moving.has(id) &&
    !design?.behaviour &&
    !design?.interior?.rooms.length &&
    model.files.length === 1;
  const {
    files: sourceFiles,
    bounds,
    maps,
    batch,
    targets,
    body = design?.spatial,
  } = yield* writeModel(write, at, model, eligible ? pages : undefined, at >= ownCount);
  const files = sharedFiles.length ? [...sourceFiles, ...sharedFiles.splice(0)] : sourceFiles;
  const { min, max } = bounds;
  return {
    id,
    pivot,
    bounds: {
      min: [min[0] - x, min[1], min[2] - z],
      max: [max[0] - x, max[1], max[2] - z],
    },
    ...(yield* spatialFiles(
      write,
      at,
      false,
      model.volumes,
      body,
      files,
      undefined,
      authoredLayers,
    )),
    targets: targets?.length ? targets : undefined,
    maps,
    batch,
    ...(at < ownCount ? placedDesign(design!, model, pivot) : installedDesign(model, scene)),
  };
}

async function* writeArchetypes(
  write: RegionalWrite,
  context: RegionalContext,
  store: ArrayLayers,
): AsyncGenerator<
  RegionalOutput,
  {
    authoredLayers: string[];
    archetypes: RegionalArchetype[];
    shared: RegionalArrays['archetype'];
    propPages: RegionalPropPage[];
    setBy?: string;
  }
> {
  const { plan } = write;
  const placed = plan.zones.flatMap((zone) => [
    ...zone.structures,
    ...zone.objects.filter((o) => !o.cell),
  ]);
  const planned = [...placed, ...plan.flights].map((item) => item.packId);
  const ids = [...new Set([...planned, ...context.decorations.values()])].sort();
  const structures = structuresOf(plan);
  const { array, byKind, own, kinds, props } = await census(write, context, ids, structures);
  const blockFiles = (await write.blockFiles?.(props.panels, props.ownerOf)) ?? [];
  const sharedFiles: RegionalArchetype['files'][number][] = [];
  for (const { path, bytes } of blockFiles)
    sharedFiles.push({ role: path, ...(yield* output(path, bytes)) });
  let shared: RegionalArrays['archetype'];
  if (array.layers.length > 0) {
    const files = yield* writeArray(array, store);
    shared = { ...files, glowFrom: array.glowFrom };
  }
  const pages = new PropPages();
  const moving = new Set(plan.flights.map((f) => f.packId));
  const authoredLayers = new Set<string>();
  const archetypes: RegionalArchetype[] = [];
  const mounted: BlockVariants = new Map();
  const limit = Math.max(1, write.concurrency ?? 1);
  const pending = new Map<number, Promise<PreparedKind>>();
  const enqueue = (index: number) => {
    if (index >= kinds.length || pending.has(index)) return;
    const kind = kinds[index]!;
    pending.set(
      index,
      prepareKind(write, kind, byKind.get(kind.id) ?? [], structures, moving, props.definitions),
    );
  };
  for (let i = 0; i < Math.min(limit, kinds.length); i += 1) enqueue(i);
  try {
    for (let at = 0; at < kinds.length; at += 1) {
      const ready = await pending.get(at)!;
      pending.delete(at);
      enqueue(at + limit);
      archetypes.push(
        yield* emitPreparedKind(
          write,
          at,
          ready,
          own.length,
          structures,
          moving,
          pages,
          sharedFiles,
          authoredLayers,
          mounted,
        ),
      );
    }
  } finally {
    for (const task of pending.values()) void task.catch(() => {});
  }
  // A variant is its model's record with other boxes: the same files, maps and lamps.
  for (const [id, proxy] of [...mounted].sort(([a], [b]) => compareText(a, b)))
    archetypes.push({ ...archetypes.find((a) => a.id === proxy.block)!, id, proxy });
  const propPages = yield* pages.write(store);
  return {
    authoredLayers: [...authoredLayers].sort(),
    archetypes: archetypes.map(bindSources),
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
  const { authoredLayers, archetypes, shared, propPages, setBy } = yield* writeArchetypes(
    write,
    context,
    store,
  );
  const numbers = new Map(archetypes.map((archetype, at) => [archetype.id, at]));
  const archetypeOf = (packId: string) => numbers.get(packId)!;
  const terrain = normalizeTerrain(plan.terrain);
  const bounds: TileRange = terrain;
  const exterior = exteriorOf(plan, context);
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
    const containers = regionalContainers();
    for await (const walked of walkTiles(walk, rootLevel, roots)) {
      const { level, x, z } = walked;
      yield* containers.add(walked, neighboursOf(exterior, level, x, z), archetypeOf);
      tiles += 1;
    }
    yield* containers.flush();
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
