import * as THREE from 'three';
import { sdkModuleBaseUrl } from '../adapter';
import { checkVoxel } from '../../../spec/regionalVoxels';
import {
  regionalTileKey,
  type RegionalTileRecord,
  type RegionalLight,
} from '../../../spec/regionalIndex';
import {
  readRegionalInputs,
  regionalVoxelBytes,
  regionalPlacements,
  type RegionalSource,
} from '../regionalSource';
import type { regionalGeometry } from '../regionalGeometry';
import type { RegionalSpatial } from '../spatial/regional';
import { VoxelContacts } from './contacts';
import { voxelCover, type VoxelCover, type VoxelSight } from './region';
import { VoxelOperations } from './operations';
import type { VoxelMount } from './arena';

type VoxelReader = ReturnType<typeof regionalGeometry>;

async function voxelResidents(source: RegionalSource, reader: VoxelReader, signal: AbortSignal) {
  const { header, tiles } = source.index;
  const { arrays, tileBlocks: side } = header;
  const residents: Parameters<VoxelReader['openVoxels']>[3][number][] = [];
  const models = new Map<number, DataView[]>(),
    names = new Map<bigint, string>();
  const sources = new Map<bigint, { id: string; lights: readonly RegionalLight[] }>();
  const leaves = [...tiles.values()]
    .filter((t) => t.voxels)
    .map((tile) => {
      const directory = tile.voxels!;
      const { x, z } = tile;
      const leaf: (typeof residents)[number] = {
        directory,
        fetch: (ids, scope) => source.voxelRanges(directory, ids, scope),
        tile: { x, z, side },
        layers: arrays.terrain!.layers.length,
      };
      residents.push(leaf);
      const rows = directory.placements!;
      return { tile, leaf, directory, rows, ids: new Set(rows.map((r) => r.transform)) };
    });
  await readRegionalInputs(
    leaves.filter(({ rows }) => rows.length),
    signal,
    ({ directory, ids, tile }) =>
      regionalVoxelBytes(directory, ids) + (tile.sections.placements?.length ?? 0),
    ({ directory, ids, tile }, scope) =>
      Promise.all([
        source.voxelRanges(directory, ids, scope),
        regionalPlacements(source, tile, scope),
      ]),
    ({ leaf, rows }, [data, owned]) => {
      leaf.transforms = data;
      for (const { id, transform } of rows) {
        const { archetype } = owned.find((p) => p.id === id)!;
        const view = data[transform]!;
        const key = view.getBigUint64(0, true);
        names.set(key, id);
        const { lights } = header.archetypes[archetype]!;
        if (lights) sources.set(key, { id, lights });
        const list = models.get(archetype) ?? [];
        list.push(view);
        models.set(archetype, list);
      }
    },
  );
  const { wall, pane } = await linkVoxelModels(models, source, reader, signal, residents);
  return { residents, wall, pane, names, sources };
}

async function linkVoxelModels(
  models: Map<number, DataView[]>,
  source: RegionalSource,
  reader: VoxelReader,
  signal: AbortSignal,
  residents: Parameters<VoxelReader['openVoxels']>[3][number][],
) {
  const { header } = source.index;
  const { arrays } = header;
  let wall: THREE.Material | undefined, pane: THREE.Material | undefined;
  const inputs = [...models].flatMap(([id, placements]) => {
    const { files, voxels } = header.archetypes[id]!;
    const exterior = files.find((f) => f.role === 'exterior.glb')!;
    const interior = files.find((f) => f.role === 'interior.glb');
    const resident: (typeof residents)[number] = {
      placements,
      layers: arrays.archetype!.layers.length,
      directory: voxels!,
      fetch: (ids, scope) => source.voxelRanges(voxels!, ids, scope),
      model: id,
    };
    residents.push(resident);
    return (interior ? [exterior, interior] : [exterior]).map((file) => ({ file, resident }));
  });
  await readRegionalInputs(
    inputs,
    signal,
    ({ file }) => file.bytes,
    ({ file }, scope) => source.file(file, scope),
    async ({ resident }, bytes) => {
      const { gltf, meshes } = await reader.read(bytes, signal);
      for (const mesh of meshes) {
        const m = mesh.material as THREE.Material;
        if (m.userData.ashfoxArray === 'archetype') wall ??= m;
        if (m.userData.ashfoxPane) pane ??= m;
      }
      if (resident.models) resident.models.interior = gltf;
      else resident.models = { exterior: gltf };
    },
  );
  return { wall, pane };
}

function voxelMaterials(wall?: THREE.Material, pane?: THREE.Material) {
  const terrain = new THREE.MeshStandardMaterial();
  terrain.userData.ashfoxArray = 'terrain';
  return (ground: boolean, glass: boolean) => {
    const template = glass ? pane : ground ? terrain : wall;
    if (!template)
      throw new Error(glass ? 'Missing voxel pane material' : 'Missing voxel wall material');
    const m = template.clone();
    // An overhang must write its entry depth at the wall contact.
    if (!glass) m.shadowSide = THREE.DoubleSide;
    // A page surface is shared across archetypes. The template label
    // belongs to the first decoded building, not the voxel program.
    m.name = glass ? 'voxel_pane' : ground ? 'voxel_ground' : 'voxel_wall';
    m.vertexColors = false;
    return m;
  };
}

type VoxelView = Awaited<ReturnType<VoxelReader['openVoxels']>>;
function stageVoxelCover(
  linked: VoxelView,
  open: (
    cover: VoxelCover,
    current: () => boolean,
    scope: AbortSignal,
    prior?: VoxelView['runtime'],
  ) => Promise<VoxelView>,
  active: VoxelCover,
  select: (keys: Set<string>) => VoxelCover,
  current: () => boolean,
  renderer: THREE.WebGLRenderer,
  signal: AbortSignal,
  operations: VoxelOperations,
) {
  let pending: AbortController | undefined;
  let loading: Promise<void> | undefined,
    requested = active;
  const gl = renderer.getContext() as WebGL2RenderingContext;
  let fence: WebGLSync | null = null;
  const available = () => current() && !gl.isContextLost();
  signal.addEventListener('abort', () => gl.deleteSync(fence), { once: true });
  // Lose only GPU ownership. The committed runtime still owns queries and the edit cut.
  renderer.domElement.addEventListener(
    'webglcontextlost',
    () => {
      fence = null;
      pending?.abort();
      linked.arena.dispose();
    },
    { signal },
  );
  renderer.domElement.addEventListener(
    'webglcontextrestored',
    () => {
      // Let any aborted reader release its residency before opening the replacement.
      void Promise.resolve(loading)
        .then(advance)
        .catch((error) => globalThis.reportError?.(error));
    },
    { signal },
  );
  const stage = (keys: Set<string>) => {
    const cover = select(keys);
    if (requested.signature !== cover.signature) {
      requested = cover;
      pending?.abort();
    }
    return advance();
  };
  function advance() {
    if (loading || !available() || settled()) return loading;
    const cover = requested;
    if (fence) {
      const state = gl.clientWaitSync(fence, 0, 0);
      if (state === gl.TIMEOUT_EXPIRED)
        return new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
      checkVoxel(state !== gl.WAIT_FAILED);
      gl.deleteSync(fence);
      fence = null;
    }
    const rev = linked.runtime.revision;
    pending = new AbortController();
    const scope = AbortSignal.any([signal, pending.signal]);
    let published = false;
    const valid = () =>
      available() && (published || (!scope.aborted && linked.runtime.revision === rev));
    loading = open(cover, valid, scope, linked.runtime)
      .then((next) => {
        fence = valid() ? gl.fenceSync(gl.SYNC_GPU_COMMANDS_COMPLETE, 0) : null;
        if (!fence) {
          next.runtime.dispose();
          return;
        }
        gl.flush();
        published = true;
        linked.runtime.dispose();
        Object.assign(linked, next);
        linked.arena.publish();
        operations.reindex();
        active = cover;
      })
      .catch((error) => {
        if (valid()) throw error;
      })
      .finally(() => {
        pending = undefined;
        loading = undefined;
      });
    return loading;
  }
  const settled = () => active.signature === requested.signature && linked.arena.current();
  return {
    stage,
    has: (key: string) => active.keys.has(key),
    settled,
  };
}

function voxelTerrainGroups(root: THREE.Group, tileBlocks: number) {
  const groups = new Map<string, { group: THREE.Group; owners: number; release(): void }>();
  const shown = new Set<string>();
  const terrain: VoxelMount['terrain'] = (at) => {
    const key = regionalTileKey(
      0,
      Math.floor((at[0] * 16) / tileBlocks),
      Math.floor((at[2] * 16) / tileBlocks),
    );
    let entry = groups.get(key);
    if (!entry) {
      const group = new THREE.Group();
      group.visible = shown.has(key);
      root.add(group);
      entry = {
        group,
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
  return { groups, terrain, shown };
}

async function loadRegionalVoxels(
  source: RegionalSource,
  reader: VoxelReader,
  spatial: RegionalSpatial,
  root: THREE.Group,
  renderer: THREE.WebGLRenderer,
  fetchFn: typeof fetch,
  signal: AbortSignal,
  hidden: Set<string>,
  layers: VoxelMount['layers'],
  prepare: VoxelMount['prepare'],
  sight: () => VoxelSight,
  initial: () => Set<string>,
) {
  const spawn = sight();
  const file = 'ashfox-voxel.wasm';
  const voxelModuleUrl = URL.canParse(file, sdkModuleBaseUrl)
    ? new URL(file, sdkModuleBaseUrl).href
    : file;
  const response = await fetchFn(voxelModuleUrl, { signal });
  if (!response.ok) throw new Error('Cannot load ' + voxelModuleUrl + ' (' + response.status + ')');
  const module = await response.arrayBuffer();
  const { residents, wall, pane, names, sources } = await voxelResidents(source, reader, signal);
  const { world, baseDigest: digest, generation } = spatial.revision;
  const { blockMeters: meters, tileBlocks } = source.index.header;
  const current = () =>
    !signal.aborted && source.generation === digest && spatial.revision.generation === generation;
  checkVoxel(current());
  // Keep buildings out of the static entry batch even if their pages arrive first.
  const buildings = new THREE.Group();
  buildings.visible = false;
  root.add(buildings);
  const { groups, terrain, shown } = voxelTerrainGroups(root, tileBlocks);
  const select = (keys: Set<string>) => voxelCover(residents, keys, sight());
  const active = voxelCover(residents, initial(), spawn);
  const open = (
    cover: VoxelCover,
    valid: () => boolean,
    scope: AbortSignal,
    previous?: Awaited<ReturnType<VoxelReader['openVoxels']>>['runtime'],
  ) =>
    reader.openVoxels(
      module,
      { world, digest, generation, pages: 32, quads: 4096, edits: 4096, steps: 65536 },
      {
        root: buildings,
        sources,
        layers,
        prepare,
        renderer,
        meters,
        current: valid,
        terrain,
        material: voxelMaterials(wall, pane),
        anchor(id, index) {
          const key = JSON.stringify([names.get(id)!, index]);
          return (shown) => {
            if (shown) hidden.delete(key);
            else hidden.add(key);
          };
        },
      },
      residents,
      cover,
      scope,
      previous,
    );
  const linked = await open(active, current, signal);
  linked.arena.publish();
  const contacts = new VoxelContacts(
    linked,
    names,
    hidden,
    tileBlocks,
    source.index.header.floorTick / 2,
  );
  spatial.reindex(contacts);
  const operations = new VoxelOperations(linked, spatial, meters, contacts);
  return {
    operations,
    contacts,
    ...stageVoxelCover(linked, open, active, select, current, renderer, signal, operations),
    stats: () => ({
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
