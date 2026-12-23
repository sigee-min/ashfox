/**
 * What a regional world draws: one mesh set per tile with shared materials, and one instanced mesh
 * per archetype part over the placements and plants of the shown tiles. An archetype with a crowd
 * file moves, and is drawn by the actors instead.
 *
 * Owner: three/core. A tile is drawn hidden or shown; which one is the stream's decision.
 */
import * as THREE from 'three';

import type {
  RegionalArchetype,
  RegionalHeader,
  RegionalPlacement,
} from '../../spec/regionalIndex';
import { threeAdapter } from './adapter';
import { findAshfoxLodMeta, readLodDistances } from './helpers';
import type { RegionalSource } from './regionalSource';
import { separateAttributes, type RegionalTileData } from './regionalTile';
import type { AshfoxCrowdMeta } from './types';
import type { AshfoxWorldAtmosphere } from './worldTypes';
import { bindChunkWaterMeshes } from './worldWaterMount';
import type { BindWorldPomOptions } from './worldPomTier';
import { bindWorldRootPom } from './worldWaterPom';

export interface RegionalDrawDeps {
  /** The world root; tiles and archetypes hang below it. */
  readonly root: THREE.Group;
  readonly waterMeshes: Set<THREE.Mesh>;
  readonly adoptWaterConfig: Parameters<typeof bindChunkWaterMeshes>[3];
  readonly atmosphere: () => AshfoxWorldAtmosphere | undefined;
  readonly pomOptions: () => BindWorldPomOptions;
  /** Clones window materials for the lighting; answers with their release. */
  readonly bindWindows: (
    root: THREE.Object3D,
    meshes: readonly THREE.Mesh[],
  ) => (() => void) | void;
  /** Gives leaves their sway, light through them and cut-out shadows. */
  readonly bindFlora: (holder: THREE.Object3D, meshes: readonly THREE.Mesh[]) => void;
  /** Starts the programs of a new instance set, so no level waits for its first draw. */
  readonly compile: (holder: THREE.Object3D) => void;
}

const texturesOf = (material: THREE.Material): THREE.Texture[] =>
  [...Object.values(material), ...Object.values(material.userData)].filter(
    (value): value is THREE.Texture => value instanceof THREE.Texture,
  );

const meshesOf = (root: THREE.Object3D): THREE.Mesh[] => {
  const meshes: THREE.Mesh[] = [];
  root.traverse((object) => {
    if ((object as THREE.Mesh).isMesh) meshes.push(object as THREE.Mesh);
  });
  return meshes;
};

/** A material with every texture it holds: nothing else draws with them. */
export const disposeRegionalMaterial = (material: THREE.Material): void => {
  for (const texture of texturesOf(material)) texture.dispose();
  material.dispose();
};

const lit = (deps: RegionalDrawDeps, holder: THREE.Object3D, meshes: THREE.Mesh[]): void => {
  for (const mesh of meshes) mesh.castShadow = mesh.receiveShadow = true;
  deps.atmosphere()?.prepareRoot(holder, meshes);
};

/** Binds relief and atmosphere to the meshes of a tile, each source material once. */
const createTileBinder = (deps: RegionalDrawDeps, tiles: THREE.Object3D) => {
  const bound = new Map<THREE.Material, THREE.Material>();
  const bind = (holder: THREE.Object3D, meshes: readonly THREE.Mesh[]): void => {
    for (const mesh of meshes) {
      const source = mesh.material as THREE.Material;
      const made = bound.get(source);
      if (made) {
        mesh.material = made;
        continue;
      }
      bindWorldRootPom(holder, tiles, deps.pomOptions(), [mesh]);
      bound.set(source, mesh.material as THREE.Material);
    }
    lit(deps, holder, [...meshes]);
  };
  return { bind, materials: (): Iterable<THREE.Material> => bound.values() };
};

const disposeGeometries = (meshes: readonly THREE.Mesh[]): void => {
  for (const mesh of meshes) mesh.geometry.dispose();
};

export interface RegionalArchetypePart {
  readonly geometry: THREE.BufferGeometry;
  /** Replaced by the bound material when the part is first drawn. */
  material: THREE.Material;
  /** Placement of the part in its file. */
  readonly matrix: THREE.Matrix4;
  /** The level of detail it belongs to; a file without levels is all level 0. */
  readonly tier: number;
  readonly castShadow: boolean;
}

export interface RegionalArchetypeModel {
  readonly parts: readonly RegionalArchetypePart[];
  readonly bounds: THREE.Box3;
  /** Metres from which each level of the file is drawn, and the share it holds on to. */
  readonly distances: readonly number[];
  readonly hysteresis: number;
  /** The skinned scene and the baked clips of an archetype that moves; it has no parts. */
  readonly crowd?: {
    readonly scene: THREE.Object3D;
    readonly meta: AshfoxCrowdMeta;
    readonly words: Uint16Array;
  };
}

/**
 * The exterior files of the archetypes, each loaded once. A file that cannot be read leaves its
 * placements empty and is reported, so that the ground under it still streams.
 */
export const createRegionalModels = (
  source: RegionalSource,
  onError: (archetype: RegionalArchetype, error: unknown) => void,
  signal: AbortSignal,
  upload: (texture: THREE.Texture) => void,
) => {
  const bridge = threeAdapter().loader;
  const loader = bridge.createGltfLoader();
  bridge.attachMeshopt(loader);
  const loading = new Map<number, Promise<void>>();
  const models = new Map<number, RegionalArchetypeModel>();

  const read = async (archetype: RegionalArchetype): Promise<RegionalArchetypeModel> => {
    const parts: RegionalArchetypePart[] = [];
    const bounds = new THREE.Box3();
    let distances: readonly number[] = [0];
    let hysteresis = 0;
    let crowd: RegionalArchetypeModel['crowd'];
    const [exterior, meta, words] = await Promise.all(
      ['exterior.glb', 'bat.json', 'bat.bin'].map((role) => {
        const file = archetype.files.find((held) => held.role === role);
        return file && source.file(file, signal);
      }),
    );
    if (exterior) {
      const gltf = await loader.parseAsync!(exterior.slice().buffer, '');
      gltf.scene.updateMatrixWorld(true);
      if (meta && words) {
        crowd = {
          scene: gltf.scene,
          meta: { ...JSON.parse(new TextDecoder().decode(meta)), texture: 'bat.bin' },
          words: new Uint16Array(words.slice().buffer),
        };
      } else {
        const lod = findAshfoxLodMeta(gltf.scene);
        if (lod) {
          const owner = new THREE.Object3D();
          owner.userData.ashfoxLod = lod;
          distances = readLodDistances(owner);
          hysteresis = lod.hysteresis ?? 0.15;
        }
        for (const mesh of meshesOf(gltf.scene)) {
          separateAttributes(mesh.geometry);
          let tier = 0;
          let castShadow = true;
          for (let at: THREE.Object3D | null = mesh; at; at = at.parent) {
            if (typeof at.userData.ashfoxTier === 'number') tier = at.userData.ashfoxTier;
            if (at.userData.ashfoxCastShadow === false) castShadow = false;
          }
          parts.push({
            tier,
            castShadow,
            geometry: mesh.geometry,
            material: mesh.material as THREE.Material,
            matrix: mesh.matrixWorld.clone(),
          });
        }
      }
      bounds.expandByObject(gltf.scene);
    }
    // One texture at a turn, before the tile that needs them shows: not all at the first draw.
    const made = crowd ? meshesOf(crowd.scene).flatMap((mesh) => mesh.material) : [];
    const textures = [...parts.map((part) => part.material), ...made].flatMap(texturesOf);
    for (const texture of new Set(textures)) {
      await new Promise((done) => setTimeout(done));
      signal.throwIfAborted();
      upload(texture);
    }
    return { parts, bounds, distances, hysteresis, ...(crowd ? { crowd } : {}) };
  };

  return {
    models,
    load(index: number): Promise<void> {
      let pending = loading.get(index);
      if (!pending) {
        const archetype = source.index.header.archetypes[index]!;
        pending = read(archetype).then(
          (model) => void models.set(index, model),
          (error: unknown) => onError(archetype, error),
        );
        loading.set(index, pending);
      }
      return pending;
    },
    dispose(): void {
      for (const { parts, crowd } of models.values()) {
        for (const { geometry, material } of parts) {
          geometry.dispose();
          disposeRegionalMaterial(material);
        }
        for (const mesh of crowd ? meshesOf(crowd.scene) : []) {
          mesh.geometry.dispose();
          for (const material of [mesh.material].flat()) disposeRegionalMaterial(material);
        }
      }
      models.clear();
    },
  };
};

interface InstanceSet {
  readonly holder: THREE.Group;
  meshes: THREE.InstancedMesh[];
  capacity: number;
  placements: readonly RegionalPlacement[];
  releaseWindows?: (() => void) | void;
}

/** Where a placement puts the point `pivot` of its archetype file. */
export const regionalPlacementMatrix = (
  { blockMeters }: Pick<RegionalHeader, 'blockMeters'>,
  { pivot }: Pick<RegionalArchetype, 'pivot'>,
  { x, y, z, turn }: RegionalPlacement,
  out: THREE.Matrix4,
): THREE.Matrix4 => {
  // Quarter turns about Y; turn 1 carries +Z to +X.
  const cos = turn === 0 ? 1 : turn === 2 ? -1 : 0;
  const sin = turn === 1 ? 1 : turn === 3 ? -1 : 0;
  const px = pivot[0] * blockMeters;
  const pz = pivot[1] * blockMeters;
  return out.set(
    cos, 0, sin, x * blockMeters - cos * px - sin * pz,
    0, 1, 0, y * 0.5 * blockMeters,
    -sin, 0, cos, z * blockMeters + sin * px - cos * pz,
    0, 0, 0, 1,
  ); // prettier-ignore
};

export const createRegionalDraw = (
  deps: RegionalDrawDeps,
  header: RegionalHeader,
  models: ReadonlyMap<number, RegionalArchetypeModel>,
) => {
  const shownTiles = new Set<RegionalTileData>();
  const sets = new Map<number, InstanceSet>();
  // Tiles bind against a root of their own, which holds the terrain arrays: on the world root the
  // atmosphere would bind them over the atlases that archetype leaves bring.
  const tiles = new THREE.Group();
  tiles.name = 'ashfoxRegionalTiles';
  deps.root.add(tiles);
  const binder = createTileBinder(deps, tiles);
  const dirty = new Set<number>();
  const placed = new THREE.Matrix4();
  const instance = new THREE.Matrix4();
  /** The level each placement was last drawn at, and where the eye stood then. */
  const drawn = new WeakMap<RegionalPlacement, number>();
  const eye = new THREE.Vector3();
  const spot = new THREE.Vector3();

  /** The level to draw a placement at; the one it holds gives way a little later. */
  const tierOf = (model: RegionalArchetypeModel, placement: RegionalPlacement): number => {
    const { x, y, z } = placement;
    const away = spot
      .set(x, y * 0.5, z)
      .multiplyScalar(header.blockMeters)
      .distanceTo(eye);
    const held = drawn.get(placement);
    let tier = 0;
    for (let level = 1; level < model.distances.length; level += 1) {
      const from = model.distances[level]! * (level === held ? 1 - model.hysteresis : 1);
      if (away >= from) tier = level;
    }
    return tier;
  };

  /** Puts each placement of an archetype on the meshes of its level. */
  const place = (archetype: number, model: RegionalArchetypeModel, set: InstanceSet): void => {
    const levels: RegionalPlacement[][] = model.distances.map(() => []);
    for (const placement of set.placements) {
      const tier = tierOf(model, placement);
      drawn.set(placement, tier);
      levels[tier]!.push(placement);
    }
    set.meshes.forEach((mesh, at) => {
      const list = levels[model.parts[at]!.tier] ?? [];
      list.forEach((placement, slot) => {
        regionalPlacementMatrix(header, header.archetypes[archetype]!, placement, placed);
        mesh.setMatrixAt(slot, instance.multiplyMatrices(placed, model.parts[at]!.matrix));
      });
      mesh.count = list.length;
      mesh.visible = list.length > 0;
      mesh.instanceMatrix.needsUpdate = true;
      mesh.computeBoundingSphere();
    });
  };

  const clearSet = (set: InstanceSet): void => {
    set.releaseWindows?.();
    deps.atmosphere()?.releaseRoot(set.holder);
    for (const mesh of set.meshes) {
      mesh.removeFromParent();
      mesh.dispose();
    }
    set.meshes = [];
    set.capacity = 0;
  };

  /** The set of an archetype with room for `count` instances; a new one starts its programs. */
  const setFor = (archetype: number, model: RegionalArchetypeModel, count: number): InstanceSet => {
    let set = sets.get(archetype);
    if (!set) {
      set = { holder: new THREE.Group(), meshes: [], capacity: 0, placements: [] };
      set.holder.name = header.archetypes[archetype]!.id;
      deps.root.add(set.holder);
      sets.set(archetype, set);
    }
    if (count <= set.capacity) return set;
    clearSet(set);
    const capacity = (set.capacity = THREE.MathUtils.ceilPowerOfTwo(count));
    set.meshes = model.parts.map((part) => {
      const mesh = new THREE.InstancedMesh(part.geometry, part.material, capacity);
      mesh.count = 0;
      mesh.visible = false;
      set!.holder.add(mesh);
      return mesh;
    });
    bindWorldRootPom(set.holder, deps.root, deps.pomOptions(), set.meshes);
    set.meshes.forEach((mesh, at) => (model.parts[at]!.material = mesh.material as THREE.Material));
    deps.bindFlora(set.holder, set.meshes);
    // Atmosphere patches the window materials after the lighting has cloned them.
    set.releaseWindows = deps.bindWindows(set.holder, set.meshes);
    lit(deps, set.holder, set.meshes);
    set.meshes.forEach((mesh, at) => (mesh.castShadow = model.parts[at]!.castShadow));
    deps.compile(set.holder);
    return set;
  };

  const rebuild = (archetype: number): void => {
    const model = models.get(archetype);
    if (!model || model.crowd) return;
    const placements: RegionalPlacement[] = [];
    for (const data of shownTiles) {
      for (const list of [data.placements, data.plants]) {
        for (const placement of list) {
          if (placement.archetype === archetype) placements.push(placement);
        }
      }
    }
    const set = setFor(archetype, model, placements.length);
    set.placements = placements;
    place(archetype, model, set);
  };

  return {
    /** The root that the tiles hang below and are bound against. */
    tiles,
    mount(data: RegionalTileData): void {
      data.root.visible = false;
      tiles.add(data.root);
      binder.bind(data.root, data.meshes);
    },
    /** Readies an archetype while its tile loads, before the frame that first shows it. */
    prepare(archetype: number): void {
      const model = models.get(archetype);
      if (model && !model.crowd) setFor(archetype, model, 1);
    },
    show(data: RegionalTileData, shown: boolean): void {
      data.root.visible = shown;
      const water = bindChunkWaterMeshes(
        data.root,
        deps.waterMeshes,
        null,
        deps.adoptWaterConfig,
        data.meshes,
      );
      if (!shown) for (const mesh of water) deps.waterMeshes.delete(mesh);
      if (shown) shownTiles.add(data);
      else shownTiles.delete(data);
      for (const { archetype } of data.placements) dirty.add(archetype);
      for (const { archetype } of data.plants) dirty.add(archetype);
    },
    release(data: RegionalTileData): void {
      deps.atmosphere()?.releaseRoot(data.root);
      data.root.removeFromParent();
      disposeGeometries(data.meshes);
    },
    /** Applies what the last swaps changed to the instances. */
    flush(): boolean {
      if (dirty.size === 0) return false;
      for (const archetype of dirty) rebuild(archetype);
      dirty.clear();
      return true;
    },
    /** Every shown tile and instance, for a new atmosphere. */
    prepareAll(): void {
      const holders = deps.root.children.filter((child) => child !== tiles);
      for (const child of [...tiles.children, ...holders]) {
        const meshes = meshesOf(child);
        if (meshes.length > 0) deps.atmosphere()?.prepareRoot(child, meshes);
      }
    },
    compileAll(): void {
      for (const { holder } of sets.values()) deps.compile(holder);
    },
    /** What is placed on the shown tiles, plants aside. */
    placements: (): readonly RegionalPlacement[] =>
      [...shownTiles].flatMap((data) => data.placements),
    /** Changes levels of detail for an eye in the frame of the root, once it moved a block. */
    look(from: THREE.Vector3): void {
      if (eye.distanceTo(from) < header.blockMeters) return;
      eye.copy(from);
      for (const [archetype, set] of sets) {
        const model = models.get(archetype)!;
        if (set.placements.some((at) => tierOf(model, at) !== drawn.get(at))) {
          place(archetype, model, set);
        }
      }
    },
    dispose(): void {
      for (const set of sets.values()) {
        clearSet(set);
        set.holder.removeFromParent();
      }
      sets.clear();
      shownTiles.clear();
      for (const material of binder.materials()) disposeRegionalMaterial(material);
    },
  };
};
