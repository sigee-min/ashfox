import {
  LIVE_QUADS,
  type BlockPlacement,
} from '../../../../../../../library/sdk/spec/gameplay/edits';
import type {
  RegionalArchetype,
  RegionalTarget,
} from '../../../../../../../library/sdk/spec/regionalIndex';
import { sha256ByteDigest } from '../../../../../provenance/digest';
import {
  TRIANGLE_OWNERS,
  type CompiledGltf,
  type GltfDocument,
  type GltfPrimitive,
  type TriangleOwners,
} from '../../contract';
import { parseGlbContainer } from '../../mesh/glb';
import { packedTargets } from '../../ownership';
import { accessorValues } from './maps';
import { fileRef } from './pack';

const attributes = [
  'POSITION',
  'NORMAL',
  'TANGENT',
  'TEXCOORD_0',
  'COLOR_0',
  '_POM_BOUNDS',
  '_SKY_EDGE',
  '_LIGHT_ST',
  'TEXCOORD_1',
  'JOINTS_0',
  'WEIGHTS_0',
] as const;

// Use the same quantized streams as the authored mesh. Triangle order in
// that mesh is significant, including the cyclic rotations of the decoder.
function frameOf(document: GltfDocument, m: number) {
  const node = document.nodes!.find((node) => node.mesh === m)!;
  const frame =
    node.skin === undefined ? node : document.nodes![document.skins![node.skin]!.joints[0]!]!;
  return { scale: frame.scale!, origin: frame.translation! };
}

function streams(
  { document, binary }: CompiledGltf,
  part: GltfPrimitive,
  m: number,
  base?: ReturnType<typeof frameOf>,
) {
  const index = accessorValues(document, binary, part.indices!);
  const indices = new Uint32Array(index.count);
  for (let i = 0; i < indices.length; i++) indices[i] = index.value(i, 0);
  const layout = attributes.filter((name) => part.attributes[name] !== undefined);
  const values = layout.map((name) => accessorValues(document, binary, part.attributes[name]!));
  const stride = values.reduce((n, a) => n + a.size, 0);
  const vertices = new Float32Array(values[0]!.count * stride);
  let start = 0;
  for (const { size, count, value } of values) {
    for (let i = 0; i < count; i++)
      for (let c = 0; c < size; c++) vertices[start + i * stride + c] = value(i, c);
    start += size;
  }
  const frame = frameOf(document, m);
  // The resident nodes and rigid joints keep their authored transforms.
  if (base)
    for (let c = 0; c < 3; c++) {
      const factor = frame.scale[c]! / base.scale[c]!;
      const delta = (frame.origin[c]! - base.origin[c]!) / base.scale[c]!;
      if (factor !== 1 || delta !== 0)
        for (let i = c; i < vertices.length; i += stride)
          vertices[i] = vertices[i]! * factor + delta;
    }
  return { layout, stride, indices, vertices, frame };
}

type Streams = ReturnType<typeof streams>;
function vertexKeys(data: Streams, base?: { words: Uint32Array; ids: Map<number, number[]> }) {
  const { vertices, stride } = data;
  const words = new Uint32Array(vertices.buffer);
  const ids = base?.ids ?? new Map<number, number[]>();
  const keys = new Uint32Array(vertices.length / stride);
  for (let i = 0; i < keys.length; i++) {
    let hash = 0;
    const start = i * stride;
    for (let c = 0; c < stride; c++) hash = Math.imul(hash ^ words[start + c]!, 16777619);
    const bucket = ids.get(hash);
    const source = base?.words ?? words;
    if (bucket)
      for (const original of bucket) {
        let c = 0;
        while (c < stride && words[start + c] === source[original * stride + c]) c++;
        if (c === stride) {
          keys[i] = original + 1;
          break;
        }
      }
    if (!base && !keys[i]) {
      keys[i] = i + 1;
      ids.set(hash, [...(bucket ?? []), i]);
    }
  }
  return { keys, ids, words };
}
function triangleKey(indices: Uint32Array, ids: Uint32Array, i: number) {
  const a = ids[indices[i]!]!,
    b = ids[indices[i + 1]!]!,
    c = ids[indices[i + 2]!]!;
  return a <= b && a <= c ? [a, b, c].join() : b <= c ? [b, c, a].join() : [c, a, b].join();
}
function materialKey(doc: GltfDocument, part: GltfPrimitive) {
  const material = doc.materials![part.material!]!;
  return JSON.stringify([
    material.name,
    material.alphaMode,
    material.alphaCutoff,
    material.doubleSided,
    material.emissiveFactor,
    material.pbrMetallicRoughness?.baseColorFactor,
  ]);
}
function reference(data: Streams, material: string, attributes: GltfPrimitive['attributes']) {
  const { keys, ids, words } = vertexKeys(data);
  const offsets = new Map<string, number[]>();
  for (let i = 0; i < data.indices.length; i += 3) {
    const key = triangleKey(data.indices, keys, i);
    const list = offsets.get(key) ?? [];
    list.push(i);
    offsets.set(key, list);
  }
  return {
    ids,
    words,
    material,
    attributes,
    frame: data.frame,
    offsets,
    count: data.indices.length,
    layout: data.layout,
  };
}
type Reference = ReturnType<typeof reference>;
type Models = Map<string, Reference[][]>;
const authored = new WeakMap<object, Models>();

export function captureQuads(owner: object, bytes: Uint8Array) {
  const { gltf: document, binChunk: binary } = parseGlbContainer<GltfDocument>(bytes)!;
  const models = authored.get(owner) ?? new Map<string, Reference[][]>();
  const parts = document.meshes!.map((mesh, m) =>
    mesh.primitives.map((part) =>
      reference(
        streams({ document, binary }, part, m),
        materialKey(document, part),
        part.attributes,
      ),
    ),
  );
  models.set(sha256ByteDigest(bytes), parts);
  authored.set(owner, models);
}

export function bindQuads(owner: object, layers: object) {
  const models = authored.get(owner);
  if (models) authored.set(layers, models);
}

function removedRuns(used: Uint8Array) {
  const runs: number[] = [];
  for (let i = 0; i < used.length;) {
    if (used[i]) {
      i++;
      continue;
    }
    const start = i;
    while (i < used.length && !used[i]) i++;
    runs.push(start * 3, (i - start) * 3);
  }
  return runs;
}

function difference(base: Reference, data: Streams, part: GltfPrimitive) {
  if (base.layout.join() !== data.layout.join() || data.indices.length % 6)
    throw new Error('Incompatible placement geometry');
  const { keys } = vertexKeys(data, base);
  const used = new Uint8Array(base.count / 3);
  const owners = part[TRIANGLE_OWNERS];
  const ordered: TriangleOwners = [];
  const additions: number[] = [];
  const vertices: number[] = [];
  const { indices, stride } = data;
  for (let q = 0; q < indices.length; q += 6) {
    const first = base.offsets.get(triangleKey(indices, keys, q))?.find((at) => !used[at / 3]);
    const second = base.offsets
      .get(triangleKey(indices, keys, q + 3))
      ?.find((at) => at !== first && !used[at / 3]);
    if (first !== undefined && second !== undefined) {
      used[first / 3] = used[second / 3] = 1;
      if (owners) {
        ordered[first / 3] = owners[q / 3];
        ordered[second / 3] = owners[q / 3 + 1];
      }
      continue;
    }
    const at = (base.count + additions.length) / 3;
    if (owners) {
      ordered[at] = owners[q / 3];
      ordered[at + 1] = owners[q / 3 + 1];
    }
    const corners = new Map<number, number>();
    for (let i = q; i < q + 6; i++) {
      const vertex = indices[i]!;
      if (!corners.has(vertex)) {
        corners.set(vertex, vertices.length / stride);
        vertices.push(...data.vertices.subarray(vertex * stride, (vertex + 1) * stride));
      }
      additions.push(corners.get(vertex)!);
    }
  }
  if (owners) part[TRIANGLE_OWNERS] = ordered;
  return {
    removed: removedRuns(used),
    indices: Uint32Array.from(additions),
    vertices: Float32Array.from(vertices),
  };
}

function authoredMeshes(
  base: RegionalArchetype,
  layers: object,
  role: 'exterior' | 'interior',
  model?: CompiledGltf,
) {
  const file = base.files.find((f) => f.role === role + '.glb');
  if (!file && !model) return [];
  const original = file && authored.get(layers)?.get(file.sha256);
  if (!original) throw new Error('Missing authored geometry');
  return original;
}

export function liveQuads(
  identity: Omit<BlockPlacement, 'design' | 'files'>,
  base: RegionalArchetype,
  layers: object,
  geometry: { exterior?: CompiledGltf; interior?: CompiledGltf } | undefined,
  bounds: RegionalArchetype['bounds'],
  buried?: readonly string[],
) {
  const { ticket, slot } = identity;
  const targets: RegionalTarget[] = [];
  const runs: object[] = [];
  const buffers: Uint8Array[] = [];
  // A restore has no geometry override. Within an edit, an absent model clears its role.
  for (const role of ['exterior', 'interior'] as const) {
    if (!geometry) break;
    const model = geometry[role];
    const original = authoredMeshes(base, layers, role, model);
    const meshes = original.map((parts, m) => {
      const mesh = model?.document.meshes?.find((mesh) =>
        mesh.primitives.some((part) =>
          parts.some((source) => source.material === materialKey(model.document, part)),
        ),
      );
      const pending = new Set(mesh?.primitives);
      const primitives = parts.map((source, p) => {
        const part =
          model &&
          [...pending].find((part) => source.material === materialKey(model.document, part));
        if (!model || !part) {
          runs.push({
            role,
            m,
            p,
            count: source.count,
            removed: [0, source.count],
            indices: 0,
            vertices: 0,
            layout: source.layout,
          });
          return { attributes: source.attributes };
        }
        pending.delete(part);
        const data = streams(model, part, model.document.meshes!.indexOf(mesh!), source.frame);
        const { removed, indices, vertices } = difference(source, data, part);
        if (removed.length || indices.length) {
          runs.push({
            role,
            m,
            p,
            count: source.count,
            removed,
            indices: indices.length,
            vertices: vertices.length,
            layout: data.layout,
          });
          buffers.push(new Uint8Array(indices.buffer), new Uint8Array(vertices.buffer));
        }
        return part;
      });
      if (pending.size) throw new Error('Missing placement material');
      return { primitives };
    });
    if (!model) continue;
    if (
      meshes.flatMap((mesh) => mesh.primitives).filter((p) => 'indices' in p).length !==
      (model.document.meshes ?? []).reduce((n, mesh) => n + mesh.primitives.length, 0)
    )
      throw new Error('Missing placement mesh');
    targets.push(
      ...packedTargets({ ...model.document, meshes }, role, role === 'exterior' ? buried : []),
    );
  }
  const encoder = new TextEncoder();
  const design = sha256ByteDigest(encoder.encode(base.files.map((f) => f.sha256).join()));
  const header = encoder.encode(
    JSON.stringify({
      ...ticket,
      slot,
      placement: identity.placement,
      commandId: identity.commandId,
      base: ticket.revision - 1,
      design,
      bounds,
      runs,
    }),
  );
  const start = 4 + Math.ceil(header.length / 4) * 4;
  const bytes = new Uint8Array(start + buffers.reduce((n, b) => n + b.length, 0));
  new DataView(bytes.buffer).setUint32(0, header.length, true);
  bytes.set(header, 4);
  let offset = start;
  for (const b of buffers) {
    bytes.set(b, offset);
    offset += b.length;
  }
  const path = LIVE_QUADS + '/' + ticket.revision + '/' + slot;
  return { targets, bytes, ref: { role: LIVE_QUADS, ...fileRef({ path, bytes }) } };
}
