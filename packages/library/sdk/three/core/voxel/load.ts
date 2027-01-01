import { voxelResidents } from './resident';
import { loadPoseModule } from '../actorPose';
import { requireSimulationModule } from '../../../spec/simulation';
import type { VoxelModelBlock } from './runtime';
import * as THREE from 'three';
import { threeAdapter } from '../adapter';
import { checkVoxel } from '../../../spec/regionalVoxels';
import { VoxelPageError } from '../../../spec/voxelRecords';
import {
  regionalTileKey,
  type RegionalTileRecord,
  type RegionalScene,
  type RegionalPlacement,
  type RegionalFragment,
  regionalPlantFade,
} from '../../../spec/regionalIndex';
import { installedBlocks, readRegionalInputs, type RegionalSource } from '../regionalSource';
import type { createRegionalModels, RegionalFragmentCover } from '../regionalDraw';
import type { ThreeGltf } from '../adapter';
import type { regionalGeometry } from '../regionalGeometry';
import type { RegionalSpatial } from '../spatial/regional';
import type { VoxelContacts } from './contacts';
import { VoxelPrimaryView } from './visibility';
import { DeltaError } from '../gameplay/delta/codec';
import { voxelCover, type VoxelCover, type VoxelSight } from './region';
import { type VoxelOperations, bindVoxelOperations, VOXEL_BUDGET } from './operations';
import type { VoxelMount } from './arena';
import type { RegionalTileData } from '../regionalTile';
import { voxelFeet, voxelUnmoved } from './arena';

type VoxelReader = ReturnType<typeof regionalGeometry>;

type FragmentModels = ReturnType<typeof createRegionalModels>;
async function voxelFragments(cover: VoxelCover, models: FragmentModels, scope: AbortSignal) {
  const placements = new Map<number, readonly RegionalPlacement[]>();
  const geometry = new Map<RegionalFragment, ThreeGltf>();

  const entries = [...cover.fragments];
  const designs = new Set(entries.map(([, rows]) => rows[0]!.archetype));
  await Promise.all(
    [...designs].map(async (key) => {
      await models.load(key, scope);
      if (!models.models.has(key))
        throw models.errors.get(key) ?? new Error('Missing distant geometry');
    }),
  );
  await readRegionalInputs(
    entries,
    scope,
    ([f]) => f.file.bytes,
    ([f, rows]) => models.fragment(rows[0]!.archetype, f, scope),
    ([f, rows], key) => {
      placements.set(key, rows);
      const gltf = models.models.get(key)?.gltf;
      if (!gltf) return;
      geometry.set(f, gltf);
    },
  );
  return { geometry, placements };
}

function voxelMaterial(
  panes: RegionalScene['artDirection']['palette'],
  ground: boolean,
  glass: boolean,
) {
  if (glass && panes.length !== 1) throw new Error('Voxel panes require one glass material');
  const material = glass
    ? threeAdapter().materialHooks.voxelPane(panes[0]!)
    : new THREE.MeshStandardMaterial(ground ? {} : { metalness: 1, emissive: 0xffffff });
  if (!glass) {
    material.shadowSide = THREE.DoubleSide;
    material.userData.ashfoxArray = ground ? 'terrain' : 'archetype';
  }
  material.name = glass ? 'voxel_pane' : ground ? 'voxel_ground' : 'voxel_wall';
  return material;
}

type VoxelView = Awaited<ReturnType<VoxelReader['openVoxels']>> & {
  release(): void;
  publish(): void;
};
function voxelFenceReady(gl: WebGL2RenderingContext, fence: WebGLSync | null) {
  if (!fence) return true;
  const state = gl.clientWaitSync(fence, 0, 0);
  checkVoxel(state !== gl.WAIT_FAILED);
  return state !== gl.TIMEOUT_EXPIRED;
}

function voxelUploadFence(gl: WebGL2RenderingContext, next: VoxelView) {
  const fence = gl.fenceSync(gl.SYNC_GPU_COMMANDS_COMPLETE, 0);
  if (!fence) {
    next.release();
    throw new Error('Missing voxel upload fence');
  }
  gl.flush();
  return fence;
}

async function voxelWaitForFence(
  gl: WebGL2RenderingContext,
  fence: WebGLSync | null,
  scope: AbortSignal,
  available: () => boolean,
) {
  while (available() && !voxelFenceReady(gl, fence)) {
    scope.throwIfAborted();
    await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
  }
  scope.throwIfAborted();
  checkVoxel(available());
}

function rejectVoxelCover(error: unknown, current: boolean, remember: () => void) {
  if (!current) return;
  if (error instanceof VoxelPageError && error.intrinsic) remember();
  throw error;
}

async function settleVoxelStill(linked: VoxelView, recover: () => Promise<void>) {
  await recover();
  await linked.runtime.settleProjection();
  if (linked.runtime.projectionError) throw linked.runtime.projectionError;
  if (!linked.arena.current()) throw new Error('Voxel projection unavailable');
}

function stageVoxelCover(
  linked: VoxelView,
  open: (
    cover: VoxelCover,
    current: () => boolean,
    scope: AbortSignal,
    prior?: VoxelView['runtime'],
  ) => Promise<VoxelView>,
  active: VoxelCover,
  select: (keys: Set<string>, pins: ReadonlySet<string>) => VoxelCover,
  current: () => boolean,
  renderer: THREE.WebGLRenderer,
  signal: AbortSignal,
  operations: VoxelOperations,
) {
  let pending: AbortController | undefined;
  let rejected: { cover: VoxelCover; revision: number; failure: Promise<void> } | undefined;
  let loading: Promise<void> | undefined,
    requested = active;
  const gl = renderer.getContext() as WebGL2RenderingContext;
  let fence: WebGLSync | null = null;
  const available = () => current() && !gl.isContextLost();
  const releaseFence = () => {
    gl.deleteSync(fence);
    fence = null;
  };
  signal.addEventListener('abort', releaseFence, { once: true });
  // Lose only GPU ownership. The committed runtime still owns queries and the edit cut.
  renderer.domElement.addEventListener(
    'webglcontextlost',
    () => {
      releaseFence();
      rejected = undefined;
      pending?.abort();
      linked.runtime.stopProjection();
      linked.arena.dispose();
    },
    { signal },
  );
  // A commit can invalidate an in-flight cover. With no streaming tick during
  // recovery, reopen from the latest simulation root until a view is published.
  const recover = async () => {
    while (available() && !linked.arena.current()) await advance();
  };
  renderer.domElement.addEventListener(
    'webglcontextrestored',
    () => void recover().catch((error) => globalThis.reportError?.(error)),
    { signal },
  );
  const stage = (keys: Set<string>) => {
    const cover = select(keys, active.pins);
    if (requested.signature !== cover.signature) {
      requested = cover;
      pending?.abort();
    }
    return advance();
  };
  async function prepare(cover: VoxelCover, scope: AbortSignal) {
    const prior = linked.runtime,
      revision = prior.revision;
    let published = false;
    const valid = () =>
      available() &&
      (published || (!scope.aborted && prior === linked.runtime && prior.revision === revision));
    const next = await open(cover, valid, scope, prior);
    return (accepted = true) => {
      if (!accepted || !valid()) {
        next.release();
        return;
      }
      releaseFence();
      fence = voxelUploadFence(gl, next);
      published = true;
      linked.release();
      Object.assign(linked, next);
      linked.publish();
      operations.reindex();
      active = cover;
      rejected = undefined;
    };
  }
  async function replace(pins: ReadonlySet<string>, scope: AbortSignal) {
    pending?.abort();
    await loading;
    await voxelWaitForFence(gl, fence, scope, available);
    const cover = select(requested.keys, pins);
    const publish = await prepare(cover, AbortSignal.any([signal, scope]));
    return (accepted: boolean) => {
      if (!accepted) return publish(false);
      pending?.abort();
      publish();
      checkVoxel(active === cover);
      requested = cover;
    };
  }
  function advance() {
    if (loading || !available() || settled()) return loading;
    const cover = requested;
    const revision = linked.runtime.revision;
    // stage retains the cover identity while its page signature is unchanged.
    if (rejected?.cover === cover && rejected.revision === revision) return rejected.failure;
    pending = new AbortController();
    const scope = AbortSignal.any([signal, pending.signal]);
    loading = voxelWaitForFence(gl, fence, scope, available)
      .then(() => prepare(cover, scope))
      .then((publish) => publish())
      .catch((error) =>
        rejectVoxelCover(
          error,
          !scope.aborted && available() && revision === linked.runtime.revision,
          () => {
            rejected = { cover, revision, failure: loading! };
          },
        ),
      )
      .finally(() => {
        pending = undefined;
        loading = undefined;
      });
    return loading;
  }
  const settled = () => active.signature === requested.signature && linked.arena.current();
  return {
    stage,
    settleStill: () => settleVoxelStill(linked, recover),
    replace,
    has: (key: string) => active.keys.has(key),
    settled,
  };
}

/** One tile's meshes and the table its plants stand by. `dropped` runs when the last owner goes. */
function voxelTileEntry(tileBlocks: number, root: THREE.Group, dropped: () => void) {
  const group = new THREE.Group(),
    plants = new THREE.Group();
  root.add(group, plants);
  let held: Uint32Array | undefined;
  // How far the table moves a plant, in blocks down and up.
  let reach = [0, 0];
  const entry = {
    group,
    plants,
    feet: { value: voxelUnmoved },
    owners: 0,
    bound(geometry: THREE.BufferGeometry) {
      const box = geometry.boundingBox!;
      box.min.y = Math.min(box.min.y, reach[0]!);
      box.max.y = Math.max(box.max.y, 16 + reach[1]!);
      box.getBoundingSphere(geometry.boundingSphere!);
    },
    stand(table: Uint32Array | undefined) {
      if (table === held) return;
      if (held) this.feet.value.dispose();
      held = table;
      this.feet.value = table ? voxelFeet(table, tileBlocks) : voxelUnmoved;
      reach = [0, 0];
      for (const word of table ?? []) {
        const moved = ((word >> 16) - ((((word << 16) >> 16) + 1) & ~1)) / 2;
        reach = [Math.min(reach[0]!, moved), Math.max(reach[1]!, moved)];
      }
      for (const child of [...group.children, ...plants.children])
        this.bound((child as THREE.Mesh).geometry);
    },
    release() {
      if (--this.owners) return;
      this.stand(undefined);
      dropped();
      group.removeFromParent();
      plants.removeFromParent();
    },
  };
  return entry;
}
interface VoxelGround {
  shown(): readonly RegionalTileRecord[];
  mountedOf(key: string): RegionalTileData | undefined;
}
function voxelTerrainGroups(root: THREE.Group, tileBlocks: number) {
  const groups = new Map<string, ReturnType<typeof voxelTileEntry>>();
  const shown = new Set<string>();
  const feet = new Map<string, Uint32Array>();
  const terrain: VoxelMount['terrain'] = (at) => {
    const key = regionalTileKey(
      0,
      Math.floor((at[0] * 16) / tileBlocks),
      Math.floor((at[2] * 16) / tileBlocks),
    );
    let entry = groups.get(key);
    if (!entry) {
      entry = voxelTileEntry(tileBlocks, root, () => groups.delete(key));
      entry.group.visible = shown.has(key);
      entry.stand(feet.get(key));
      groups.set(key, entry);
    }
    // Staged slots share the displayed group before their meshes attach.
    entry.owners++;
    return entry;
  };
  /** Draws the ground of the shown tiles, and moves the plants of the rest onto theirs. */
  function show(stream: VoxelGround) {
    shown.clear();
    feet.clear();
    for (const { group } of groups.values()) group.visible = false;
    for (const tile of stream.shown())
      if (!tile.level) {
        const key = regionalTileKey(0, tile.x, tile.z);
        shown.add(key);
        const group = groups.get(key)?.group;
        if (group) group.visible = true;
      } else if (tile.level === 1) stand(stream.mountedOf(regionalTileKey(1, tile.x, tile.z))!);
    for (const [key, entry] of groups) entry.stand(feet.get(key));
  }
  function stand({ tile, feet: tables }: RegionalTileData) {
    tables?.forEach((table, i) => {
      const key = regionalTileKey(0, 2 * tile.x + (i & 1), 2 * tile.z + (i >> 1));
      if (table) feet.set(key, table);
    });
  }
  return { groups, terrain, show };
}

function voxelPrimary(linked: VoxelView, operations: VoxelOperations, meters: number) {
  return function primary(camera: THREE.PerspectiveCamera, root: THREE.Object3D) {
    if (
      camera.near > meters / 8 ||
      camera.fov > 100 ||
      camera.aspect > 3 ||
      camera.view ||
      camera.zoom < 1 ||
      camera.filmOffset
    )
      return;
    const eye = root
      .worldToLocal(camera.getWorldPosition(new THREE.Vector3()))
      .divideScalar(meters);
    if (!root.matrixWorld.equals(new THREE.Matrix4())) return;
    const { runtime, arena } = linked;
    try {
      const { tile } = operations.address([
        Math.floor(eye.x),
        Math.floor(eye.y),
        Math.floor(eye.z),
      ]);
      if (!runtime.abi.room_view(tile, eye.x, eye.y, eye.z)) return;
      arena.primary = new VoxelPrimaryView(camera, meters, runtime.abi);
      return () => {
        arena.primary = undefined;
      };
    } catch (e) {
      if (!(e instanceof DeltaError)) throw e;
    }
  };
}

// A batch is a packed sequence of x,y,z in metres and the oriented state code.
export type RegionalBlockBatches = VoxelContacts['batches'];
function voxelObserver(source: RegionalSource, spatial: RegionalSpatial, tileBlocks: number) {
  const observer = spatial.pinSet();
  let previousKey: string | undefined;
  return function observe({ eye }: VoxelSight) {
    const x = Math.floor((eye[0] * 16) / tileBlocks),
      z = Math.floor((eye[2] * 16) / tileBlocks);
    const key = regionalTileKey(0, x, z);
    if (previousKey === key) return;
    previousKey = key;
    return observer.keep_loaded(source.index.tiles.get(key)?.sections.spatial ? [[x, z]] : []);
  };
}

async function loadRegionalVoxels(
  source: RegionalSource,
  palette: RegionalScene['artDirection']['palette'],
  reader: VoxelReader,
  spatial: RegionalSpatial,
  root: THREE.Group,
  renderer: THREE.WebGLRenderer,
  fetchFn: typeof fetch,
  signal: AbortSignal,
  uploads: VoxelMount['uploads'],
  projected: () => void,
  layers: VoxelMount['layers'],
  prepare: VoxelMount['prepare'],
  sight: () => VoxelSight,
  initial: () => Set<string>,
  models: FragmentModels,
  publish: (cover: RegionalFragmentCover) => void,
  wind: Pick<VoxelMount['wind'], 'voxelTime' | 'voxelWind'>,
  /** Blocks per error tick at which a tile gives way to finer ones. */
  reach: number,
  blocks?: readonly VoxelModelBlock[],
) {
  const panes = palette.filter((m) => m.surfaceState === 'glass');
  const installed = installedBlocks(source.index.header.archetypes, blocks ?? []);
  const spawn = sight();
  await loadPoseModule(fetchFn);
  signal.throwIfAborted();
  const module = requireSimulationModule();
  const data = await voxelResidents(source, signal);
  const { residents, sources, decks } = data;
  const { world, baseDigest: digest, generation } = spatial.revision;
  const { blockMeters: meters, tileBlocks } = source.index.header;
  const plants = { ...wind, voxelFade: { value: new THREE.Vector2(...regionalPlantFade(reach)) } };
  const current = () =>
    !signal.aborted && source.generation === digest && spatial.revision.generation === generation;
  checkVoxel(current());
  // Keep buildings out of the static entry batch even if their pages arrive first.
  const buildings = new THREE.Group();
  buildings.visible = false;
  root.add(buildings);
  const { groups, terrain, show } = voxelTerrainGroups(root, tileBlocks);
  const select = (keys: Set<string>, pins: ReadonlySet<string>) =>
    voxelCover(residents, keys, sight(), source.index.header, pins, reach);
  let initialPins: ReadonlySet<string> = new Set();
  let stream: ReturnType<typeof stageVoxelCover> | undefined;
  spatial.bindRegions(module, async (pins, scope) =>
    stream
      ? stream.replace(pins, scope)
      : () => {
          initialPins = pins;
        },
  );
  const observe = voxelObserver(source, spatial, tileBlocks);
  checkVoxel((await observe(spawn)) === 'ready');
  const active = select(initial(), initialPins);
  const open = async (
    cover: VoxelCover,
    valid: () => boolean,
    scope: AbortSignal,
    previous?: Awaited<ReturnType<VoxelReader['openVoxels']>>['runtime'],
  ): Promise<VoxelView> => {
    const owner = new AbortController();
    const pin = AbortSignal.any([scope, owner.signal]);
    try {
      const { geometry, placements } = await voxelFragments(cover, models, pin);
      const opened = await reader.openVoxels(
        module,
        {
          world,
          digest,
          generation,
          blocks: installed,
          decks,
          ...VOXEL_BUDGET,
        },
        {
          root: buildings,
          wind: plants,
          uploads,
          signal: pin,
          shadowOnly: cover.shadowOnly,
          sources,
          layers,
          prepare,
          renderer,
          meters,
          current: valid,
          terrain,
          material: (ground, glass) => voxelMaterial(panes, ground, glass),
        },
        residents,
        cover,
        geometry,
        pin,
        previous,
      );
      opened.runtime.onPublished = () => {
        contacts.publish();
        projected();
      };
      return {
        ...opened,
        release() {
          opened.runtime.dispose();
          owner.abort();
        },
        publish() {
          opened.arena.publish();
          publish(placements);
        },
      };
    } catch (e) {
      owner.abort();
      throw e;
    }
  };
  const linked = await open(active, current, signal);
  linked.publish();
  const { contacts, operations } = bindVoxelOperations(linked, spatial, source, data);
  stream = stageVoxelCover(linked, open, active, select, current, renderer, signal, operations);
  const { stage } = stream;
  return {
    operations,
    fixtureFrames: new Map([...sources].map(([key, source]) => [source.id, key])),
    projectionReady: () =>
      linked.arena.current() &&
      !linked.runtime.pendingProjection &&
      !linked.runtime.projectionError,
    primary: voxelPrimary(linked, operations, meters),
    batches: (): RegionalBlockBatches => contacts.batches,
    contacts,
    ...stream,
    stage(keys: Set<string>) {
      const move = observe(sight());
      return move ? move.then(() => stage(keys)) : stage(keys);
    },
    stats: () => ({
      voxelProjectionError: linked.runtime.projectionError,
      voxelPages: linked.runtime.resident,
      voxelWasmBytes: linked.runtime.memoryBytes,
      voxelGpuBytes: linked.arena.gpuBytes,
      voxelUploadPeak: linked.arena.uploadPeak,
    }),
    entryMeshes() {
      const batch = new THREE.Group();
      // Page groups own only meshes. Borrow them without changing their world parents.
      const include = (group: THREE.Group) => {
        if (group.visible) batch.children.push(...group.children.filter((mesh) => mesh.visible));
      };
      include(buildings);
      for (const { group, plants } of groups.values()) {
        include(group);
        include(plants);
      }
      return batch;
    },
    show(stream: VoxelGround) {
      buildings.visible = true;
      show(stream);
    },
  };
}
export { loadRegionalVoxels };
