/**
 * The model of a prop or an actor as a regional world delivers it: its images leave the GLB and
 * become the maps of its materials, and its box is measured from what it draws.
 */
import { MeshoptDecoder } from 'meshoptimizer';
import { decodePngBytesRgba } from '../../../../../audit/raster/pngDecode';
import { multiplyMat4, transformPointMat4, trsMat4, type Mat4 } from '../../../../../math/affine';
import type {
  RegionalBatch,
  RegionalClusterRun,
} from '../../../../../../../library/sdk/spec/regionalIndex';
import type {
  GltfAccessor,
  GltfBufferView,
  GltfDocument,
  GltfMaterial,
  GltfPrimitive,
  GltfSkin,
} from '../../contract';
import { encodeRegionalGlb, parseGlbContainer } from '../../mesh/glb';
import { waitForMeshoptEncoder } from '../../mesh/meshopt';
import type { RegionalImage } from './arrays';
import { blockMaps } from './blockMaps';

/** The images of one material, by their numbers in the images of the model. */
interface MaterialMaps {
  readonly base: number;
  readonly mr?: number;
  readonly normal?: number;
}

export interface ExternalModel {
  readonly runs?: readonly RegionalClusterRun[];
  readonly glb: Uint8Array;
  readonly images: readonly RegionalImage[];
  /** Entry `i` belongs to material `i` of `glb`. */
  readonly maps: readonly MaterialMaps[];
  readonly bounds: {
    readonly min: readonly [number, number, number];
    readonly max: readonly [number, number, number];
  };
}

/** The maps a material names, refused where the delivery could not say the same. */
const mapsOf = (document: GltfDocument, material: GltfMaterial) => {
  const image = (info: { index: number; texCoord?: number; extensions?: unknown } | undefined) => {
    if (!info) return undefined;
    if (info.texCoord || info.extensions)
      throw new Error(`Material "${material.name}" places a texture by more than TEXCOORD_0`);
    return document.textures![info.index]!.source!;
  };
  const pbr = material.pbrMetallicRoughness;
  const base = image(pbr.baseColorTexture);
  if (base === undefined) throw new Error(`Material "${material.name}" has no base texture`);
  const mr = image(pbr.metallicRoughnessTexture);
  const occlusion = material.occlusionTexture;
  if (occlusion && (image(occlusion) !== mr || (occlusion.strength ?? 1) !== 1))
    throw new Error(`Material "${material.name}" keeps occlusion outside its roughness map`);
  if (material.emissiveTexture && image(material.emissiveTexture) !== base)
    throw new Error(`Material "${material.name}" gives off another image than its base`);
  const normal = image(material.normalTexture);
  if ((material.normalTexture?.scale ?? 1) !== 1)
    throw new Error(`Material "${material.name}" scales its normal map`);
  return { base, ...(mr === undefined ? {} : { mr }), ...(normal === undefined ? {} : { normal }) };
};

/** The binary without the given views, and the views that stay, moved to their new places. */
const compact = (document: GltfDocument, binary: Uint8Array, dropped: ReadonlySet<number>) => {
  const chunks: Uint8Array[] = [];
  let length = 0;
  const move = <T extends { buffer: number; byteOffset?: number; byteLength: number }>(
    range: T,
  ) => {
    if (range.buffer !== 0) return range;
    const from = range.byteOffset ?? 0;
    chunks.push(binary.subarray(from, from + range.byteLength));
    const moved = { ...range, byteOffset: length };
    length += (range.byteLength + 3) & ~3;
    return moved;
  };
  const numbers = new Map<number, number>();
  const bufferViews: GltfBufferView[] = [];
  for (const [at, view] of (document.bufferViews ?? []).entries()) {
    if (dropped.has(at)) continue;
    const packed = view.extensions?.EXT_meshopt_compression;
    numbers.set(
      at,
      bufferViews.push(
        packed ? { ...view, extensions: { EXT_meshopt_compression: move(packed) } } : move(view),
      ) - 1,
    );
  }
  const out = new Uint8Array(length);
  let at = 0;
  for (const chunk of chunks) {
    out.set(chunk, at);
    at += (chunk.length + 3) & ~3;
  }
  return { out, bufferViews, numbers };
};

const COMPONENTS: Readonly<Record<string, number>> = {
  SCALAR: 1,
  VEC2: 2,
  VEC3: 3,
  VEC4: 4,
  MAT4: 16,
};
const UNIT: Readonly<Record<number, number>> = { 5120: 127, 5121: 255, 5122: 32767, 5123: 65535 };
const READERS: Readonly<Record<number, [number, (view: DataView, at: number) => number]>> = {
  5120: [1, (view, at) => view.getInt8(at)],
  5121: [1, (view, at) => view.getUint8(at)],
  5122: [2, (view, at) => view.getInt16(at, true)],
  5123: [2, (view, at) => view.getUint16(at, true)],
  5125: [4, (view, at) => view.getUint32(at, true)],
  5126: [4, (view, at) => view.getFloat32(at, true)],
};

/** The elements of an accessor as numbers. */
const accessorValues = (document: GltfDocument, binary: Uint8Array, index: number) => {
  const accessor = document.accessors![index]!;
  const view = document.bufferViews![accessor.bufferView!]!;
  const packed = view.extensions?.EXT_meshopt_compression;
  const source = packed ?? view;
  const from = source.byteOffset ?? 0;
  let bytes = binary.subarray(from, from + source.byteLength);
  if (packed) {
    const out = new Uint8Array(packed.count * packed.byteStride);
    const { count, byteStride, mode, filter } = packed;
    MeshoptDecoder.decodeGltfBuffer(out, count, byteStride, bytes, mode, filter);
    bytes = out;
  }
  const [width, read] = READERS[accessor.componentType]!;
  const size = COMPONENTS[accessor.type]!;
  const stride = view.byteStride ?? packed?.byteStride ?? size * width;
  const data = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const unit = accessor.normalized ? UNIT[accessor.componentType]! : 1;
  const first = accessor.byteOffset ?? 0;
  return {
    size,
    count: accessor.count,
    value: (i: number, c: number) => read(data, first + i * stride + c * width) / unit,
  };
};

const elements = (document: GltfDocument, binary: Uint8Array, index: number): number[][] => {
  const { count, size, value } = accessorValues(document, binary, index);
  return Array.from({ length: count }, (_, i) =>
    Array.from({ length: size }, (__, c) => value(i, c)),
  );
};

/** The transform of every node of the scene. */
export const worldsOf = (document: GltfDocument, baseOnly = false): ReadonlyMap<number, Mat4> => {
  const worlds = new Map<number, Mat4>();
  const place = (index: number, parent: Mat4 | null): void => {
    if (worlds.has(index)) throw new Error('Repeated model node');
    const node = document.nodes![index]!;
    const local = trsMat4(
      node.translation ?? [0, 0, 0],
      node.rotation ?? [0, 0, 0, 1],
      node.scale ?? [1, 1, 1],
    ) as Mat4;
    const world = parent ? (multiplyMat4(parent, local) as Mat4) : local;
    worlds.set(index, world);
    for (const child of node.children ?? []) place(child, world);
  };
  // The exporter labels each outer LOD root, including meshless groups.
  // Untiered roots also carry the skeleton shared by all tiers.
  for (const root of document.scenes![document.scene ?? 0]!.nodes ?? [])
    if (!baseOnly || !document.nodes![root]!.extras?.ashfoxTier) place(root, null);
  return worlds;
};

/** The corners of the box an accessor states. */
const cornersOf = (accessor: GltfAccessor): [number, number, number][] => {
  const unit = accessor.normalized ? UNIT[accessor.componentType]! : 1;
  return Array.from({ length: 8 }, (_, corner) => {
    const [x, y, z] = [0, 1, 2].map(
      (axis) => (corner & (1 << axis) ? accessor.max! : accessor.min!)[axis]! / unit,
    );
    return [x!, y!, z!];
  });
};

/** Each vertex where its joints put it at rest; the transform of its node does not apply. */
const skinned = (
  document: GltfDocument,
  binary: Uint8Array,
  poses: readonly Mat4[],
  attributes: { POSITION: number; JOINTS_0?: number; WEIGHTS_0?: number },
): number[][] => {
  const joints = elements(document, binary, attributes.JOINTS_0!);
  const weights = elements(document, binary, attributes.WEIGHTS_0!);
  return elements(document, binary, attributes.POSITION).map(([x, y, z], i) => {
    const point = [0, 0, 0];
    for (const [j, weight] of weights[i]!.entries()) {
      if (!weight) continue;
      const moved = transformPointMat4(poses[joints[i]![j]!]!, [x!, y!, z!]);
      for (let axis = 0; axis < 3; axis += 1) point[axis]! += moved[axis]! * weight;
    }
    return point;
  });
};

/** The matrices of the joints of a skin at rest. */
export const posesOf = (
  document: GltfDocument,
  binary: Uint8Array,
  { joints, inverseBindMatrices }: GltfSkin,
  worlds: ReadonlyMap<number, Mat4>,
): Mat4[] => {
  const binds = elements(document, binary, inverseBindMatrices!);
  return joints.map((joint, i) => multiplyMat4(worlds.get(joint)!, binds[i]! as Mat4) as Mat4);
};

/** The box of every drawn primitive under the transforms of its nodes and joints, at rest. */
const boundsOf = (document: GltfDocument, binary: Uint8Array): ExternalModel['bounds'] => {
  const min: [number, number, number] = [Infinity, Infinity, Infinity];
  const max: [number, number, number] = [-Infinity, -Infinity, -Infinity];
  const include = (point: readonly number[]): void => {
    for (let axis = 0; axis < 3; axis += 1) {
      min[axis] = Math.min(min[axis]!, point[axis]!);
      max[axis] = Math.max(max[axis]!, point[axis]!);
    }
  };
  const worlds = worldsOf(document);
  for (const [index, world] of worlds) {
    const { mesh, skin } = document.nodes![index]!;
    if (mesh === undefined) continue;
    const poses =
      skin === undefined ? undefined : posesOf(document, binary, document.skins![skin]!, worlds);
    for (const { attributes } of document.meshes![mesh]!.primitives) {
      const points = poses
        ? skinned(document, binary, poses, attributes)
        : cornersOf(document.accessors![attributes.POSITION]!).map((corner) =>
            transformPointMat4(world, corner),
          );
      points.forEach(include);
    }
  }
  return { min, max };
};

type Primitive = GltfPrimitive & { targets?: unknown[] };

/** Only one driver may act on an entire triangle. An unanimated ancestor is
 * folded into bind space. Splitting by contiguous runs keeps the GLB's shared index buffer. */
export const primitiveRuns = (
  document: GltfDocument,
  binary: Uint8Array,
  node: number,
  primitive: number,
  part: Primitive,
  driver: (node: number) => number | undefined,
): RegionalClusterRun[] | undefined => {
  const { attributes, indices, mode = 4 } = part;
  if (
    mode !== 4 ||
    indices === undefined ||
    part.targets?.length ||
    attributes.NORMAL === undefined ||
    attributes.TEXCOORD_0 === undefined
  )
    return;
  const count = document.accessors![indices]!.count;
  if (!count || count % 3) return;
  const skinned = document.nodes![node]!.skin;
  if (skinned === undefined) return [{ node, primitive, first: 0, count, driver: driver(node) }];
  if (attributes.JOINTS_0 === undefined || attributes.WEIGHTS_0 === undefined) return;
  const weights = elements(document, binary, attributes.WEIGHTS_0);
  if (weights.some(([first, ...other]) => first !== 1 || other.some((value) => value !== 0)))
    return;
  const joints = document.skins![skinned]!.joints.map(driver);
  const ids = elements(document, binary, attributes.JOINTS_0);
  const order = elements(document, binary, indices);
  if (
    ids.some(([j]) => !Number.isInteger(j) || j! < 0 || j! >= joints.length) ||
    order.some(([i]) => !Number.isInteger(i) || i! < 0 || i! >= ids.length)
  )
    return;
  const by = order.map(([i]) => joints[ids[i!]![0]!]);
  const runs: RegionalClusterRun[] = [];
  for (let first = 0; first < count;) {
    let end = first + 1;
    while (end < count && by[end] === by[first]) end++;
    if (end % 3) return;
    runs.push({ node, primitive, first, count: end - first, driver: by[first] });
    first = end;
  }
  return runs;
};

/** A prop can autoplay only its sole animation. Actors are driven by their actions. */
const propChannels = (doc: GltfDocument) =>
  doc.animations?.length === 1 ? doc.animations[0]!.channels : [];

/** Drivers in the same order as the glTF skin. */
export const driverOf = (
  doc: GltfDocument,
  targets = new Set(propChannels(doc).map((c) => c.target.node)),
) => {
  const parents = new Map<number, number>();
  doc.nodes?.forEach((n, i) => n.children?.forEach((c) => parents.set(c, i)));
  return (node: number) => {
    for (let i: number | undefined = node; i !== undefined; i = parents.get(i))
      if (targets.has(i)) return i;
    return undefined;
  };
};

/** Uncombined skins in Three split at every animated ancestor, including a
 * separate rest group. Bevy uses the scene per placement. */
function uncombined(
  doc: GltfDocument,
  bin: Uint8Array,
  p: Primitive,
  skin: number | undefined,
  driver: ReturnType<typeof driverOf>,
) {
  if (skin === undefined || !doc.animations?.length || p.attributes.JOINTS_0 === undefined)
    return 1;
  const drivers = doc.skins![skin]!.joints.map(driver);
  const by = elements(doc, bin, p.attributes.JOINTS_0).map(([first]) => drivers[first!]);
  const used = p.indices === undefined ? by : elements(doc, bin, p.indices).map(([v]) => by[v!]);
  return Math.max(1, new Set(used).size);
}

/** The common refinement of both renderers' material keys. A single group
 * is one native mesh bin. WebGL partitions relief groups by distance. */
function drawGroup(p: Primitive, m: GltfMaterial, page: number | undefined, cast: boolean) {
  return JSON.stringify([
    page,
    cast,
    m.doubleSided ?? false,
    m.alphaMode ?? 'OPAQUE',
    m.alphaCutoff ?? 0.5,
    m.extras?.ashfoxRole,
    m.extras?.ashfoxFlora,
    m.extras?.ashfoxSss,
    '_SKY_EDGE' in p.attributes,
  ]);
}

function matchesRuns(actual: readonly RegionalClusterRun[] | undefined, batch: RegionalBatch) {
  return (
    actual?.length === batch.runs.length &&
    actual.every((r, i) => {
      const b = batch.runs[i]!;
      return (
        r.node === b.node &&
        r.primitive === b.primitive &&
        r.first === b.first &&
        r.count === b.count &&
        r.driver === b.driver
      );
    })
  );
}

const colorPasses = (m?: GltfMaterial) => (m?.doubleSided && m.alphaMode === 'BLEND' ? 2 : 1);

const hasRelief = (extras?: GltfMaterial['extras']) =>
  Boolean(extras?.ashfoxArray || extras?.ashfoxTerrainArray || extras?.pomDepthM);

export const regionalModelDraws = (bytes: Uint8Array, batch?: RegionalBatch) => {
  const parsed = parseGlbContainer<GltfDocument>(bytes);
  if (!parsed) return;
  const { gltf: doc, binChunk: bin } = parsed;
  if (batch && !matchesRuns(batchRuns(doc, bin), batch)) return;
  const groups = new Set<string>();
  const driver = driverOf(doc);
  const shadows = new Map<number, boolean>();
  let instances = 0;
  let flat = 0;
  const relief = new Set<string>();
  for (const index of worldsOf(doc).keys()) {
    const node = doc.nodes![index]!;
    const cast = shadows.get(index) !== false && node.extras?.ashfoxCastShadow !== false;
    for (const child of node.children ?? []) shadows.set(child, cast);
    if (node.mesh === undefined) continue;
    for (const p of doc.meshes![node.mesh]!.primitives) {
      const m = doc.materials?.[p.material!];
      const depth = hasRelief(m?.extras);
      if (!batch) {
        // One flat primitive always shares at least one pass across placements on WebGL.
        flat += Number(!depth);
        const passes = colorPasses(m);
        instances += passes * uncombined(doc, bin, p, node.skin, driver);
        continue;
      }
      const surface = batch.surfaces[p.material!];
      if (!m || m.extras?.ashfoxArray !== (surface ? undefined : 'archetype')) return;
      const group = drawGroup(p, m, surface?.page, cast);
      groups.add(group);
      if (depth) relief.add(group);
    }
  }
  return { groups, instances, flat, relief };
};

const batchRuns = (
  document: GltfDocument,
  binary: Uint8Array,
): RegionalClusterRun[] | undefined => {
  const nodes = document.nodes ?? [];
  const channels = propChannels(document);
  const stationary = !!document.extras?.ashfox?.states;
  if (!stationary && channels.some((c) => !['rotation', 'translation'].includes(c.target.path)))
    return;
  if (document.samplers?.some((s) => s.wrapS !== 10497 || s.wrapT !== 10497)) return;
  if (
    document.materials?.some(
      (m) =>
        (m.alphaMode === 'BLEND' && !(stationary && m.extras?.ashfoxPane)) ||
        m.extensions?.KHR_materials_unlit ||
        (!stationary && m.extras?.ashfoxEmissionOnly),
    )
  )
    return;
  const driver = driverOf(document, stationary ? new Set<number>() : undefined);
  const runs: RegionalClusterRun[] = [];
  for (const node of worldsOf(document).keys()) {
    const mesh = nodes[node]!.mesh;
    if (mesh === undefined) continue;
    const parts = document.meshes![mesh]!.primitives;
    for (const [primitive, part] of parts.entries()) {
      const held = primitiveRuns(document, binary, node, primitive, part, driver);
      if (!held) return;
      runs.push(...held);
    }
  }
  return runs.length ? runs : undefined;
};

/** The alpha byte of a structure vertex addresses the shared array. 255 is a solid colour. */
export const structureLayers = (bytes: Uint8Array) => {
  const parsed = parseGlbContainer<GltfDocument>(bytes);
  if (!parsed) throw new Error('Not a structure GLB');
  const layers = new Set<number>();
  for (const mesh of parsed.gltf.meshes ?? [])
    for (const { attributes } of mesh.primitives) {
      if (attributes.COLOR_0 === undefined) continue;
      for (const color of elements(parsed.gltf, parsed.binChunk, attributes.COLOR_0)) {
        const layer = Math.round(color[3]! * 255);
        if (layer < 255) layers.add(layer);
      }
    }
  return [...layers];
};

export const regionalClusterRuns = (bytes: Uint8Array): RegionalClusterRun[] | undefined => {
  const parsed = parseGlbContainer<GltfDocument>(bytes);
  return parsed ? batchRuns(parsed.gltf, parsed.binChunk) : undefined;
};

export const externalModel = async (bytes: Uint8Array, batch = false): Promise<ExternalModel> => {
  await waitForMeshoptEncoder();
  const parsed = parseGlbContainer<GltfDocument>(bytes);
  if (!parsed) throw new Error('Not a GLB');
  const document = parsed.gltf;
  const materials = document.materials ?? [];
  const maps = materials.map((material) => mapsOf(document, material));
  const slots = new Map<number, RegionalImage['slot']>();
  const cutoffs = new Map<number, number>();
  for (const [at, { base, mr, normal }] of maps.entries()) {
    slots.set(base, 'base');
    if (mr !== undefined) slots.set(mr, 'mr');
    if (normal !== undefined) slots.set(normal, 'normal');
    const { alphaMode, alphaCutoff = 0.5 } = materials[at]!;
    if (alphaMode === 'MASK') cutoffs.set(base, alphaCutoff);
  }
  const views = (document.images ?? []).map((image) => {
    if (!('bufferView' in image)) throw new Error('A model image is not embedded');
    return image.bufferView;
  });
  const authored = views.map((at, number): RegionalImage => {
    const view = document.bufferViews![at]!;
    const from = view.byteOffset ?? 0;
    const png = decodePngBytesRgba(parsed.binChunk.subarray(from, from + view.byteLength));
    if (!png) throw new Error('A model image is not a PNG');
    const { width, height, rgba } = png;
    const cutoff = cutoffs.get(number);
    return {
      slot: slots.get(number) ?? 'base',
      width,
      height,
      layers: [rgba],
      ...(cutoff === undefined ? {} : { cutoffs: [cutoff] }),
    };
  });
  const blocked = blockMaps(
    document,
    parsed.binChunk,
    maps.map(({ base, mr, normal }) => [base, mr, normal].filter((i) => i !== undefined)),
    authored,
  );
  const { out, bufferViews, numbers } = compact(blocked.document, blocked.binary, new Set(views));
  const { images: _images, textures, samplers, ...rest } = document;
  const stripped: GltfDocument = {
    ...rest,
    ...(rest.buffers
      ? { buffers: [{ ...rest.buffers[0]!, byteLength: out.length }, ...rest.buffers.slice(1)] }
      : {}),
    bufferViews,
    accessors: (document.accessors ?? []).map((accessor) =>
      accessor.bufferView === undefined
        ? accessor
        : { ...accessor, bufferView: numbers.get(accessor.bufferView)! },
    ),
    materials: materials.map(
      ({ normalTexture, occlusionTexture, emissiveTexture, pbrMetallicRoughness, ...material }) => {
        const { baseColorTexture, metallicRoughnessTexture, ...factors } = pbrMetallicRoughness;
        return { ...material, pbrMetallicRoughness: factors } as GltfMaterial;
      },
    ),
  };
  return {
    runs: batch ? batchRuns(document, parsed.binChunk) : undefined,
    glb: encodeRegionalGlb({ document: stripped, binary: out }),
    images: blocked.images,
    maps,
    bounds: boundsOf(document, parsed.binChunk),
  };
};
