import * as THREE from 'three';
import { sdkModuleBaseUrl } from '../adapter';
import { checkVoxel } from '../../../spec/regionalVoxels';
import {
  regionalTileKey,
  type RegionalTileRecord,
  type RegionalLight,
  type RegionalVoxelDirectory,
} from '../../../spec/regionalIndex';
import { regionalPlacements, type RegionalSource } from '../regionalSource';
import type { regionalGeometry } from '../regionalGeometry';
import type { RegionalSpatial } from '../spatial/regional';
import { VoxelContacts } from './contacts';
import { VoxelOperations } from './operations';
import type { VoxelMount } from './arena';
import type { VoxelModels } from './trim';

type VoxelReader = ReturnType<typeof regionalGeometry>;

async function voxelResidents(source: RegionalSource, reader: VoxelReader, signal: AbortSignal) {
  const { header, tiles } = source.index;
  const { arrays, tileBlocks: side } = header;
  const residents: Parameters<VoxelReader['openVoxels']>[3][number][] = [];
  const models = new Map<number, DataView[]>(),
    names = new Map<bigint, string>();
  const sources = new Map<bigint, { id: string; lights: readonly RegionalLight[] }>();
  const payload = (directory: RegionalVoxelDirectory) => ({
    directory,
    fetch: (ids: ReadonlySet<number>) => source.voxelRanges(directory, ids, signal),
  });
  const leaves = [...tiles.values()].filter((t) => t.voxels);
  let next = 0;
  async function readLeaf() {
    while (next < leaves.length) {
      const tile = leaves[next++]!;
      const { x, z } = tile;
      const directory = tile.voxels!;
      const leaf: (typeof residents)[number] = {
        ...payload(directory),
        tile: { x, z, side },
        layers: arrays.terrain!.layers.length,
      };
      residents.push(leaf);
      const rows = directory.placements!;
      if (!rows.length) continue;
      const [data, owned] = await Promise.all([
        source.voxelRanges(directory, new Set(rows.map((r) => r.transform)), signal),
        regionalPlacements(source, tile, signal),
      ]);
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
    }
  }
  await Promise.all(Array.from({ length: 4 }, readLeaf));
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
  for (const [id, placements] of models) {
    const { files } = header.archetypes[id]!;
    const read = async (role: string) =>
      source.file(
        files.find((f) => f.role === role)!,
        signal,
      );
    const model = async (role: string) => {
      const { gltf, meshes } = await reader.read(await read(role), signal);
      for (const mesh of meshes) {
        const m = mesh.material as THREE.Material;
        if (m.userData.ashfoxArray === 'archetype') wall ??= m;
        if (m.userData.ashfoxPane) pane ??= m;
      }
      return gltf;
    };
    const parts: VoxelModels = { exterior: await model('exterior.glb') };
    if (files.some((f) => f.role === 'interior.glb')) parts.interior = await model('interior.glb');
    residents.push({
      placements,
      models: parts,
      layers: arrays.archetype!.layers.length,
      directory: header.archetypes[id]!.voxels!,
      fetch: (ids) => source.voxelRanges(header.archetypes[id]!.voxels!, ids, signal),
      model: id,
    });
  }
  return { wall, pane };
}

function voxelMaterials(wall?: THREE.Material, pane?: THREE.Material) {
  const terrain = new THREE.MeshStandardMaterial();
  terrain.userData.ashfoxArray = 'terrain';
  return (ground: boolean, glass: boolean) => {
    const m = (ground ? terrain : glass ? (pane ?? wall!) : wall!).clone();
    // A page surface is shared across archetypes. The template label
    // belongs to the first decoded building, not the voxel program.
    m.name = ground ? 'voxel_ground' : glass ? 'voxel_pane' : 'voxel_wall';
    m.vertexColors = false;
    return m;
  };
}

type VoxelView = Awaited<ReturnType<VoxelReader['openVoxels']>>;
type BrickEye = ReturnType<VoxelMount['eye']>;
function stageVoxelCover(
  linked: VoxelView,
  open: (
    keys: Set<string>,
    at: BrickEye,
    current: () => boolean,
    prior: VoxelView['runtime'],
  ) => Promise<VoxelView>,
  active: Set<string>,
  centre: BrickEye,
  eye: VoxelMount['eye'],
  current: () => boolean,
  renderer: THREE.WebGLRenderer,
  signal: AbortSignal,
) {
  const keyOf = (keys: Set<string>, at: BrickEye) =>
    at.join(',') + '|' + [...keys].sort().join('|');
  let committed = keyOf(active, centre);
  let ticket = 0;
  let loading: Promise<void> | undefined,
    requested = '';
  const gl = renderer.getContext() as WebGL2RenderingContext;
  let fence: WebGLSync | null = null;
  signal.addEventListener(
    'abort',
    () => {
      if (fence) gl.deleteSync(fence);
    },
    { once: true },
  );
  const stage = (keys: Set<string>) => {
    const at = eye(),
      signature = keyOf(keys, at);
    if (requested !== signature) {
      requested = signature;
      ticket++;
    }
    if (loading) return loading;
    if (committed === signature) return;
    return start(keys, at);
  };
  function start(keys: Set<string>, at: BrickEye) {
    if (fence) {
      const state = gl.clientWaitSync(fence, 0, 0);
      if (state === gl.TIMEOUT_EXPIRED)
        return new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
      checkVoxel(state !== gl.WAIT_FAILED);
      gl.deleteSync(fence);
      fence = null;
    }
    const id = ticket,
      rev = linked.runtime.revision;
    let published = false;
    const valid = () =>
      current() && (published || (ticket === id && linked.runtime.revision === rev));
    loading = open(keys, at, valid, linked.runtime)
      .then((next) => {
        if (!valid()) {
          next.runtime.dispose();
          return;
        }
        fence = gl.fenceSync(gl.SYNC_GPU_COMMANDS_COMPLETE, 0);
        if (!fence) {
          next.runtime.dispose();
          return;
        }
        gl.flush();
        published = true;
        linked.runtime.dispose();
        Object.assign(linked, next);
        linked.arena.publish();
        committed = keyOf(keys, at);
        active = keys;
      })
      .catch((error) => {
        if (valid()) throw error;
      })
      .finally(() => {
        loading = undefined;
      });
    return loading;
  }
  return { stage, has: (key: string) => active.has(key) };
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
  eye: VoxelMount['eye'],
  initial: () => Set<string>,
) {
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
  const groups = new Map<string, THREE.Group>();
  const active = initial();
  const centre = eye();
  const open = (
    visible: Set<string>,
    at: ReturnType<typeof eye>,
    valid: () => boolean,
    previous?: Awaited<ReturnType<VoxelReader['openVoxels']>>['runtime'],
  ) =>
    reader.openVoxels(
      module,
      { world, digest, generation, pages: 32, quads: 4096, edits: 4096, steps: 65536 },
      {
        root,
        sources,
        layers,
        prepare,
        renderer,
        meters,
        current: valid,
        eye: () => at,
        rootFor(at) {
          const key = regionalTileKey(
            0,
            Math.floor((at[0] * 16) / tileBlocks),
            Math.floor((at[2] * 16) / tileBlocks),
          );
          let group = groups.get(key);
          if (!group) {
            group = new THREE.Group();
            group.visible = false;
            root.add(group);
            groups.set(key, group);
          }
          return group;
        },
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
      visible,
      previous,
    );
  const linked = await open(active, centre, current);
  linked.arena.publish();
  const pages = stageVoxelCover(linked, open, active, centre, eye, current, renderer, signal);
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
    ...pages,
    stats: () => ({
      voxelPages: linked.runtime.resident,
      voxelWasmBytes: linked.runtime.memoryBytes,
      voxelGpuBytes: linked.arena.gpuBytes,
      voxelUploadPeak: linked.arena.uploadPeak,
    }),
    show(tiles: readonly RegionalTileRecord[]) {
      for (const group of groups.values()) group.visible = false;
      for (const tile of tiles)
        if (!tile.level) {
          const group = groups.get(regionalTileKey(0, tile.x, tile.z));
          if (group) group.visible = true;
        }
    },
  };
}
export { loadRegionalVoxels };
