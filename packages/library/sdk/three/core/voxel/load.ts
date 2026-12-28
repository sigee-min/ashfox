import { readSpatial } from '../../../spec/spatial';
import type { VoxelModelBlock } from './runtime';
import * as THREE from 'three';
import { threeAdapter, sdkModuleBaseUrl } from '../adapter';
import { checkVoxel } from '../../../spec/regionalVoxels';
import {
  regionalTileKey,
  type RegionalTileRecord,
  type RegionalLight,
  type RegionalScene,
  type RegionalPlacement,
  type RegionalFragment,
} from '../../../spec/regionalIndex';
import {
  readRegionalInputs,
  regionalGridOrigin,
  regionalVoxelBytes,
  regionalPlacements,
  type RegionalSource,
} from '../regionalSource';
import type { createRegionalModels, RegionalFragmentCover } from '../regionalDraw';
import type { ThreeGltf } from '../adapter';
import type { regionalGeometry } from '../regionalGeometry';
import type { RegionalSpatial } from '../spatial/regional';
import { VoxelContacts } from './contacts';
import { voxelCover, type VoxelCover, type VoxelSight } from './region';
import { VoxelOperations } from './operations';
import type { VoxelMount } from './arena';

type VoxelReader = ReturnType<typeof regionalGeometry>;

function voxelFrameId(source: RegionalSource, placement: RegionalPlacement, view: DataView) {
  const design = source.index.header.archetypes[placement.archetype]!;
  checkVoxel(design.voxels && view.byteLength === 21 && placement.turn < 4);
  const [x, y, z] = regionalGridOrigin(design, placement);
  checkVoxel(
    view.getInt32(8, true) === x &&
      view.getInt32(12, true) === 2 * y &&
      view.getInt32(16, true) === z &&
      view.getUint8(20) === (4 - placement.turn) % 4,
  );
  return view.getBigUint64(0, true);
}
async function voxelResidents(source: RegionalSource, signal: AbortSignal) {
  const { header, tiles } = source.index;
  const { arrays, tileBlocks: side } = header;
  const decks: [number, number, number, number, number, number][] = [];
  const residents: Parameters<VoxelReader['openVoxels']>[3][number][] = [];
  const models = new Map<number, { view: DataView; placement: RegionalPlacement }[]>(),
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
      return {
        tile,
        leaf,
        directory,
        rows,
        ids: new Set(rows.map((r) => r.transform)),
      };
    });
  await readRegionalInputs(
    leaves.filter(({ tile, rows }) => rows.length || tile.placements || tile.deckIndices),
    signal,
    ({ directory, ids, tile }) =>
      regionalVoxelBytes(directory, ids) +
      (tile.sections.placements?.length ?? 0) +
      (tile.deckIndices ? tile.sections.spatial!.length : 0),
    ({ directory, ids, tile }, scope) =>
      Promise.all([
        source.voxelRanges(directory, ids, scope),
        regionalPlacements(source, tile, scope),
        tile.deckIndices ? source.sections(tile, ['spatial'], scope) : undefined,
      ]),
    ({ leaf, rows, tile }, [data, owned, sections]) => {
      if (sections) {
        const spatial = sections.get('spatial');
        checkVoxel(spatial);
        for (const [layer, , x, y, z, u, v, w] of readSpatial(spatial).boxes)
          if (layer === 'bridge') {
            const a = tile.x * side,
              b = tile.z * side;
            decks.push([a + x / 16, y / 8, b + z / 16, a + u / 16, v / 8, b + w / 16]);
          }
      }
      leaf.transforms = data;
      leaf.placed = owned;
      for (const { id, transform } of rows) {
        const placement = owned.find((p) => p.id === id)!;
        const { archetype } = placement;
        const view = data[transform]!;
        const key = voxelFrameId(source, placement, view);
        checkVoxel(key !== 0n && !names.has(key));
        names.set(key, id);
        const { lights } = header.archetypes[archetype]!;
        if (lights) sources.set(key, { id, lights });
        const list = models.get(archetype) ?? [];
        list.push({ view, placement });
        models.set(archetype, list);
      }
    },
  );
  for (const [id, rows] of models) {
    const directory = header.archetypes[id]!.voxels!;
    residents.push({
      directory,
      placements: rows.map((r) => r.view),
      placed: rows.map((r) => r.placement),
      layers: arrays.archetype!.layers.length,
      fetch: (ids, scope) => source.voxelRanges(directory, ids, scope),
      model: id,
    });
  }
  return { residents, names, sources, decks };
}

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
      releaseFence();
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
          next.release();
          return;
        }
        gl.flush();
        published = true;
        linked.release();
        Object.assign(linked, next);
        linked.publish();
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

// A batch is a packed sequence of x,y,z in metres and the oriented state code.
export type RegionalBlockBatches=ReadonlyMap<string,ReadonlyMap<number,readonly number[]>>;
function committedBlockBatches(linked:VoxelView,names:ReadonlyMap<bigint,string>,source:RegionalSource){
 const keys=new Map(source.index.header.archetypes.map(({id},key)=>[id,key]));
 const meters=source.index.header.blockMeters;
 let current:VoxelView['runtime']|undefined;
 let revision=-1;
 let batches=new Map<string,Map<number,number[]>>();
 return ():RegionalBlockBatches=>{
   const {bricks,blocks,runtime}=linked;
   if(runtime===current && runtime.revision===revision)return batches;
   current=runtime;
   revision=runtime.revision;
   batches=new Map();
   for(let tile=0;;tile++){
    const offset=runtime.abi.model_page(tile);
    if(offset<0)break;
    if(!offset)continue;
    const frame=bricks[tile]?.frame;
    const owner=frame?.id?names.get(frame.id)!:'';
    const yaw=frame?.yaw??0;
    const memory=runtime.output;
    const cells=new Uint16Array(runtime.abi.memory.buffer,offset,4096);
    const group=batches.get(owner)??new Map<number,number[]>();
    batches.set(owner,group);
    for(let i=0;i<cells.length;i++){
      const value=blocks[cells[i]!-1];
      if(!value||!('block' in value))continue;
      const key=keys.get(value.name);
      checkVoxel(key!==undefined);
      let x=16*memory[10]!+(i&15)+0.5,z=16*memory[12]!+((i>>4)&15)+0.5;
      for(let n=0;n<yaw;n++) [x,z]=[-z,x];
      const y=16*memory[11]!+(i>>8);
      let batch=group.get(key);
      if(!batch)group.set(key,batch=[]);
      batch.push((x+(frame?.x??0))*meters,(y+(frame?.y??0)*0.5)*meters,(z+(frame?.z??0))*meters,(value.bits&60)|((value.bits+yaw)&3)|(value.states?.parts.length===0&&value.bits<4?64:0));
    }
   }
   return batches;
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
  hidden: Set<string>,
  layers: VoxelMount['layers'],
  prepare: VoxelMount['prepare'],
  sight: () => VoxelSight,
  initial: () => Set<string>,
  models: FragmentModels,
  publish: (cover: RegionalFragmentCover) => void,
  blocks?: readonly VoxelModelBlock[],
) {
  const panes = palette.filter((m) => m.surfaceState === 'glass');
  const spawn = sight();
  const file = 'ashfox-voxel.wasm';
  const voxelModuleUrl = URL.canParse(file, sdkModuleBaseUrl)
    ? new URL(file, sdkModuleBaseUrl).href
    : file;
  const response = await fetchFn(voxelModuleUrl, { signal });
  if (!response.ok) throw new Error('Cannot load ' + voxelModuleUrl + ' (' + response.status + ')');
  const module = await response.arrayBuffer();
  const { residents, names, sources, decks } = await voxelResidents(source, signal);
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
  const select = (keys: Set<string>) => voxelCover(residents, keys, sight(), source.index.header);
  const active = voxelCover(residents, initial(), spawn, source.index.header);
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
          blocks,
          decks,
          pages: 32,
          edits: 4096,
          steps: 65536,
        },
        {
          root: buildings,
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
    batches:committedBlockBatches(linked,names,source),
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
