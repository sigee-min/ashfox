/**
 * What a regional world draws: one mesh set per tile with shared materials, and one instanced mesh
 * per archetype part over the placements and plants of the shown tiles. An archetype with a crowd
 * file moves, and is drawn by the actors instead. Near fragments share one mesh set by identity.
 *
 * Owner: three/core. A tile is drawn hidden or shown; which one is the stream's decision.
 */
import * as THREE from 'three';
import { disposeWorldPassMaterial } from './regionalPrograms';
import type { AshfoxManifestAsset } from './types';

import {
  checkRegionalGeometry,
  regionalTileKey,
  type RegionalArchetype,
  type RegionalClusterRun,
  type RegionalFragment,
  type RegionalHeader,
  type RegionalPlacement,
} from '../../spec/regionalIndex';
import { casterSpot, casterRanges, partitionCuts, bindCasterSlots } from './regionalCasters';
import {
  bindEmission,
  indexEmission,
  powered,
  releaseEmission,
  resolveEmission,
  updateEmission,
} from './regionalEmission';
import { RegionalPoses, regionalPoses } from './post/motion';
import { structureSpots } from './regionalCasters';
import { bindInstanceProgram, bindLeafPalette, leafPalettes } from './regionalLeaves';
import { PlacementLeaves, regionalBody } from './spatial/regional';
import { ClusterDraw, type ClusterSource, type RegionalArchetypePart } from './regionalClusters';
import { threeAdapter, type ThreeGltf } from './adapter';
import { getArrayCutout, patchArrayCutout, type ArraySurface } from './arraySurface';
import {
  createRegionalRelief,
  type RegionalRelief,
  type RegionalUniformsOf,
} from './regionalRelief';
import { RegionalLinkError } from './regionalPrograms';
import { placementPhase } from './assets';
import { isAshfoxLoopClip } from './glbPrepare';
import type { RegionalSource } from './regionalSource';
import type { RegionalTextures } from './regionalTextures';
import { RegionalSlots } from './regionalSlots';
import { regionalGeometry } from './regionalGeometry';
import type { RegionalTileData } from './regionalTile';
import type { AshfoxCrowdMeta } from './types';
import { windowRadiance, type WindowLighting } from './worldInteriorLighting';
import type { AshfoxWorldAtmosphere } from './worldTypes';
import { bindWaterMeshes } from './worldWaterMount';
import type { BindWorldPomOptions } from './worldPomTier';
import { bindWorldRootPom } from './worldWaterPom';

interface RegionalDrawDeps {
  readonly leaves?: (id: string, base?: PlacementLeaves) => PlacementLeaves | undefined;
  readonly context?: () => WebGL2RenderingContext | undefined;
  /** The world root; tiles and archetypes hang below it. */
  readonly root: THREE.Group;
  readonly waterMeshes: Set<THREE.Mesh>;
  readonly adoptWaterConfig: Parameters<typeof bindWaterMeshes>[3];
  readonly atmosphere: () => AshfoxWorldAtmosphere | undefined;
  readonly pomOptions: () => BindWorldPomOptions;
  /** Gives leaves their sway, light through them and cut-out shadows. */
  readonly bindFlora: (holder: THREE.Object3D, meshes: readonly THREE.Mesh[]) => void;
  /** What a compiled material reads, for the distances that only its program knows. */
  readonly uniformsOf: RegionalUniformsOf;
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
  disposeWorldPassMaterial(material);
};

const lit = (deps: RegionalDrawDeps, holder: THREE.Object3D, meshes: THREE.Mesh[]): void => {
  for (const mesh of meshes) mesh.castShadow = mesh.receiveShadow = true;
  deps.atmosphere()?.prepareRoot(holder, meshes);
};

/** A bound material, and the one that draws it past the reach of its relief. */
interface Bound {
  readonly near: THREE.Material;
  readonly far?: THREE.Material;
}

/** Binds relief and atmosphere to the meshes of a tile, each source material once. */
const createTileBinder = (deps: RegionalDrawDeps, relief: RegionalRelief) => {
  const bound = new Map<THREE.Material, Bound>();
  /** A mesh that writes depth, and the mesh that stands in for it from afar. */
  const bind = (holder: THREE.Object3D, meshes: readonly THREE.Mesh[]) => {
    const pairs: [THREE.Mesh, THREE.Mesh][] = [];
    for (const mesh of meshes) {
      const source = mesh.material as THREE.Material;
      let made = bound.get(source);
      if (!made) {
        const spare = relief.copy(source);
        bindWorldRootPom(holder, deps.root, deps.pomOptions(), [mesh]);
        const near = mesh.material as THREE.Material;
        made = { near };
        if (relief.writesDepth(near)) {
          mesh.material = spare;
          bindWorldRootPom(holder, deps.root, deps.pomOptions(), [mesh]);
          made = { near, far: mesh.material as THREE.Material };
          relief.drop(made.far!);
        }
        // Terrain tiles never enter a room. Keep the lookup out of both depth modes.
        for (const material of [made.near, made.far])
          if (material) material.defines = { ...material.defines, ASHFOX_TERRAIN_TILE: 1 };
        bound.set(source, made);
      }
      mesh.material = made.near;
      if (made.far) {
        const far = mesh.clone(false);
        far.material = made.far;
        far.visible = false;
        mesh.parent!.add(far);
        pairs.push([mesh, far]);
      }
    }
    lit(deps, holder, [...meshes, ...pairs.map(([, far]) => far)]);
    return pairs;
  };
  return {
    bind,
    materials: (): THREE.Material[] =>
      [...bound.values()].flatMap(({ near, far }) => (far ? [near, far] : [near])),
  };
};

export interface RegionalArchetypeModel {
  readonly design: RegionalArchetype;
  readonly fragment?: RegionalFragment;
  readonly gltf?: ThreeGltf;
  readonly leaves?: PlacementLeaves;
  readonly motion?: ReturnType<typeof propMotion>;
  readonly parts: readonly RegionalArchetypePart[];
  /** The box of the file, as the header gives it. */
  readonly bounds: THREE.Box3;
  /** The skinned scene and the baked clips of an archetype that moves; it has no parts. */
  readonly crowd?: {
    readonly scene: THREE.Object3D;
    readonly meta: AshfoxCrowdMeta;
    readonly words: Uint16Array;
  };
  /** Its own maps; the arrays of the header are everyone's. */
  readonly own: readonly THREE.Texture[];
}

export type RegionalFragmentCover = ReadonlyMap<number, readonly RegionalPlacement[]>;
/** Gives the materials of a model that samples no array the maps that the header lists. */
const dress = async (
  gltf: ThreeGltf,
  maps: NonNullable<RegionalArchetype['maps']>,
  textures: RegionalTextures,
  signal: AbortSignal,
  own: THREE.Texture[],
): Promise<void> => {
  const sets = await Promise.all(maps.map((held) => textures.maps(held, signal, own)));
  for (const mesh of meshesOf(gltf.scene)) {
    for (const material of [mesh.material].flat() as THREE.MeshStandardMaterial[]) {
      const set = sets[gltf.parser.associations.get(material)?.materials ?? -1];
      if (!set) continue;
      const { map, mr, normal } = set;
      material.map = map;
      if (material.emissive.getHex() !== 0) material.emissiveMap = map;
      if (mr) material.aoMap = material.roughnessMap = material.metalnessMap = mr;
      if (!normal) continue;
      material.normalMap = normal;
      // As the glTF loader does for a mesh without tangents.
      if (!mesh.geometry.getAttribute('tangent')) material.normalScale.y = -1;
    }
  }
};

/** The header box of an archetype, which is from its pivot, in the frame of its file. */
const boundsOf = (
  { pivot: [x, z], bounds: { min, max } }: RegionalArchetype,
  blockMeters: number,
): THREE.Box3 =>
  new THREE.Box3(
    new THREE.Vector3(x + min[0], min[1], z + min[2]),
    new THREE.Vector3(x + max[0], max[1], z + max[2]),
  ).applyMatrix4(new THREE.Matrix4().makeScale(blockMeters, blockMeters, blockMeters));

/**
 * A mesh with joints holds its vertices in their bind space. Moved once to where the joints rest,
 * it stands still like any other.
 */
const restGeometry = (mesh: THREE.SkinnedMesh): THREE.BufferGeometry => {
  const { skeleton, bindMatrix, bindMatrixInverse } = mesh;
  const still = mesh.geometry.clone();
  const { position, normal } = still.attributes;
  // The vector of four reads an interleaved attribute as well, though its type names the other.
  const { tangent, skinIndex, skinWeight } = still.attributes as Record<
    string,
    THREE.BufferAttribute
  >;
  const joints = skeleton.bones.map((bone, at) =>
    new THREE.Matrix4().multiplyMatrices(bone.matrixWorld, skeleton.boneInverses[at]!),
  );
  const points = new Float32Array(position!.count * 3);
  const normals = normal && new Float32Array(points.length);
  const tangents = tangent && new Float32Array(position!.count * 4);
  const [held, weights, spare] = [new THREE.Vector4(), new THREE.Vector4(), new THREE.Vector4()];
  const [blend, turn] = [new THREE.Matrix4(), new THREE.Matrix3()];
  const way = new THREE.Vector3();
  for (let at = 0; at < position!.count; at += 1) {
    held.fromBufferAttribute(skinIndex!, at);
    weights.fromBufferAttribute(skinWeight!, at);
    blend.elements.fill(0);
    for (let c = 0; c < 4; c += 1) {
      const weight = weights.getComponent(c);
      if (weight === 0) continue;
      joints[held.getComponent(c)]!.elements.forEach((value, e) => {
        blend.elements[e]! += weight * value;
      });
    }
    blend.premultiply(bindMatrixInverse).multiply(bindMatrix);
    way
      .fromBufferAttribute(position!, at)
      .applyMatrix4(blend)
      .toArray(points, at * 3);
    if (normals) {
      way.fromBufferAttribute(normal!, at).applyNormalMatrix(turn.getNormalMatrix(blend));
      way.toArray(normals, at * 3);
    }
    if (tangents) {
      spare.fromBufferAttribute(tangent!, at);
      way
        .set(spare.x, spare.y, spare.z)
        .transformDirection(blend)
        .toArray(tangents, at * 4);
      tangents[at * 4 + 3] = spare.w;
    }
  }
  still.setAttribute('position', new THREE.BufferAttribute(points, 3));
  if (normals) still.setAttribute('normal', new THREE.BufferAttribute(normals, 3));
  if (tangents) still.setAttribute('tangent', new THREE.BufferAttribute(tangents, 4));
  still.deleteAttribute('skinIndex');
  still.deleteAttribute('skinWeight');
  // The loader took its box from the numbers of the file.
  still.computeBoundingBox();
  still.computeBoundingSphere();
  return still;
};

/** A mesh of a model, ready to be instanced: one with joints stands at rest. */
const partOf = (mesh: THREE.Mesh): RegionalArchetypePart => {
  const material = mesh.material as THREE.Material;
  const skinned = mesh as THREE.SkinnedMesh;
  const bones = skinned.skeleton?.bones;
  const rig = bones?.some((b) => b.userData.ashfoxRole === 'structure_leaf');
  const geometry = skinned.isSkinnedMesh && !rig ? restGeometry(skinned) : mesh.geometry;
  const leaves = rig
    ? bones!.map((b) =>
        b.userData.ashfoxRole === 'structure_leaf' ? (b.userData.ashfoxId as string) : '',
      )
    : undefined;
  const matrix = rig
    ? bones![0]!.matrixWorld.clone().multiply(skinned.skeleton.boneInverses[0]!)
    : mesh.matrixWorld.clone();
  if (rig) geometry.deleteAttribute('skinWeight');
  // A pane of glass blends by its material alone and casts no shadow, whatever its node says.
  // Post effects need the same front depth on either side of the exchange.
  if (material.userData.ashfoxPane) material.depthWrite = true;
  let castShadow = !material.userData.ashfoxPane;
  const backing = material.userData.ashfoxBackingRoom !== undefined;
  for (let at: THREE.Object3D | null = mesh; at; at = at.parent) {
    if (at.userData.ashfoxCastShadow === false) castShadow = false;
  }
  // The backing represents outgoing radiance. Do not light it again as an exterior wall.
  const surface = backing
    ? new THREE.MeshBasicMaterial({
        name: material.name,
        side: material.side,
        transparent: true,
        depthWrite: false,
        vertexColors: true,
        // Composite with the pane in the continuation pass, outside the water snapshot.
        userData: { ashfoxBackingRoom: material.userData.ashfoxBackingRoom },
      })
    : material;
  return { backing, castShadow, geometry, material: surface, matrix, leaves };
};

const driven = new WeakMap<THREE.Object3D, number>();

/** One native mixer per model. The pose is consumed immediately, never cloned per placement. */
function propMotion({ scene, animations, parser }: ThreeGltf) {
  if (animations.length !== 1) return;
  const [clip] = animations;
  if (!clip || !clip.duration) return;
  const source = parser.json.animations[0] as {
    channels: { target: { node: number } }[];
  };
  const targets = new Set(source.channels.map((c) => c.target.node));
  const mixer = new THREE.AnimationMixer(scene);
  const action = mixer.clipAction(clip).play();
  const loop = isAshfoxLoopClip(clip);
  const duration = Number(clip.userData.ashfoxDurationSeconds ?? clip.duration);
  return {
    driver(bone: THREE.Object3D) {
      for (let node: THREE.Object3D | null = bone; node; node = node.parent) {
        if (targets.has(parser.associations.get(node)?.nodes ?? -1)) return node;
      }
      return null;
    },
    pose(spot: THREE.Matrix4, time: number) {
      const phase = placementPhase(spot);
      action.time = loop ? (time + duration * phase) % duration : Math.min(time, clip.duration);
      mixer.update(0);
      scene.updateMatrixWorld(true);
    },
  };
}

/** Ashfox skinning is rigid. Partition the index once, sharing the baked vertex attributes. */
function jointParts(
  mesh: THREE.SkinnedMesh,
  part: RegionalArchetypePart,
  motion: NonNullable<ReturnType<typeof propMotion>>,
): RegionalArchetypePart[] {
  const { index, attributes } = mesh.geometry;
  const drivers = mesh.skeleton.bones.map(motion.driver);
  const groups = new Map<THREE.Object3D | null, number[]>();
  const count = index?.count ?? attributes.position!.count;
  for (let i = 0; i < count; i++) {
    const vertex = index ? index.getX(i) : i;
    const driver = drivers[attributes.skinIndex!.getX(vertex)]!;
    let indices = groups.get(driver);
    if (!indices) groups.set(driver, (indices = []));
    indices.push(i);
  }
  return partition(part, groups);
}

function subset(part: RegionalArchetypePart, indices: number[]) {
  const geometry =
    indices.length === (part.geometry.index?.count ?? part.geometry.getAttribute('position').count)
      ? part.geometry
      : new THREE.BufferGeometry();
  let cuts = part.cuts;
  if (geometry !== part.geometry) {
    for (const [name, attr] of Object.entries(part.geometry.attributes))
      geometry.setAttribute(name, attr);
    cuts = partitionCuts(cuts, indices);
    if (part.geometry.index) {
      for (let i = 0; i < indices.length; i++) indices[i] = part.geometry.index.getX(indices[i]!);
    }
    geometry.setIndex(indices);
    geometry.boundingBox = part.geometry.boundingBox;
    geometry.boundingSphere = part.geometry.boundingSphere;
  }
  return { geometry, cuts };
}

// Each flame in a rigid part can switch off independently, including in depth passes.
function emissionParts(part: RegionalArchetypePart): RegionalArchetypePart[] {
  const only = part.material.userData.ashfoxEmissionOnly;
  const emitter = part.geometry.getAttribute('ashfoxEmitter');
  if (!only || !emitter) return [part];
  const index = part.geometry.index!;
  const groups = new Map<number, number[]>();
  for (let i = 0; i < index.count; i += 3) {
    const slot = emitter.getX(index.getX(i));
    let group = groups.get(slot);
    if (!group) groups.set(slot, (group = []));
    group.push(i, i + 1, i + 2);
  }
  return [...groups].map(([slot, indices]) => ({
    ...part,
    ...subset(part, indices),
    emissionTarget: slot ? slot - 1 : undefined,
  }));
}

function partition(part: RegionalArchetypePart, groups: Map<THREE.Object3D | null, number[]>) {
  return [...groups].map(([driver, indices]) => {
    const { geometry, cuts } = subset(part, indices);
    if (!driver) return { ...part, geometry, cuts };
    const local = driver.matrixWorld.clone().invert().multiply(part.matrix);
    return { ...part, geometry, cuts, joint: { driver, local } };
  });
}

/** The published runs use glTF node indices. One mesh node can hold several primitives. */
function publishedParts(gltf: ThreeGltf, runs: readonly RegionalClusterRun[]) {
  const nodes = new Map<number, THREE.Object3D>();
  const { associations } = gltf.parser;
  gltf.scene.traverse((obj) => {
    const id = associations.get(obj)?.nodes;
    if (id !== undefined) nodes.set(id, obj);
  });
  return (mesh: THREE.Mesh, part: RegionalArchetypePart) => {
    const ref = associations.get(mesh) as { nodes?: number; primitives?: number } | undefined;
    const node = ref?.nodes ?? associations.get(mesh.parent!)?.nodes;
    const index = part.geometry.index!;
    const groups = new Map<THREE.Object3D | null, number[]>();
    let next = 0;
    for (const run of runs) {
      if (run.node !== node || run.primitive !== ref?.primitives) continue;
      const driver = run.driver === undefined ? null : nodes.get(run.driver);
      if (driver === undefined || run.first !== next)
        throw new Error('Invalid prop driver or index range');
      const indices = groups.get(driver) ?? [];
      next += run.count;
      for (let i = run.first; i < next; i++) indices.push(i);
      groups.set(driver, indices);
    }
    if (next !== index.count) throw new Error('Incomplete prop index ranges');
    return partition(part, groups);
  };
}

function bindDrivers(
  parts: RegionalArchetypePart[],
  gltf: ThreeGltf,
  archetype: RegionalArchetype,
  fragment?: string,
) {
  for (const part of parts) {
    if (!part.joint) continue;
    const node = gltf.parser.associations.get(part.joint.driver)?.nodes;
    const target = archetype.targets?.findIndex(
      (t) => t.fragment === fragment && t.joints.includes(node!),
    );
    if (target !== undefined && target >= 0) driven.set(part.joint.driver, target);
  }
}
function retainMovingJoints(part: RegionalArchetypePart) {
  // Only moving joints survive. The voxel pages own fixed walls and their trim.
  const joints = part.geometry.getAttribute('skinIndex'),
    index = part.geometry.index!;
  if (!part.leaves || !joints) return false;
  const elements: number[] = [];
  for (let i = 0; i < index.count; i++)
    if (part.leaves[joints.getX(index.getX(i))]) elements.push(i);
  if (!elements.length) return false;
  Object.assign(part, subset(part, elements));
  return true;
}
// Bind once per part, in metres about the centre of the cell. The state and
// all index ranges come from the same definition as the collision boxes.
function heldBlockParts(
  asset: AshfoxManifestAsset,
  part: RegionalArchetypePart,
  mesh: number,
  primitive: number,
) {
  const { block, states } = asset;
  if (!block) return [part];
  const groups = new Map<number, number[]>();
  for (const [m, p, start, count, id] of block.runs) {
    if (mesh !== m || primitive !== p) continue;
    let indices = groups.get(id);
    if (!indices) groups.set(id, (indices = []));
    for (let i = start; i < start + count; i++) indices.push(i);
  }
  return [...groups].flatMap(([id, indices]) => {
    const sub = { ...part, ...subset(part, indices) };
    if (!id) return emissionParts(sub);
    const motion = states!.parts[id - 1]!.motion;
    const frame = new THREE.Matrix4()
      .makeScale(1 / 16, 1 / 16, 1 / 16)
      .multiply(new THREE.Matrix4().makeTranslation(-8, 0, -8))
      .multiply(new THREE.Matrix4().fromArray(block.frames[id - 1]!));
    const local = frame.clone().invert().multiply(part.matrix);
    const axis = new THREE.Vector3().setComponent('xyz'.indexOf(motion.slice(-1)), 1);
    const held: THREE.Matrix4[] = [];
    for (const { code, values } of states!.poses) {
      const value = values[id - 1]!;
      const delta = motion.startsWith('slide')
        ? new THREE.Matrix4().makeTranslation(axis.clone().multiplyScalar(value / 16))
        : new THREE.Matrix4().makeRotationAxis(axis, (value * Math.PI) / 180);
      held[code] = frame.clone().multiply(delta).multiply(local);
    }
    return emissionParts({ ...sub, held });
  });
}

async function exteriorParts(
  gltf: ThreeGltf,
  textures: RegionalTextures,
  archetype: RegionalArchetype,
  fragment: RegionalFragment | undefined,
  signal: AbortSignal,
  asset?: AshfoxManifestAsset,
) {
  const inside = !!fragment?.id.startsWith('interior/');
  const batch = !fragment || fragment.id.startsWith('distant/') ? archetype.batch : undefined;
  const motion = propMotion(gltf);
  const voxel = !!archetype.voxels && !fragment?.id.startsWith('distant/');

  const split = motion && batch && publishedParts(gltf, batch.runs);
  const surfaces = await Promise.all(
    (batch?.surfaces ?? []).map(async (layer) => ({
      layer,
      page: await textures.page(layer.page, layer.layer, signal),
    })),
  );
  const parts = meshesOf(gltf.scene).flatMap((mesh) => {
    const part = partOf(mesh);
    const ref = gltf.parser.associations.get(mesh) as {
      meshes: number;
      primitives: number;
    };
    part.cuts = casterRanges(
      archetype.targets,
      inside,
      ref.meshes,
      ref.primitives,
      'exclude',
      fragment?.id,
    );
    indexEmission(
      part.geometry,
      casterRanges(archetype.targets, inside, ref.meshes, ref.primitives, 'faces', fragment?.id),
    );
    if (surfaces.length) {
      const material = gltf.parser.associations.get(part.material)?.materials;
      if (material === undefined || !surfaces[material])
        throw new Error('Regional prop material has no surface');
      part.surface = surfaces[material];
    }
    if (voxel && !part.backing && !retainMovingJoints(part)) return [];
    if (part.leaves) return [part];
    if (asset?.block) return heldBlockParts(asset, part, ref.meshes, ref.primitives);
    if (split) return split(mesh, part);
    const skin = mesh as THREE.SkinnedMesh;
    const rigid = motion && skin.isSkinnedMesh ? jointParts(skin, part, motion) : [part];
    return rigid.flatMap(emissionParts);
  });
  bindDrivers(parts, gltf, archetype, fragment?.id);
  return { parts, motion };
}

/** The parts of an archetype, or the scene and clips of one that moves. */
const readModel = async (
  source: RegionalSource,
  textures: RegionalTextures,
  loader: ReturnType<typeof regionalGeometry>,
  archetype: RegionalArchetype,
  signal: AbortSignal,
  fragment: RegionalFragment | undefined,
  own: THREE.Texture[],
  asset?: AshfoxManifestAsset,
): Promise<Pick<RegionalArchetypeModel, 'parts' | 'crowd' | 'motion' | 'gltf'>> => {
  const inside = !!fragment?.id.startsWith('interior/');
  const files = fragment
    ? [{ ...fragment.file, layers: fragment.layers }]
    : regionalModelFiles(archetype);
  const [model, meta, words] = await Promise.all(
    files.map(async (file) => {
      if (!file) return;
      const [bytes] = await Promise.all([
        source.file(file, signal),
        textures.layers('archetype', file.layers ?? [], signal),
      ]);
      if (bytes.length !== file.bytes) throw new Error('Regional file length mismatch');
      return bytes;
    }),
  );
  if (!model) throw new Error(archetype.id + ' has no geometry');
  signal.throwIfAborted();
  const { gltf } = await loader.read(model, signal);
  try {
    signal.throwIfAborted();
    checkRegionalGeometry(archetype, inside, gltf.parser.json, fragment?.id);
    if (!inside && archetype.maps) await dress(gltf, archetype.maps, textures, signal, own);
    if (!meta || !words) {
      return {
        ...(await exteriorParts(gltf, textures, archetype, fragment, signal, asset)),
        gltf: fragment?.trim !== undefined ? gltf : undefined,
      };
    }
    const crowd = {
      scene: gltf.scene,
      meta: {
        ...JSON.parse(new TextDecoder().decode(meta)),
        texture: 'bat.bin',
      },
      words: new Uint16Array(words.slice().buffer),
    };
    return { parts: [], crowd };
  } catch (error) {
    for (const mesh of meshesOf(gltf.scene)) {
      mesh.geometry.dispose();
      for (const material of [mesh.material].flat()) material.dispose();
    }
    throw error;
  }
};

/** One texture at a turn, before the tile that needs them shows: not all at the first draw. */
const uploadInTurns = async (
  { parts, crowd }: Pick<RegionalArchetypeModel, 'parts' | 'crowd'>,
  signal: AbortSignal,
  upload: (texture: THREE.Texture, signal: AbortSignal) => void | Promise<void>,
): Promise<void> => {
  const made = crowd ? meshesOf(crowd.scene).flatMap((mesh) => mesh.material) : [];
  const held = [...parts.map((part) => part.material), ...made].flatMap(texturesOf);
  for (const { surface } of parts)
    if (surface) held.push(surface.page.base, surface.page.mr, surface.page.normal);
  for (const texture of new Set(held)) {
    signal.throwIfAborted();
    await upload(texture, signal);
  }
};

/** Model maps belong to the load, even when several material slots sample one map. */
const releaseModel = (model: RegionalArchetypeModel, textures: RegionalTextures): void => {
  for (const { geometry, material, far } of model.parts) {
    geometry.dispose();
    far?.dispose();
    material.dispose();
  }
  for (const mesh of model.crowd ? meshesOf(model.crowd.scene) : []) {
    mesh.geometry.dispose();
    for (const material of [mesh.material].flat()) material.dispose();
  }
  textures.release(model.own);
};

const regionalModelFiles = (design: RegionalArchetype) =>
  ['exterior.glb', 'bat.json', 'bat.bin'].map((role) => design.files.find((f) => f.role === role));
async function modelLeaves(
  source: RegionalSource,
  key: number,
  archetype: RegionalArchetype,
  scope: AbortSignal,
) {
  if (!archetype.leaves?.length) return;
  return new PlacementLeaves(
    archetype,
    await regionalBody(source, key, scope),
    source.index.header.blockMeters,
  );
}

function regionalModelIdentity(design: RegionalArchetype, fragment?: RegionalFragment) {
  const bytes =
    fragment?.file.bytes ?? regionalModelFiles(design).reduce((n, f) => n + (f?.bytes ?? 0), 0);
  const id = JSON.stringify([
    'model',
    design.id,
    fragment?.id,
    fragment?.file.sha256 ?? design.files[0]!.sha256,
  ]);
  return { id, bytes };
}
function regionalModelFailure(
  design: RegionalArchetype,
  outside: boolean,
  error: unknown,
  report: (design: RegionalArchetype, error: unknown) => void,
) {
  if (outside && !design.interior) report(design, error);
  if (outside && error instanceof RegionalLinkError) throw error;
  return error instanceof RegionalLinkError ? error : String(error);
}

function regionalFragmentKeys() {
  const indices = new WeakMap<RegionalFragment, number>();
  let next = -1;
  return (f: RegionalFragment) => {
    if (!indices.has(f)) indices.set(f, next--);
    return indices.get(f)!;
  };
}
/** A model is held by every tile, room or flight that references it. */
export const createRegionalModels = (
  source: RegionalSource,
  textures: RegionalTextures,
  onError: (archetype: RegionalArchetype, error: unknown) => void,
  signal: AbortSignal,
  upload: (texture: THREE.Texture, signal: AbortSignal) => void | Promise<void>,
  /** Readies a model before anything can stand it; it arrives once that resolves. */
  arrive: (
    key: number,
    model: RegionalArchetypeModel,
    current: () => boolean,
  ) => Promise<void> | undefined,
  retire: (key: number, release: () => void) => void = (_, release) => release(),
  blocks?: readonly AshfoxManifestAsset[],
) => {
  const loader = regionalGeometry(source.index.header.arrays);
  const models = new Map<number, RegionalArchetypeModel>();
  /** Why a key has no model. */
  const errors = new Map<number, string | RegionalLinkError>();
  const rooms = new Map<number, AbortController>();
  const fragmentKey = regionalFragmentKeys();

  const { blockMeters } = source.index.header;
  const read = async (
    key: number,
    scope: AbortSignal,
    files: RegionalSource,
    archetype: RegionalArchetype,
    fragment?: RegionalFragment,
  ) => {
    const current = () => !scope.aborted;
    const own: THREE.Texture[] = [];
    let model: RegionalArchetypeModel | undefined;
    try {
      const parts = await readModel(
        files,
        textures,
        loader,
        archetype,
        scope,
        fragment,
        own,
        blocks?.find((a) => a.id === archetype.id),
      );
      const leaves =
        key < 0
          ? models.get(files.index.header.archetypes.indexOf(archetype))?.leaves
          : await modelLeaves(files, key, archetype, scope);
      model = {
        ...parts,
        design: archetype,
        fragment,
        leaves,
        own,
        bounds: boundsOf(archetype, fragment ? 1 : blockMeters),
      };
      await uploadInTurns(model, scope, upload);
      scope.throwIfAborted();
      await arrive(key, model, current);
      scope.throwIfAborted();
      const ready = model;
      models.set(key, ready);
      scope.addEventListener(
        'abort',
        () => {
          models.delete(key);
          retire(key, () => releaseModel(ready, textures));
        },
        { once: true },
      );
    } catch (error) {
      if (model) releaseModel(model, textures);
      else textures.release(own);
      throw error;
    }
  };
  const load = async (
    key: number,
    user: AbortSignal,
    outside: boolean,
    files = source,
    near?: RegionalFragment,
  ): Promise<number> => {
    const pin = AbortSignal.any([signal, user]);
    const design = files.index.header.archetypes[key]!;
    const fragment = near ?? design.fragments?.distant[0];
    if (near) key = fragmentKey(near);
    const { id, bytes } = regionalModelIdentity(design, fragment);
    try {
      await source.residency.acquire(
        id,
        bytes,
        pin,
        (scope) => read(key, scope, files, design, fragment),
        true,
      );
      errors.delete(key);
    } catch (error) {
      if (near) throw error;
      if (pin.aborted) return key;
      errors.set(key, regionalModelFailure(design, outside, error, onError));
    }
    return key;
  };
  return {
    models,
    errors,
    fragment: (at: number, fragment: RegionalFragment, scope: AbortSignal) =>
      load(at, scope, true, source, fragment),
    loadInside(key: number) {
      const room = rooms.get(key) ?? new AbortController();
      rooms.set(key, room);
      return load(key, room.signal, false).then(() => {});
    },
    load: (key: number, user = signal, files = source) =>
      load(key, user, true, files).then(() => {}),
    drop(key: number) {
      rooms.get(key)?.abort();
      rooms.delete(key);
      errors.delete(key);
      return !models.has(key);
    },
    dispose() {
      for (const room of rooms.values()) room.abort();
      rooms.clear();
      loader.dispose();
    },
  };
};

const lightBacking = (
  mesh: THREE.InstancedMesh,
  design: RegionalArchetype,
  closed: readonly RegionalPlacement[],
  scale: number,
  lighting: WindowLighting,
  leaves: RegionalDrawDeps['leaves'],
  base?: PlacementLeaves,
  slot?: number,
) => {
  const id = (mesh.material as THREE.Material).userData.ashfoxBackingRoom;
  const room = design.interior?.rooms.find((r) => r.id.split('/').pop() === id);
  if (!room || !closed.length) return;
  const index = design.interior!.rooms.indexOf(room);
  const rest = base?.interior?.rooms[index] ?? room;
  const radiance = windowRadiance(design, rest, scale, lighting);
  const color = mesh.geometry.getAttribute('color') as THREE.InstancedBufferAttribute;
  const write = ({ id, turn }: RegionalPlacement, i: number) => {
    const posed = leaves?.(id, base)?.interior?.rooms[index];
    const sample =
      posed && posed !== rest ? windowRadiance(design, posed, scale, lighting) : radiance;
    const { r, g, b } = sample(id, turn);
    color.setXYZ(i, r, g, b);
  };
  if (slot === undefined) closed.forEach(write);
  else {
    write(closed[slot]!, slot);
    color.addUpdateRange(slot * color.itemSize, color.itemSize);
  }
  color.needsUpdate = true;
};

interface InstanceSet {
  readonly holder: THREE.Group;
  meshes: THREE.InstancedMesh[];
  /** The stand-in of each mesh whose part has relief, in the same order. */
  far: (THREE.InstancedMesh | undefined)[];
  capacity: number;
  /** Where each instance stands, from the world root. */
  spots: readonly THREE.Matrix4[];
  /** The spots of `spots` whose room does not stand: there the backings show. */
  closed: readonly THREE.Matrix4[];
  closedPlacements: readonly RegionalPlacement[];
}

/** Where a placement puts the point `pivot` of its archetype file. */
export const regionalPlacementMatrix = (
  { blockMeters }: Pick<RegionalHeader, 'blockMeters'>,
  { pivot, fragments }: Pick<RegionalArchetype, 'pivot' | 'fragments'>,
  { x, y, z, turn }: RegionalPlacement,
  out: THREE.Matrix4,
): THREE.Matrix4 => {
  // Quarter turns about Y; turn 1 carries +Z to +X.
  const unit = fragments ? blockMeters : 1;
  const cos = turn === 0 ? 1 : turn === 2 ? -1 : 0;
  const sin = turn === 1 ? 1 : turn === 3 ? -1 : 0;
  const px = pivot[0] * blockMeters;
  const pz = pivot[1] * blockMeters;
  return out.set(
    cos * unit, 0, sin * unit, x * blockMeters - cos * px - sin * pz,
    0, unit, 0, y * 0.5 * blockMeters,
    -sin * unit, 0, cos * unit, z * blockMeters + sin * px - cos * pz,
    0, 0, 0, 1,
  ); // prettier-ignore
};

/** The depth and distance materials of the see-through array materials. */
const createCutShadows = () => {
  const made = new Map<string, [THREE.MeshDepthMaterial, THREE.MeshDistanceMaterial]>();
  const cutOut = (material: THREE.Material, cut: ArraySurface): void =>
    threeAdapter().materialHooks.install(material, {
      cacheKey: () => 'ashfox_array_cutout',
      compile: (shader) => patchArrayCutout(shader, cut),
    });
  return {
    /** Lets light through a mesh where its array layer does; flora brings its own swaying depth. */
    cut(mesh: THREE.Mesh): void {
      const material = mesh.material as THREE.Material;
      const cut = getArrayCutout(material);
      if (!cut) return;
      const { alphaTest, side } = material;
      const key = `${cut.base.uuid}|${alphaTest}|${side}`;
      let pair = made.get(key);
      if (!pair) {
        pair = [
          new THREE.MeshDepthMaterial({ alphaTest, side }),
          new THREE.MeshDistanceMaterial({ alphaTest, side }),
        ];
        for (const shadow of pair) cutOut(shadow, cut);
        made.set(key, pair);
      }
      mesh.customDepthMaterial ??= pair[0];
      mesh.customDistanceMaterial = pair[1];
    },
    dispose(): void {
      for (const material of [...made.values()].flat()) material.dispose();
    },
  };
};

interface PlacementPage {
  active: number;
  slots: Map<THREE.Matrix4, PlacementSlot>;
  draws: ClusterDraw[];
}

interface PlacementSlot {
  page: PlacementPage;
  free: Set<PlacementSlot>;
  spot: THREE.Matrix4;
  draws: ClusterDraw[];
}

// The native sphere expands by the largest axis of a quantized tile. Intersect
// its box in local space with the actual camera of each draw, including jitter.
class RegionalVisibility {
  private readonly matrix = new THREE.Matrix4();
  private readonly pose = new THREE.Matrix4();
  private readonly box = new THREE.Box3();
  private readonly frustum = new THREE.Frustum();
  private readonly empty = { start: 0, count: 0 };

  private select(camera: THREE.Camera, mesh: THREE.Mesh) {
    this.matrix
      .multiplyMatrices(camera.projectionMatrix, camera.matrixWorldInverse)
      .multiply(mesh.matrixWorld);
    this.frustum.setFromProjectionMatrix(
      this.matrix,
      camera.coordinateSystem,
      camera.reversedDepth,
    );
  }

  // Never renumber placements. Emission, point light exclusions and motion
  // refer to their original slots, so only a wholly invisible suffix can go.
  private prefix(mesh: THREE.InstancedMesh, bounds: THREE.Box3) {
    let end = mesh.count;
    const palette = leafPalettes.get(mesh);
    while (end) {
      mesh.getMatrixAt(end - 1, this.pose);
      if (
        this.frustum.intersectsBox(
          palette?.bounds(end - 1) ?? this.box.copy(bounds).applyMatrix4(this.pose),
        )
      )
        break;
      end--;
    }
    return end;
  }

  bind(mesh: THREE.Mesh, instances = 1, part?: RegionalArchetypePart) {
    const indices = mesh.geometry.index?.count ?? 0;
    // At 0.17 µs per test and 0.87 ns per clipped triangle, a 3.8% hit rate
    // needs about 5,120 triangles. Rebind only when the live batch crosses it.
    const minimum = 3 * 5120;
    const active = indices * instances >= minimum;
    const bound = mesh instanceof THREE.InstancedMesh && indices * mesh.count >= minimum;
    if (active === bound) return;
    const material = mesh.material as THREE.Material;
    if (
      part?.joint ||
      material.transparent ||
      material.userData.ashfoxFlora ||
      material.name === 'world_water'
    )
      return;
    if (!active) {
      mesh.onBeforeRender = THREE.Mesh.prototype.onBeforeRender;
      mesh.onAfterRender = THREE.Mesh.prototype.onAfterRender;
      if (!part?.cuts) {
        mesh.onBeforeShadow = THREE.Mesh.prototype.onBeforeShadow;
        mesh.onAfterShadow = THREE.Mesh.prototype.onAfterShadow;
      }
      return;
    }
    const geometry = mesh.geometry;
    if (!geometry.boundingBox) geometry.computeBoundingBox();
    const bounds = geometry.boundingBox;
    if (!bounds || bounds.isEmpty()) return;
    let saved: typeof geometry.drawRange | undefined;
    let count: number | undefined;
    const before = (camera: THREE.Camera) => {
      this.select(camera, mesh);
      if (mesh instanceof THREE.InstancedMesh) {
        count = mesh.count;
        mesh.count = this.prefix(mesh, bounds);
      } else if (!this.frustum.intersectsBox(bounds)) {
        saved = geometry.drawRange;
        geometry.drawRange = this.empty;
      }
    };
    const after = () => {
      if (saved) geometry.drawRange = saved;
      if (count !== undefined && mesh instanceof THREE.InstancedMesh) mesh.count = count;
      saved = count = undefined;
    };
    mesh.onBeforeRender = (_r, _s, camera) => before(camera);
    mesh.onAfterRender = after;
    // Placement-qualified caster runs own their slot and element selection.
    if (part?.cuts) return;
    mesh.onBeforeShadow = (_r, _o, _c, shadow) => before(shadow);
    mesh.onAfterShadow = after;
  }
}

function bindPart(mesh: THREE.InstancedMesh, part: RegionalArchetypePart) {
  if (part.leaves) bindLeafPalette(mesh, part.leaves, structureSpots, part.matrix);
  else if (getArrayCutout(mesh.material as THREE.Material)) bindInstanceProgram(mesh);
  mesh.castShadow = part.castShadow;
  if (!part.castShadow) mesh.userData.ashfoxCastShadow = false;
}

class RegionalDraw {
  private readonly visibility = new RegionalVisibility();
  readonly slots: RegionalSlots;
  private readonly shownTiles = new Map<string, RegionalTileData>();
  /** Water the damp ground follows: banks are of block columns, which only a finest tile has. */
  readonly banks = new Set<THREE.Mesh>();
  /** Set by a swap: the closing walls of the shown tiles may stand elsewhere now. */
  private moved = false;
  private readonly sets = new Map<number, InstanceSet>();
  private readonly additions = new Set<RegionalPlacement>();
  private readonly removals = new Set<RegionalPlacement>();
  private readonly poses = new Map<RegionalPlacement, PlacementSlot>();
  private readonly vacant = new Map<string, Set<PlacementSlot>>();
  private readonly clusters: ClusterDraw[] = [];
  private readonly relief: RegionalRelief;
  private readonly binder: ReturnType<typeof createTileBinder>;
  private readonly shadows = createCutShadows();
  private readonly pairsOf = new WeakMap<RegionalTileData, [THREE.Mesh, THREE.Mesh][]>();
  /** Whether each instance was last drawn with depth written. */
  private readonly reached = new WeakMap<THREE.Matrix4, boolean>();
  /** What stands inside the buildings, by model key. */
  private furnished: ReadonlyMap<number, readonly number[]> = new Map();
  /** The placements whose interior stands. */
  private standing: ReadonlySet<string> = new Set();
  private opacity: ReadonlyMap<string, number> = new Map();
  private readonly box = new THREE.Box3();
  private readonly worldPlaced = new THREE.Matrix4();
  private windows?: WindowLighting;
  private readonly dirty = new Set<number>();
  private fragments: RegionalFragmentCover = new Map();
  private readonly near = new Set<string>();
  private readonly structures = new WeakMap<RegionalArchetype, THREE.Group>();
  publishFragments(next: RegionalFragmentCover) {
    this.near.clear();
    for (const [key, rows] of next) {
      this.dirty.add(key);
      for (const row of rows) {
        this.near.add(row.id);
        this.dirty.add(row.archetype);
      }
    }
    for (const rows of this.fragments.values())
      for (const row of rows) this.dirty.add(row.archetype);
    this.fragments = next;
    this.moved = true;
  }
  private readonly instance = new THREE.Matrix4();

  constructor(
    private readonly deps: RegionalDrawDeps,
    private readonly header: RegionalHeader,
    private readonly models: ReadonlyMap<number, RegionalArchetypeModel>,
  ) {
    this.slots = new RegionalSlots(() => deps.context?.());
    this.relief = createRegionalRelief(deps.uniformsOf);
    this.binder = createTileBinder(deps, this.relief);
  }

  mount(data: RegionalTileData): void {
    this.stage(data);
    this.slots.mount(data);
  }

  stage(data: RegionalTileData) {
    data.root.visible = false;
    this.deps.root.add(data.root);
    this.pairsOf.set(data, this.binder.bind(data.root, data.meshes));
    for (const mesh of data.root.children)
      if (mesh instanceof THREE.Mesh) this.visibility.bind(mesh);
    this.deps.compile(data.root);
  }

  /** Readies an archetype as its model arrives, before the frame that first shows it. */
  async prepare(
    key: number,
    model: RegionalArchetypeModel,
    current: () => boolean,
    linked: (current: () => boolean) => Promise<void> | undefined,
  ): Promise<void> {
    if (model.crowd || model.design.batch) return;
    const set = this.setFor(key, model, 1);
    let ready = false;
    try {
      this.deps.compile(set.holder);
      await linked(current);
      ready = current();
    } finally {
      if (!ready && this.sets.get(key) === set) this.forget(key);
    }
  }

  show(data: RegionalTileData, shown: boolean): void {
    data.root.visible = shown;
    const water = bindWaterMeshes(
      data.root,
      this.deps.waterMeshes,
      null,
      this.deps.adoptWaterConfig,
      data.meshes,
    );
    if (!shown) for (const mesh of water) this.deps.waterMeshes.delete(mesh);
    for (const mesh of data.tile.level ? [] : water) this.banks[shown ? 'add' : 'delete'](mesh);
    const { level, x, z } = data.tile;
    const key = regionalTileKey(level, x, z);
    if (shown) this.shownTiles.set(key, data);
    else this.shownTiles.delete(key);
    this.moved = true;
    this.changeSpots(data.placements, shown);
    this.changeSpots(data.plants, shown);
  }

  private changeSpots(list: readonly RegionalPlacement[], shown: boolean) {
    const include = shown ? this.additions : this.removals;
    const exclude = shown ? this.removals : this.additions;
    for (const p of list) if (!exclude.delete(p)) include.add(p);
  }

  detach(data: RegionalTileData) {
    this.deps.atmosphere()?.releaseRoot(data.root);
    data.root.removeFromParent();
  }

  release(data: RegionalTileData) {
    this.detach(data);
    this.slots.retire(data);
  }

  /** Applies what the last swaps changed to the walls and instances; answers if any was made. */
  flush(): boolean {
    this.slots.collect();
    if (!this.moved) return false;
    this.moved = false;
    this.updateClusters();
    for (const archetype of this.dirty) this.rebuild(archetype);
    this.dirty.clear();
    return true;
  }

  /** Every shown tile and instance, for a new atmosphere. */
  prepareAll(): void {
    for (const child of this.deps.root.children) {
      const meshes = meshesOf(child);
      if (meshes.length > 0) this.deps.atmosphere()?.prepareRoot(child, meshes);
    }
  }

  /** What is placed on the shown tiles, plants aside. */
  placements(): readonly RegionalPlacement[] {
    return [...this.shownTiles.values()].flatMap((data) => data.placements);
  }

  /** Update only the moving instances. The far bucket always holds the rest pose. */
  animate(time: number | null, eye: THREE.Vector3): void {
    for (const cluster of this.clusters) cluster.animate(time, eye);
    for (const [key, set] of this.sets) {
      const model = this.models.get(key);
      if (!model?.motion || !set.spots.length) continue;
      this.animateSet(model, model.motion, set, time, eye);
    }
  }

  private animateSet(
    model: RegionalArchetypeModel,
    motion: NonNullable<RegionalArchetypeModel['motion']>,
    set: InstanceSet,
    time: number | null,
    eye: THREE.Vector3,
  ): void {
    let near = 0;
    for (const [slot, spot] of set.spots.entries()) {
      const reached = this.reached.get(spot);
      const live =
        time !== null && this.box.copy(model.bounds).applyMatrix4(spot).distanceToPoint(eye) <= 32;
      let posed = false;
      for (const [i, part] of model.parts.entries()) {
        if (!part.joint || !powered(spot, part.emissionTarget) || (set.far[i] && !reached))
          continue;
        const { driver, local } = part.joint;
        const moving = live && powered(spot, driven.get(driver));
        if (moving && !posed) {
          motion.pose(spot, time);
          posed = true;
        }
        if (moving) this.instance.multiplyMatrices(spot, driver.matrixWorld).multiply(local);
        else this.instance.multiplyMatrices(spot, part.matrix);
        const mesh = set.meshes[i]!;
        const index = set.far[i] ? near : slot;
        regionalPoses.get(mesh)!.update(index, moving);
        mesh.setMatrixAt(index, this.instance);
      }
      if (reached) near++;
    }
    set.meshes.forEach((mesh, i) => {
      if (!model.parts[i]!.joint) return;
      mesh.instanceMatrix.needsUpdate = true;
      mesh.computeBoundingSphere();
    });
  }

  /** The approach to a closed door can switch relief before the interior arrives.
   * Compile the other material on the occupied mesh, without submitting its empty twin. */
  withDoorRelief(occupied: THREE.Object3D, prepare: (doors: THREE.Group) => void): void {
    const active = new Set(occupied.children);
    const doors = new THREE.Group();
    const saved = new Map<THREE.InstancedMesh, THREE.Material | THREE.Material[]>();
    try {
      for (const set of this.sets.values()) {
        if (!set.closedPlacements.length) continue;
        set.far.forEach((far, i) => {
          const near = set.meshes[i]!;
          if (!far || active.has(near) === active.has(far)) return;
          const [mesh, other] = active.has(near) ? [near, far] : [far, near];
          saved.set(mesh, mesh.material);
          mesh.material = other.material;
          doors.children.push(mesh);
        });
      }
      if (doors.children.length) prepare(doors);
    } finally {
      for (const [mesh, material] of saved) mesh.material = material;
    }
  }

  /** Writes depth only for what relief can show on, seen from an eye in world space. */
  reach(from: THREE.Vector3): void {
    this.relief.look(from);
    for (const cluster of this.clusters) cluster.reach(this.relief, this.deps.root.matrixWorld);
    for (const data of this.shownTiles.values()) {
      for (const [near, far] of this.pairsOf.get(data) ?? []) {
        near.updateWorldMatrix(true, false);
        near.geometry.boundingBox ?? near.geometry.computeBoundingBox();
        this.box.copy(near.geometry.boundingBox!).applyMatrix4(near.matrixWorld);
        near.visible = this.relief.near(this.box);
        far.visible = !near.visible;
      }
    }
    for (const [key, set] of this.sets) {
      const model = this.models.get(key)!;
      const moved =
        set.far.some((mesh) => mesh !== undefined) &&
        set.spots.some((at) => this.reaches(model, at) !== this.reached.get(at));
      if (moved) this.place(model, set);
    }
  }

  /**
   * Stands what is inside buildings, in place of what stood there before; in the same call the
   * buildings of `standing` lose their window backings and the others have them.
   */
  furnish(spots: ReadonlyMap<number, readonly number[]>, standing: ReadonlySet<string>): void {
    const keys = new Set([...this.furnished.keys(), ...spots.keys()]);
    // An empty room can have windows without a shell or a prop model.
    for (const data of this.shownTiles.values()) {
      for (const { id, archetype } of data.placements) {
        if (this.standing.has(id) !== standing.has(id)) keys.add(archetype);
      }
    }
    for (const key of this.fragments.keys()) keys.add(key);
    this.furnished = spots;
    this.standing = standing;
    for (const key of keys) this.rebuild(key);
  }

  /** Source-over blends the two radiances before the pane, including when the
   * resident view is sky. Only the weights change while crossing the band. */
  cover(opacity: ReadonlyMap<string, number>): void {
    const changed = this.opacity.size || opacity.size;
    this.opacity = opacity;
    if (!changed) return;
    for (const set of this.sets.values()) this.coverWindows(set);
  }

  private coverWindows(set: InstanceSet): void {
    if (!set.closedPlacements.length) return;
    for (const mesh of set.meshes) {
      const color = mesh.geometry.getAttribute('color');
      if (!(color instanceof THREE.InstancedBufferAttribute)) continue;
      set.closedPlacements.forEach(({ id }, i) => {
        const alpha = Math.fround(this.opacity.get(id) ?? 1);
        if (color.getW(i) === alpha) return;
        color.setW(i, alpha);
        color.needsUpdate = true;
      });
    }
  }

  /** Keep the same slot order as the visible backings after every swap. */
  lightWindows(windows: WindowLighting): void {
    if (windows.fixtures === this.windows?.fixtures && windows.schedule === this.windows.schedule)
      return;
    const changed = windows.fixtures !== this.windows?.fixtures;
    this.windows = { ...windows };
    for (const [key, set] of this.sets) {
      const model = this.models.get(key);
      if (changed && model?.parts.some((part) => part.emissionTarget !== undefined)) {
        this.place(model, set);
      } else if (changed) {
        resolveEmission(set.spots, windows);
        for (const mesh of set.meshes) updateEmission(mesh);
        for (const mesh of set.far) if (mesh) updateEmission(mesh);
      }
      if (!set.closedPlacements.length) continue;
      model?.parts.forEach((part, i) => {
        if (part.backing)
          lightBacking(
            set.meshes[i]!,
            model.design,
            set.closedPlacements,
            this.header.blockMeters,
            windows,
            this.deps.leaves,
            model.leaves,
          );
      });
    }
  }

  releaseContext(): void {
    this.slots.dispose();
    const geometries = new Set<THREE.BufferGeometry>();
    for (const mesh of meshesOf(this.deps.root)) {
      geometries.add(mesh.geometry);
      if (mesh instanceof THREE.InstancedMesh) {
        releaseEmission(mesh.material as THREE.Material);
        regionalPoses.get(mesh)?.dispose();
        mesh.dispose();
      }
    }
    for (const geometry of geometries) geometry.dispose();
  }

  /** Drops the instances of a model that is about to be released. */
  forget(key: number): void {
    const set = this.sets.get(key);
    if (!set) return;
    this.clearSet(set);
    const parent = set.holder.parent;
    set.holder.removeFromParent();
    if (parent && parent !== this.deps.root && !parent.children.length) parent.removeFromParent();
    this.sets.delete(key);
  }

  dispose(): void {
    for (const key of this.sets.keys()) this.forget(key);
    this.slots.dispose();
    this.clearClusters();
    this.poses.clear();
    this.vacant.clear();
    this.shownTiles.clear();
    for (const material of this.binder.materials()) disposeRegionalMaterial(material);
    this.shadows.dispose();
  }

  private reaches(model: RegionalArchetypeModel, spot: THREE.Matrix4): boolean {
    this.worldPlaced.multiplyMatrices(this.deps.root.matrixWorld, spot);
    return this.relief.near(this.box.copy(model.bounds).applyMatrix4(this.worldPlaced));
  }

  /** Puts the instances of a model on its meshes, or on their stand-ins when far. */
  private place(model: RegionalArchetypeModel, set: InstanceSet): void {
    const packed = this.furnished.get(this.header.archetypes.indexOf(model.design));
    if (packed) {
      const spot = this.worldPlaced;
      set.meshes.forEach((mesh, i) => {
        const part = model.parts[i]!;
        mesh.renderOrder = -6;
        let count = 0;
        for (let j = 0; j < packed.length; j += 4) {
          const bits = packed[j + 3]!;
          if (part.emissionTarget !== undefined && bits & 64) continue;
          spot
            .makeRotationY((-(bits & 3) * Math.PI) / 2)
            .setPosition(packed[j]!, packed[j + 1]!, packed[j + 2]!);
          mesh.setMatrixAt(
            count++,
            this.instance.multiplyMatrices(spot, part.held?.[(bits >> 2) & 15] ?? part.matrix),
          );
        }
        if (part.emissionTarget === undefined) updateEmission(mesh, undefined, packed);
        this.visibility.bind(mesh, count, part);
        mesh.count = count;
        mesh.visible = count > 0;
        mesh.instanceMatrix.needsUpdate = true;
        mesh.computeBoundingSphere();
        const far = set.far[i];
        if (far) far.visible = false;
      });
      return;
    }
    const near: THREE.Matrix4[] = [],
      far: THREE.Matrix4[] = [];
    for (const spot of set.spots) {
      const reached = this.reaches(model, spot);
      this.reached.set(spot, reached);
      (reached ? near : far).push(spot);
    }
    resolveEmission(set.spots, this.windows);
    const closed = new Set(
      set.closed.filter(
        (_, i) => !set.closedPlacements[i] || !this.opacity.has(set.closedPlacements[i].id),
      ),
    );
    const fill = (mesh: THREE.InstancedMesh, at: number, list: readonly THREE.Matrix4[]) => {
      // A mixed batch needs the room lookup as soon as one instance enters.
      if (list.length && mesh.material instanceof THREE.MeshStandardMaterial)
        mesh.material.userData.__ashfoxOpenAir = list.every((spot) => closed.has(spot));
      this.fill(mesh, model.parts[at]!, list);
      leafPalettes.get(mesh)?.fill(list, (id) => this.deps.leaves?.(id, model.leaves));
      bindCasterSlots(mesh, model.parts[at]!.cuts, list);
      updateEmission(mesh, list);
    };
    set.meshes.forEach((mesh, at) => {
      const distant = set.far[at];
      if (!distant) return fill(mesh, at, model.parts[at]!.backing ? set.closed : set.spots);
      fill(mesh, at, near);
      fill(distant, at, far);
    });
  }

  private fill(
    mesh: THREE.InstancedMesh,
    part: RegionalArchetypePart,
    list: readonly THREE.Matrix4[],
  ): void {
    const poses = regionalPoses.get(mesh);
    if (poses) poses.valid = false;
    list.forEach((spot, slot) => {
      mesh.setMatrixAt(
        slot,
        powered(spot, part.emissionTarget)
          ? this.instance.multiplyMatrices(spot, part.matrix)
          : this.instance.makeScale(0, 0, 0),
      );
    });
    this.visibility.bind(mesh, list.length, part);
    mesh.count = list.length;
    mesh.visible = list.length > 0;
    mesh.instanceMatrix.needsUpdate = true;
    mesh.computeBoundingSphere();
  }

  private clearSet(set: InstanceSet): void {
    this.deps.atmosphere()?.releaseRoot(set.holder);
    for (const mesh of [...set.meshes, ...set.far]) {
      if (mesh) regionalPoses.get(mesh)?.dispose();
      mesh?.removeFromParent();
      mesh?.dispose();
    }
    set.meshes = [];
    set.far = [];
    set.capacity = 0;
  }

  /** The set of a model with room for `count` instances; a new one starts its programs. */
  private setFor(key: number, model: RegionalArchetypeModel, count: number): InstanceSet {
    let set = this.sets.get(key);
    if (!set) {
      set = {
        holder: new THREE.Group(),
        meshes: [],
        far: [],
        capacity: 0,
        spots: [],
        closed: [],
        closedPlacements: [],
      };
      const { id } = model.design;
      if (model.fragment) {
        const structure = this.structures.get(model.design) ?? new THREE.Group();
        structure.name = id;
        this.structures.set(model.design, structure);
        if (!structure.parent) this.deps.root.add(structure);
        set.holder.name = model.fragment.id;
        structure.add(set.holder);
      } else {
        set.holder.name = id;
        this.deps.root.add(set.holder);
      }
      this.sets.set(key, set);
    }
    if (count <= set.capacity) return set;
    this.clearSet(set);
    set.capacity = THREE.MathUtils.ceilPowerOfTwo(count);
    this.meshSet(model, set);
    return set;
  }

  /** Makes and binds the instanced meshes of a set. */
  private meshSet(model: RegionalArchetypeModel, set: InstanceSet): void {
    const { deps, relief } = this;
    const make = (geometry: THREE.BufferGeometry, material: THREE.Material) => {
      const mesh = new THREE.InstancedMesh(geometry, material, set.capacity);
      mesh.count = 0;
      mesh.visible = false;
      set.holder.add(mesh);
      return mesh;
    };
    // Copies are taken before the binding, which the far material goes through as well.
    const spares = model.parts.map((part) => part.far ?? relief.copy(part.material));
    set.meshes = model.parts.map((part) => make(part.geometry, part.material));
    bindWorldRootPom(set.holder, deps.root, deps.pomOptions(), set.meshes);
    set.far = set.meshes.map((mesh, at) =>
      relief.writesDepth(mesh.material as THREE.Material)
        ? make(mesh.geometry, spares[at]!)
        : undefined,
    );
    const far = set.far.filter((mesh) => mesh !== undefined);
    bindWorldRootPom(set.holder, deps.root, deps.pomOptions(), far);
    set.meshes.forEach((mesh, at) => {
      const part = model.parts[at]!;
      if (part.joint)
        regionalPoses.set(mesh, new RegionalPoses(mesh.instanceMatrix.array as Float32Array));
      else mesh.userData.ashfoxStillInstances = true;
      if (set.far[at]) set.far[at]!.userData.ashfoxStillInstances = true;
      if (part.backing) {
        // One native per-instance RGBA attribute for radiance and coverage.
        if (mesh.geometry.hasAttribute('color')) mesh.geometry.dispose();
        mesh.geometry.setAttribute(
          'color',
          new THREE.InstancedBufferAttribute(new Float32Array(set.capacity * 4).fill(1), 4),
        );
      }
      part.material = mesh.material as THREE.Material;
      part.far = set.far[at]?.material as THREE.Material | undefined;
    });
    const all = [...set.meshes, ...far];
    deps.bindFlora(set.holder, all);
    for (const mesh of far) relief.drop(mesh.material as THREE.Material);
    for (const mesh of all) {
      this.shadows.cut(mesh);
      bindEmission(mesh, model.design.targets?.length ?? 0);
    }
    lit(deps, set.holder, all);
    model.parts.forEach((part, at) => {
      bindPart(set.meshes[at]!, part);
      if (set.far[at]) bindPart(set.far[at]!, part);
    });
  }

  moveLeaf(key: number, id: string, state: PlacementLeaves) {
    for (const index of [key, ...this.fragments.keys()]) {
      if (index !== key && !this.fragments.get(index)?.some((p) => p.id === id)) continue;
      const set = this.sets.get(index);
      if (!set) continue;
      if (this.windows) {
        const slot = set.closedPlacements.findIndex((p) => p.id === id);
        const model = this.models.get(index);
        if (slot >= 0)
          model?.parts.forEach((part, i) => {
            if (part.backing)
              lightBacking(
                set.meshes[i]!,
                model.design,
                set.closedPlacements,
                this.header.blockMeters,
                this.windows!,
                this.deps.leaves,
                model.leaves,
                slot,
              );
          });
      }
      for (const mesh of [...set.meshes, ...set.far])
        if (mesh) leafPalettes.get(mesh)?.move(id, state);
    }
  }

  private clearClusters(): void {
    for (const cluster of this.clusters) {
      this.deps.atmosphere()?.releaseRoot(cluster.holder);
      cluster.dispose();
    }
    this.clusters.length = 0;
  }

  private vacancy(p: RegionalPlacement, design: RegionalArchetype) {
    // Caster runs identify their source by placement id. Only that source can
    // take its rows back. Ordinary vegetation can reuse any slot of its model.
    const key = p.archetype + '/' + (design.lights?.length ? p.id : '');
    let slots = this.vacant.get(key);
    if (!slots) this.vacant.set(key, (slots = new Set()));
    return slots;
  }

  private retirePlacements() {
    const retired: PlacementSlot[] = [];
    for (const p of this.removals) {
      const slot = this.poses.get(p);
      if (!slot) {
        this.dirty.add(p.archetype);
        continue;
      }
      this.poses.delete(p);
      for (const draw of slot.draws) draw.place(slot.spot, false);
      retired.push(slot);
    }
    this.removals.clear();
    if (retired.length)
      this.slots.defer((reusable) => {
        for (const slot of retired) {
          const { page, free } = slot;
          if (reusable) free.add(slot);
          if (--page.active) continue;
          for (const row of page.slots.values()) row.free.delete(row);
          for (const draw of page.draws) {
            this.clusters.splice(this.clusters.indexOf(draw), 1);
            this.deps.atmosphere()?.releaseRoot(draw.holder);
            draw.dispose();
          }
        }
      });
  }

  private updateClusters(): void {
    this.retirePlacements();
    if (!this.additions.size) return;
    const byModel = new Map<number, THREE.Matrix4[]>();
    const page: PlacementPage = { active: 0, slots: new Map(), draws: [] };
    for (const p of this.additions) {
      const design = this.models.get(p.archetype)?.design;
      if (!design?.batch) {
        this.dirty.add(p.archetype);
        continue;
      }
      const free = this.vacancy(p, design);
      const spare = free.values().next().value;
      const spot = casterSpot(
        regionalPlacementMatrix(this.header, design, p, spare?.spot ?? new THREE.Matrix4()),
        design,
        p,
      );
      const slot = spare ?? { spot, draws: [], page, free };
      slot.page.active++;
      this.poses.set(p, slot);
      if (spare) {
        free.delete(spare);
        for (const draw of slot.draws) draw.place(spot, true);
        continue;
      }
      page.slots.set(spot, slot);
      const spots = byModel.get(p.archetype) ?? [];
      spots.push(spot);
      byModel.set(p.archetype, spots);
    }
    this.additions.clear();
    this.batch(byModel, page);
  }

  private batch(byModel: Map<number, THREE.Matrix4[]>, page: PlacementPage) {
    const groups = new Map<string, ClusterSource[]>();
    for (const [key, spots] of byModel) {
      const model = this.models.get(key);
      if (!model) continue;
      for (const part of model.parts) {
        const { material, geometry, surface, castShadow } = part;
        const id = JSON.stringify([
          surface?.layer.page,
          material.side,
          material.alphaTest,
          castShadow,
          material.userData.ashfoxFlora,
          material.userData.ashfoxSss,
          geometry.hasAttribute('_sky_edge'),
        ]);
        const group = groups.get(id) ?? [];
        group.push({ model, part, spots });
        groups.set(id, group);
      }
    }
    for (const sources of groups.values()) {
      const draw = this.addCluster(sources);
      page.draws.push(draw);
      for (const spot of draw.data.slots.keys()) page.slots.get(spot)!.draws.push(draw);
    }
  }

  private addCluster(sources: ClusterSource[]) {
    const cluster = new ClusterDraw(sources);
    const { holder, mesh } = cluster;
    const { deps } = this;
    this.clusters.push(cluster);
    deps.root.add(holder);
    const spare = this.relief.copy(mesh.material as THREE.Material);
    bindWorldRootPom(holder, deps.root, deps.pomOptions(), [mesh]);
    const meshes = [mesh];
    if (this.relief.writesDepth(mesh.material as THREE.Material)) {
      const far = cluster.split(spare);
      bindWorldRootPom(holder, deps.root, deps.pomOptions(), [far]);
      this.relief.drop(far.material as THREE.Material);
      meshes.push(far);
    }
    deps.bindFlora(holder, meshes);
    for (const part of meshes) this.shadows.cut(part);
    lit(deps, holder, meshes);
    for (const part of meshes) {
      part.castShadow = sources[0]!.part.castShadow;
      cluster.bind(part);
    }
    deps.compile(holder);
    return cluster;
  }

  private modelPlacements(key: number, model: RegionalArchetypeModel) {
    const { design } = model;
    return key < 0
      ? (this.fragments.get(key) ?? []).filter(
          (p) => !model.fragment!.id.startsWith('interior/') || this.standing.has(p.id),
        )
      : design.batch
        ? []
        : [...this.shownTiles.values()]
            .flatMap((data) => [...data.placements, ...data.plants])
            .filter((placement) => placement.archetype === key && !this.near.has(placement.id));
  }
  private rebuild(key: number): void {
    const model = this.models.get(key);
    if (!model || model.crowd) return;
    const { design } = model;
    const placed = this.modelPlacements(key, model);
    const outside = placed.map((at) =>
      casterSpot(regionalPlacementMatrix(this.header, design, at, new THREE.Matrix4()), design, at),
    );
    const packed = this.furnished.get(key);
    if (packed) {
      const set = this.setFor(key, model, packed.length / 4);
      this.place(model, set);
      return;
    }
    const spots = outside;
    if (!spots.length && !this.sets.has(key)) return;
    const set = this.setFor(key, model, spots.length);
    // Three sorts groups before meshes. Keep the sun depth sync ahead of every
    // receiver, then fill depth from props to shell to facade, backing first.
    const order = model.fragment?.id.startsWith('interior/')
      ? -4
      : design.interior
        ? -2
        : this.furnished.has(key)
          ? -6
          : 0;
    set.meshes.forEach((mesh, i) => {
      mesh.renderOrder = model.parts[i]!.backing ? order - 1 : order;
      if (set.far[i]) set.far[i]!.renderOrder = order;
    });
    set.spots = spots;
    const closed: RegionalPlacement[] = [];
    set.closed = outside.filter((_, at) => {
      const placement = placed[at]!;
      if (this.standing.has(placement.id)) return false;
      if (design.interior) closed.push(placement);
      return true;
    });
    set.closedPlacements = closed;
    this.coverWindows(set);
    if (closed.length) this.windows = undefined;
    this.place(model, set);
  }
}

export const createRegionalDraw = (
  deps: RegionalDrawDeps,
  header: RegionalHeader,
  models: ReadonlyMap<number, RegionalArchetypeModel>,
) => new RegionalDraw(deps, header, models);
