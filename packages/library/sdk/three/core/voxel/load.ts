import * as THREE from 'three';
import { sdkModuleBaseUrl } from '../adapter';
import { regionalVoxelSection } from '../../../spec/regionalVoxels';
import {
  regionalTileKey,
  type RegionalTileRecord,
  type RegionalLight,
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
  const leaves = [...tiles.values()].filter((t) => t.sections.bricks);
  let next = 0;
  async function readLeaf() {
    while (next < leaves.length) {
      const tile = leaves[next++]!;
      const { x, z } = tile;
      const [parts, owned] = await Promise.all([
        source.sections(tile, ['bricks'], signal),
        regionalPlacements(source, tile, signal),
      ]);
      const bytes = parts.get('bricks')!,
        layers = arrays.terrain!.layers.length;
      residents.push({ bytes, tile: { x, z, side }, layers });
      const { directory, slice } = regionalVoxelSection(bytes, layers, true);
      for (const { id, transform } of directory.placements ?? []) {
        const { archetype } = owned.find((p) => p.id === id)!;
        const view = slice(transform);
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
      bytes: await read('bricks.bin'),
    });
  }
  return { residents, wall, pane, names, sources };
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
  const groups = new Map<string, THREE.Group>();
  const linked = await reader.openVoxels(
    module,
    { world, digest, generation, pages: 32, quads: 4096, edits: 4096, steps: 65536 },
    {
      root,
      sources,
      layers,
      prepare,
      renderer,
      meters,
      current: () => !signal.aborted,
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
  );
  const contacts = new VoxelContacts(linked, names, hidden, tileBlocks);
  const operations = new VoxelOperations(linked, spatial, meters, contacts);
  return {
    operations,
    contacts,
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
