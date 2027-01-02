import { voxelResidents } from './resident';
import { loadPoseModule } from '../actorPose';
import { requireSimulationModule } from '../../../spec/simulation';
import type { VoxelModelBlock, VoxelRuntime } from './runtime';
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
} from '../../../spec/regionalIndex';
import { installedBlocks, readRegionalInputs, type RegionalSource } from '../regionalSource';
import type { createRegionalModels, RegionalFragmentCover } from '../regionalDraw';
import type { ThreeGltf } from '../adapter';
import type { regionalGeometry } from '../regionalGeometry';
import type { RegionalSpatial } from '../spatial/regional';
import type { VoxelContacts } from './contacts';
import { VoxelPrimaryView } from './visibility';
import { RegionalBudgetError } from '../regionalResidency';
import { RegionalLinkError } from '../regionalPrograms';
import { DeltaError } from '../gameplay/delta/codec';
import { voxelCover, voxelHolds, type VoxelCover, type VoxelSight } from './region';
import { type VoxelOperations, bindVoxelOperations, VOXEL_BUDGET } from './operations';
import type { VoxelMount } from './arena';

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

/** Publishes a prepared cover, or releases it. It is published only with every page it draws
 * itself ready, and the shown cover is let go either way. */
function voxelExchange(
  next: VoxelView,
  valid: () => boolean,
  publish: () => void,
  release: () => void,
) {
  return (accepted = true) => {
    try {
      let ready = false;
      try {
        ready = accepted && valid() && next.arena.prepare();
      } finally {
        if (!ready) next.release();
      }
      if (ready) publish();
    } finally {
      release();
    }
  };
}

/** What the shown cover has drawn when the new one is ready is the least the new one may
 * show. The shown cover draws no further from then, and the new one first draws up to it. */
async function voxelCatchUp(shown: VoxelRuntime, next: VoxelRuntime, valid: () => boolean) {
  const release = shown.hold();
  await shown.settleProjection();
  await next.catchUp(shown.drawn);
  if (!next.projectionError || !valid()) return release;
  release();
  throw next.projectionError;
}

/** Frees replaced pages after their fence. It is polled once a frame, so a world disposed
 * before that frees them at once. */
function freeVoxelPages(free: () => void, passed: Promise<void>, signal: AbortSignal) {
  signal.addEventListener('abort', free, { once: true });
  void passed
    .catch(() => {})
    .finally(() => {
      signal.removeEventListener('abort', free);
      free();
    });
}

async function settleVoxelStill(linked: VoxelView, recover: () => Promise<void>) {
  do {
    await recover();
    await linked.runtime.settleProjection();
  } while (linked.runtime.behind);
  if (linked.runtime.projectionError) throw linked.runtime.projectionError;
  if (!linked.arena.current()) throw new Error('Voxel projection unavailable');
}

type VoxelLink = (
  meshes: readonly THREE.Mesh[],
  current: () => boolean,
  signal: AbortSignal,
) => Promise<unknown>;

type VoxelSelect = (
  keys: Set<string>,
  pins: ReadonlySet<string>,
  last: readonly VoxelCover[],
  short: number,
) => VoxelCover;

type VoxelAttempt = { cover: VoxelCover; revision: number; failure: Promise<void> };

/** The one owner of what becomes of a cover that memory refuses. For one set of tiles, ground out
 * of view gives way to the budget: 1 what is only kept, 2 all but what touches the eye and the
 * support, 3 all that is not drawn already, so that the shown cover lets go of the rest, 4 as 2
 * once that is done. After 4 the next view starts at 2. A cover that nothing can give way to
 * stays refused. */
class VoxelGiveWay {
  private tiles = '';
  private rejected?: VoxelAttempt;
  level = 0;

  constructor(private readonly select: VoxelSelect) {}

  /** The cover of these tiles at the present level. `last` starts with the shown cover. */
  choose(keys: Set<string>, pins: ReadonlySet<string>, last: readonly VoxelCover[]) {
    const tiles = [...keys].sort().join();
    if (this.tiles !== tiles) {
      this.level = 0;
      this.tiles = tiles;
    }
    const cover = this.select(keys, pins, last, this.level);
    if (this.level !== 3 || cover.signature !== last[0]!.signature) return cover;
    this.level = 4;
    return this.select(keys, pins, last, this.level);
  }

  /** The first cover has nothing kept to give up, so a refused one goes straight to 2. */
  async first<T>(open: (level: number) => Promise<T>) {
    try {
      return await open(0);
    } catch (error) {
      if (error instanceof RegionalBudgetError) return open(2);
      throw error;
    }
  }

  /** Loads the cover `next` names, again with less ground for as long as that yields room. */
  async until<T>(next: () => VoxelCover, load: (cover: VoxelCover) => Promise<T>) {
    for (;;) {
      const cover = next();
      try {
        return [cover, await load(cover)] as const;
      } catch (error) {
        if (!this.yields(error)) throw error;
      }
    }
  }

  /** What to ask for after a refused load: less ground, or else the refusal stands. */
  answer(error: unknown, attempt: VoxelAttempt, last: readonly VoxelCover[]) {
    if (this.yields(error)) return this.choose(attempt.cover.keys, attempt.cover.pins, last);
    // Neither refused pages, a full budget nor a broken program passes on a retry of the same inputs.
    const same = [VoxelPageError, RegionalBudgetError, RegionalLinkError];
    if (same.some((kind) => error instanceof kind)) this.rejected = attempt;
    throw error;
  }

  /** The failure of this cover, where it was refused at this revision before. */
  refused(cover: VoxelCover, revision: number) {
    const { rejected } = this;
    return rejected?.cover === cover && rejected.revision === revision
      ? rejected.failure
      : undefined;
  }

  forget() {
    this.rejected = undefined;
  }

  published() {
    this.forget();
    this.level = this.level === 3 ? 4 : Math.min(this.level, 2);
  }

  /** Ground out of view gives its room before a cover is refused. */
  private yields(error: unknown) {
    if (!(error instanceof RegionalBudgetError)) return false;
    const room = this.level < 3;
    this.level = room ? this.level + 1 : 2;
    return room;
  }
}

function stageVoxelCover(
  linked: VoxelView,
  open: (
    cover: VoxelCover,
    current: () => boolean,
    scope: AbortSignal,
    shown?: VoxelView,
  ) => Promise<VoxelView>,
  active: VoxelCover,
  give: VoxelGiveWay,
  holds: (cover: VoxelCover, key: string, short: number) => boolean,
  current: () => boolean,
  renderer: THREE.WebGLRenderer,
  signal: AbortSignal,
  operations: VoxelOperations,
  link: VoxelLink,
) {
  let pending: AbortController | undefined;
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
      give.forget();
      pending?.abort();
      linked.runtime.stopProjection();
      linked.arena.dispose();
    },
    { signal },
  );
  const drawing = () => linked.arena.current() && !linked.runtime.behind;
  // A commit can invalidate an in-flight cover. With no streaming tick during
  // recovery, reopen from the latest simulation root until a view is published.
  const recover = async () => {
    while (available() && !drawing()) await advance();
  };
  renderer.domElement.addEventListener(
    'webglcontextrestored',
    () => void recover().catch((error) => globalThis.reportError?.(error)),
    { signal },
  );
  const stage = (keys: Set<string>) => {
    const cover = give.choose(keys, active.pins, [active, requested]);
    // A load in flight lands before the newer one starts. A walking eye changes
    // the wanted cover faster than any cover loads.
    if (requested.signature !== cover.signature) requested = cover;
    return advance();
  };
  async function prepare(cover: VoxelCover, scope: AbortSignal) {
    const prior = linked.runtime;
    let published = false;
    let staged: VoxelView | undefined;
    // Later commits keep the cover. Only a refusal of one of them discards it.
    const valid = () =>
      available() &&
      (published || (!scope.aborted && prior === linked.runtime && !staged?.runtime.behind));
    const next = (staged = await open(cover, valid, scope, linked));
    // Link while the old materials still hold the programs. Released first, three
    // deletes them and the next frame links each one again before it returns.
    const release = await link(next.arena.stagedMeshes(), valid, scope)
      .then(() => voxelCatchUp(prior, next.runtime, valid))
      .catch((error) => {
        next.release();
        throw error;
      });
    const publish = () => {
      releaseFence();
      fence = voxelUploadFence(gl, next);
      published = true;
      // One step: the new cover takes the pages it keeps, then the rest leave the scene.
      next.publish();
      const free = linked.arena.retire();
      freeVoxelPages(free, voxelWaitForFence(gl, fence, signal, available), signal);
      linked.release();
      Object.assign(linked, next);
      linked.runtime.show();
      operations.reindex();
      active = cover;
      give.published();
    };
    return voxelExchange(next, valid, publish, release);
  }
  async function replace(pins: ReadonlySet<string>, scope: AbortSignal) {
    pending?.abort();
    await loading;
    await voxelWaitForFence(gl, fence, scope, available);
    const [cover, publish] = await give.until(
      () => give.choose(requested.keys, pins, [active, requested]),
      (next) => prepare(next, AbortSignal.any([signal, scope])),
    );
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
    const failure = give.refused(cover, revision);
    if (failure) return failure;
    pending = new AbortController();
    const scope = AbortSignal.any([signal, pending.signal]);
    loading = voxelWaitForFence(gl, fence, scope, available)
      .then(() => prepare(cover, scope))
      .then((publish) => publish())
      .catch((error) => {
        // A load that is no longer wanted leaves nothing behind.
        if (!scope.aborted && available())
          requested = give.answer(error, { cover, revision, failure: loading! }, [
            active,
            requested,
          ]);
      })
      .finally(() => {
        pending = undefined;
        loading = undefined;
      });
    return loading;
  }
  const settled = () => active.signature === requested.signature && drawing();
  return {
    stage,
    settleStill: async () => {
      // Commits held for a cover about to land are drawn once that one is shown.
      if (linked.runtime.holding) await loading?.catch(() => {});
      await settleVoxelStill(linked, recover);
    },
    replace,
    has: (key: string) => holds(active, key, give.level),
    settled,
  };
}

function voxelTerrainGroups(root: THREE.Group, tileBlocks: number) {
  type Entry = ReturnType<VoxelMount['terrain']> & {
    at: [number, number];
    owners: number;
  };
  const groups = new Map<string, Entry>();
  const shown = new Set<string>();
  const terrain: VoxelMount['terrain'] = (at) => {
    const x = Math.floor((at[0] * 16) / tileBlocks),
      z = Math.floor((at[2] * 16) / tileBlocks),
      key = regionalTileKey(0, x, z);
    let entry = groups.get(key);
    if (!entry) {
      const group = new THREE.Group();
      group.visible = shown.has(key);
      root.add(group);
      entry = {
        group,
        kept: { value: 1 },
        at: [x, z],
        owners: 0,
        release() {
          if (--this.owners) return;
          groups.delete(key);
          group.removeFromParent();
        },
      };
      groups.set(key, entry);
    }
    // Staged slots share the displayed group before their meshes attach.
    entry.owners++;
    return entry;
  };
  /** Shrinks each tile's plants as its fine page nears giving way. */
  const fade = (slack: (x: number, z: number) => number) => {
    for (const { at, kept } of groups.values())
      kept.value = Math.min(1, Math.max(0, slack(...at) / 16));
  };
  return { groups, terrain, shown, fade };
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
  link: VoxelLink,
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
  const current = () =>
    !signal.aborted && source.generation === digest && spatial.revision.generation === generation;
  checkVoxel(current());
  // Keep buildings out of the static entry batch even if their pages arrive first.
  const buildings = new THREE.Group();
  buildings.visible = false;
  root.add(buildings);
  const { groups, terrain, shown, fade } = voxelTerrainGroups(root, tileBlocks);
  const give = new VoxelGiveWay((keys, pins, last, short) =>
    voxelCover(residents, keys, sight(), source.index.header, pins, last, short),
  );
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
  const open = async (
    cover: VoxelCover,
    valid: () => boolean,
    scope: AbortSignal,
    shown?: VoxelView,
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
          // A building stands at every level, and so do its plants.
          wind: { ...wind, voxelKept: { value: 1 } },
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
        shown,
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
  const [active, linked] = await give.first(async (short): Promise<[VoxelCover, VoxelView]> => {
    const cover = voxelCover(
      residents,
      initial(),
      spawn,
      source.index.header,
      initialPins,
      [],
      short,
    );
    return [cover, await open(cover, current, signal)];
  });
  linked.publish();
  const { contacts, operations } = bindVoxelOperations(linked, spatial, source, data);
  stream = stageVoxelCover(
    linked,
    open,
    active,
    give,
    (cover, key, short) => voxelHolds(cover, key, residents, sight(), source.index.header, short),
    current,
    renderer,
    signal,
    operations,
    link,
  );
  const { stage } = stream;
  return {
    operations,
    fixtureFrames: new Map([...sources].map(([key, source]) => [source.id, key])),
    projectionReady: () =>
      linked.arena.current() &&
      !linked.runtime.pendingProjection &&
      !linked.runtime.behind &&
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
      for (const { group } of groups.values()) include(group);
      return batch;
    },
    fade,
    show(tiles: readonly RegionalTileRecord[]) {
      buildings.visible = true;
      shown.clear();
      for (const { group } of groups.values()) group.visible = false;
      for (const tile of tiles)
        if (!tile.level) {
          const key = regionalTileKey(0, tile.x, tile.z);
          shown.add(key);
          const group = groups.get(key)?.group;
          if (group) group.visible = true;
        }
    },
  };
}
export { loadRegionalVoxels };
