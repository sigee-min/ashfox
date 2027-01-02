/**
 * The model of one file a regional world places (#3721).
 *
 * The delivery gate grades a product that is delivered on its own. A file the workspace declares
 * as an entry is one, and passes the gate of its kind here too; a file a world only places is part
 * of the world.
 *
 * A model is delivered at full detail only. A structure samples the array its world shares; a
 * model keeps its own images, which the writer moves out of its GLB.
 */
import { readFileSync } from 'node:fs';
import { deserialize } from 'node:v8';
import {
  encodeStructureArchetype,
  spatialModel,
  structureArchetype,
  type CompiledObject,
  type RegionalModel,
  type RegionalTarget,
  type RegionalWrite,
} from '@ashfox/engine-core/exports/regional';
import {
  cellProxy,
  exportPreparedVfx,
  SourceFailureError,
  type SourceFailure,
} from '@ashfox/engine-core/exports/nonWorld';
import type { RegionalWorld } from '@ashfox/engine-core/exports/regional';
import { encodeUtf8 } from '@ashfox/internal-contracts';
import { digest, json } from '../shared/digest';
import type { Artifact, CatalogAsset, CatalogMetadata } from '../bundle/contract';
import { compileGamePack } from '../packs/game/compile';
import {
  buildSoundMetadata,
  compileSoundArtifacts,
  assertSoundGate,
} from '../bundle/delivery/sound';
import { vfxDeliveryStrategy } from '../bundle/delivery/vfx';
import { regionalCache, type RegionalCache } from './regionalCache';
import type { EncodeStructureArchetypeReply, EncodeStructureArchetypeTask } from './workerCore';
import { modelDeliveryStrategy, openModelProject } from '../bundle/delivery/model';
import { assertStructureGate } from '../bundle/delivery/structure';

/** An archetype file is a function of its model alone, so it carries no build identity. */
const NO_BUILD = `sha256:${'0'.repeat(64)}`;

/** The runtime role of each file of a delivered model, by what follows its name. */
const MODEL_ROLES: Readonly<Record<string, string>> = {
  '.glb': 'exterior.glb',
  '.bat.bin': 'bat.bin',
  '.bat.json': 'bat.json',
};

export const readPreparedStructure = (file?: string): CompiledObject | undefined => {
  if (!file) return;
  const value: CompiledObject | { issues: readonly SourceFailure[] } = deserialize(
    readFileSync(file),
  );
  if ('issues' in value) throw new SourceFailureError(value.issues);
  return value;
};

export const runEncodeStructureArchetypeTask = async (
  task: EncodeStructureArchetypeTask,
  signal?: AbortSignal,
): Promise<EncodeStructureArchetypeReply> => {
  const work = regionalCache(task.cache, signal);
  const object = readPreparedStructure(task.file);
  if (!object || object.kind !== 'structure')
    throw new Error(`Expected prepared structure: ${task.id}`);
  const model = await regionalModel(work, object, task.delivered);
  if (!('structure' in model)) throw new Error(`Expected structure archetype: ${task.id}`);
  const encoded = await encodeStructureArchetype(
    task.id,
    model,
    task.layers,
    task.editable,
    task.clustered,
    new Map(task.definitions),
    signal,
  );
  return { kind: 'encode-structure-archetype', encoded, stats: work.stats.archetype };
};

export const regionalModel = async (
  { reuse, identify }: RegionalCache,
  object: CompiledObject,
  delivered: boolean,
  actions?: Readonly<Record<string, string>>,
): Promise<RegionalModel> => {
  if (object.kind === 'structure') {
    const { product, modelSources } = object;
    if (delivered) assertStructureGate(product.id, product);
    const structure = structureArchetype(product, modelSources);
    const key = identify?.(object);
    return {
      structure: {
        ...structure,
        fragments: structure.fragments.map((part) => ({
          ...part,
          encode: (layers, editable) =>
            reuse(
              'archetype',
              [key, part.id, layers, editable],
              () => part.encode(layers, editable),
              (value) => value.bytes.length + (value.trim?.length ?? 0),
            ),
        })),
      },
      volumes: product.hooks?.volumes,
    };
  }
  const { product } = object;
  const name = product.entry.entryName;
  if (delivered) modelDeliveryStrategy.assertGate(name, product);
  const opened = openModelProject(product, NO_BUILD);
  const { buildKey, productHash } = opened.project.build;
  const encoded = await reuse(
    'archetype',
    [buildKey, productHash, product.hooks, product.telemetry?.rigContract, actions],
    async () => {
      const targets: RegionalTarget[] = [];
      const context = {
        resolveModelProject: () => opened,
        actions,
        regionalTargets: targets,
        buildKey: NO_BUILD,
        includeLods: false,
      };
      const { files } = await modelDeliveryStrategy.compileArtifacts(
        { name, format: 'glb' },
        product,
        context,
      );
      return {
        targets,
        files: files.flatMap(({ path, bytes }) => {
          const role = MODEL_ROLES[path.slice(name.length)];
          return role ? [{ role, bytes }] : [];
        }),
      };
    },
    (value) => value.files.reduce((n, f) => n + f.bytes.length, 0),
  );
  return {
    volumes: product.hooks?.volumes,
    physics: product.hooks?.colliders
      ? spatialModel(product.model.scene, product.hooks.colliders)
      : undefined,
    actions,
    ...encoded,
  };
};

type Product = Extract<CompiledObject, { kind: 'model' }>['product'];

export function regionalBlockModels(
  world: Pick<RegionalWorld, 'name' | 'cue'>,
  modelAt: (file: string) => CompiledObject,
  load: (
    file: string,
    object: CompiledObject,
    models: Map<string, Promise<RegionalModel>>,
  ) => Promise<RegionalModel>,
) {
  const blocks = new Map<string, RegionalBlockSource>();
  return {
    propOf: async (file: string, models = new Map<string, Promise<RegionalModel>>()) => {
      const object = modelAt(file);
      const model = await load(file, object, models);
      if (object.kind !== 'model' || !('files' in model)) throw new Error('Expected model ' + file);
      const product = object.product;
      const id = product.entry.entryName;
      if (blocks.has(id) && blocks.get(id)!.product !== product)
        throw new Error('Ambiguous block ' + id);
      blocks.set(id, { product, bytes: model.files.find((f) => f.role === 'exterior.glb')!.bytes });
      return {
        ...model,
        block: {
          id,
          state: product.model.states?.initial ?? 0,
          lamps: product.hooks?.anchors.filter((a) => a.capability?.kind === 'ownership') ?? [],
        },
      };
    },
    blockFiles: (panels: Panels, ownerOf: OwnerOf) =>
      regionalBlocks(world, blocks, panels, ownerOf),
  };
}

type Panels = Parameters<NonNullable<RegionalWrite['blockFiles']>>[0];
type OwnerOf = Parameters<NonNullable<RegionalWrite['blockFiles']>>[1];
type RegionalBlockSource = { product: Product; bytes: Uint8Array };
async function addBlockCues(
  world: Pick<RegionalWorld, 'cue'>,
  blocks: ReadonlyMap<string, RegionalBlockSource>,
  bindings: Map<string, string>,
  add: (id: string, asset: CatalogMetadata, files: readonly Artifact[]) => void,
  { model }: Product,
  owner: string,
) {
  for (const edge of model.states?.transitions ?? [])
    for (const { kind, name } of edge.cues) {
      const where = owner + ' ' + edge.from + ' -> ' + edge.to;
      if (blocks.has(name) || (bindings.has(name) && bindings.get(name) !== kind))
        throw new Error(where + ': ambiguous binding ' + name);
      if (bindings.has(name)) continue;
      bindings.set(name, kind);
      const cue = world.cue(name, kind, where);
      if (cue.sounds) {
        assertSoundGate(name, cue.sounds);
        add(
          name,
          { kind: 'sound', metadata: buildSoundMetadata(cue.sounds) },
          compileSoundArtifacts(name, cue.sounds),
        );
      } else {
        const effect = exportPreparedVfx(cue.prepared);
        vfxDeliveryStrategy.assertGate(name, effect);
        const { files } = await vfxDeliveryStrategy.compileArtifacts(
          { name, format: 'glb' },
          effect,
          { buildKey: NO_BUILD },
        );
        add(name, { kind: 'vfx', metadata: vfxDeliveryStrategy.buildMetadata(effect) }, files);
      }
    }
}

async function regionalBlocks(
  world: Pick<RegionalWorld, 'name' | 'cue'>,
  blocks: ReadonlyMap<string, RegionalBlockSource>,
  panels: Panels,
  ownerOf: OwnerOf,
) {
  if (!blocks.size && !panels.size) return [];
  const assets: CatalogAsset[] = [];
  const artifacts: Artifact[] = [];
  const bindings = new Map<string, string>();
  function add(id: string, asset: CatalogMetadata, files: readonly Artifact[]) {
    const directory = asset.kind + '/' + id;
    const records = files.map(({ path, bytes }) => {
      path = directory + '/' + path;
      artifacts.push({ path, bytes });
      return { path, byteLength: bytes.length, sha256: digest(bytes) };
    });
    assets.push({ ...asset, id, directory, files: records });
  }
  for (const [id, { bytes, colliders }] of panels)
    add(id, { kind: 'model', metadata: { clips: [] } }, [
      { path: id + '.glb', bytes },
      { path: id + '.hooks.json', bytes: encodeUtf8(json({ colliders })) },
    ]);
  for (const [id, { product, bytes }] of blocks) {
    const { model, hooks } = product;
    if (!hooks?.colliders) throw new Error(ownerOf(id) + ' requires a block proxy');
    // A block or stateful model states its cell proxy. A prop states none, so its cell is fitted.
    const stated = model.states || model.profile === 'block';
    const colliders = stated ? hooks.colliders : cellProxy(bytes, hooks.colliders);
    add(id, { kind: 'model', metadata: modelDeliveryStrategy.buildMetadata(product) }, [
      { path: id + '.glb', bytes },
      {
        path: id + '.hooks.json',
        bytes: encodeUtf8(json({ ...hooks, colliders: { ...colliders, profile: 'block' } })),
      },
    ]);
    await addBlockCues(world, blocks, bindings, add, product, ownerOf(id));
  }
  return compileGamePack(
    {
      name: world.name,
      format: 'game_assets',
      directory: 'game-assets',
      archive: false,
      audio: 'wav',
      unitsPerMeter: 1,
      pixelsPerUnit: 16,
      spriteFilter: 'nearest',
      assets: assets.map(({ id, directory, kind }) => ({
        id,
        source: id,
        path: kind === 'model' ? kind : directory,
      })),
    },
    assets,
    artifacts,
    undefined,
    { deduplicateTextures: false, packAtlases: false, ownerOf },
  );
}
