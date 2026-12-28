/** Regional meshopt views have mixed component types. Three uploads a whole view for
 * each type. Transfer ownership once and bind tightly packed native component planes. */
import * as THREE from 'three';
import type { RegionalArrays, RegionalArrayName } from '../../spec/regionalIndex';
import { threeAdapter } from './adapter';
import { openVoxelRegion } from './voxel/region';

interface Plane {
  name: string;
  array: THREE.TypedArray;
  offset: number;
  stride: number;
  size: number;
  normalized: boolean;
  layers?: number;
  axis?: boolean;
}

interface RegionalSurface {
  name: string;
  planes: Plane[];
}

// Serialized as a worker entry. The same kernel runs in renderer-free hosts.
function encodeRegionalAxes(
  array: THREE.TypedArray,
  offset: number,
  stride: number,
  count: number,
) {
  const codes = new Uint8Array(count);
  for (let i = 0, at = offset; i < count; i++, at += stride) {
    const x = array[at]!,
      y = array[at + 1]!,
      z = array[at + 2]!;
    const value = x || y || z;
    if (Math.abs(value) !== 127 || Math.abs(x) + Math.abs(y) + Math.abs(z) !== 127) return;
    codes[i] = 8 + (x ? 0 : y ? 2 : 4) + Number(value < 0);
  }
  return codes;
}
function checkPlane(
  { array, offset, stride, size, layers, name, normalized }: Plane,
  source: string,
) {
  const count = array.length / stride;
  const terrain = name === 'uv1';
  const kept = layers === undefined ? size : size - 1;
  if (!Number.isSafeInteger(count) || offset < 0 || offset + size > stride || kept < 1)
    throw new Error(source + ': invalid ' + name + ' stride');
  if (
    layers !== undefined &&
    (!normalized ||
      (terrain
        ? !(array instanceof Uint16Array && size === 2)
        : !(array instanceof Uint8Array && size === 4)))
  )
    throw new Error(source + ': invalid layer field');
  return { count, terrain, kept };
}

function packPlane(
  plane: Plane,
  source: string,
  validate: typeof checkPlane,
  encode: typeof encodeRegionalAxes,
): Plane[] {
  const { name, array, offset, stride, normalized, layers, axis, size } = plane;
  const { count, terrain, kept } = validate(plane, source);
  if (axis && normalized && size === 3 && array instanceof Int8Array) {
    const codes = encode(array, offset, stride, count);
    if (codes) return [{ name, array: codes, size: 1, normalized: false, offset: 0, stride: 1 }];
  }
  const Typed = array.constructor as new (length: number) => THREE.TypedArray;
  const values = new Typed(count * kept);
  const layer = layers === undefined ? undefined : new Uint8Array(count);
  for (let i = 0, at = offset; i < count; i++, at += stride) {
    for (let j = 0; j < kept; j++) values[i * kept + j] = array[at + j]!;
    if (layer) {
      const code = array[at + kept]!;
      const id = terrain ? code / 257 : code;
      if (!Number.isInteger(id) || id >= layers!)
        throw new Error(source + ': invalid layer at vertex ' + i);
      layer[i] = id;
    }
  }
  const packed: Plane[] = [
    { name, array: values, size: kept, normalized, offset: 0, stride: kept },
  ];
  if (layer)
    packed.push({
      name: 'ashfoxLayer',
      array: layer,
      size: 1,
      normalized: false,
      offset: 0,
      stride: 1,
    });
  return packed;
}
function packSurface(
  surfaces: RegionalSurface[],
  pack: typeof packPlane,
  validate: typeof checkPlane,
  encode: typeof encodeRegionalAxes,
): RegionalSurface[] {
  return surfaces.map(({ name, planes }) => ({
    name,
    planes: planes.flatMap((field) => pack(field, name, validate, encode)),
  }));
}

function runWorker(
  scope: {
    onmessage: (e: MessageEvent<RegionalSurface[]>) => void;
    postMessage: (value: RegionalSurface[] | string, transfer: Transferable[]) => void;
  },
  convert: typeof packSurface,
  pack: typeof packPlane,
  validate: typeof checkPlane,
  encode: typeof encodeRegionalAxes,
) {
  scope.onmessage = ({ data }) => {
    try {
      const result = convert(data, pack, validate, encode);
      scope.postMessage(
        result,
        result.flatMap((s) => s.planes.map((p) => p.array.buffer as ArrayBuffer)),
      );
    } catch (error) {
      scope.postMessage(String(error), []);
    }
  };
}

const surfaceBuffers = (surfaces: RegionalSurface[]) => {
  const buffers = new Set<ArrayBuffer>();
  for (const surface of surfaces)
    for (const plane of surface.planes) buffers.add(plane.array.buffer as ArrayBuffer);
  return [...buffers];
};

function createPacker() {
  let worker: Worker | undefined;
  let failed: ((error: Error) => void) | undefined;
  const stop = (error: Error) => {
    worker?.terminate();
    worker = undefined;
    failed?.(error);
    failed = undefined;
  };
  function start() {
    const url = URL.createObjectURL(
      new Blob(
        [
          '(',
          runWorker.toString(),
          ')(self,',
          [packSurface, packPlane, checkPlane, encodeRegionalAxes].join(','),
          ')',
        ],
        {
          type: 'text/javascript',
        },
      ),
    );
    try {
      const active = new Worker(url);
      active.onerror = (e) => stop(new Error(e.message));
      return active;
    } finally {
      URL.revokeObjectURL(url);
    }
  }
  return {
    pack(surfaces: RegionalSurface[]) {
      if (typeof Worker === 'undefined')
        return packSurface(surfaces, packPlane, checkPlane, encodeRegionalAxes);
      return new Promise<RegionalSurface[]>((resolve, reject) => {
        worker ??= start();
        failed = reject;
        worker.onmessage = ({ data }: MessageEvent<RegionalSurface[] | string>) => {
          failed = undefined;
          if (typeof data === 'string') reject(new Error(data));
          else resolve(data);
        };
        worker.postMessage(surfaces, surfaceBuffers(surfaces));
      });
    },
    dispose: () => stop(new Error('Regional loader disposed')),
  };
}

function surfaceOf(mesh: THREE.Mesh, arrays: RegionalArrays) {
  const array: RegionalArrayName | undefined = (mesh.material as THREE.Material).userData
    .ashfoxArray;
  const split = array === 'terrain' ? 'uv1' : array === 'archetype' ? 'color' : undefined;
  const planes: Plane[] = [];
  for (const [name, attr] of Object.entries(mesh.geometry.attributes)) {
    const shared = 'data' in attr;
    const axis =
      name === 'normal' &&
      (array !== undefined || (mesh.material as THREE.Material).name === 'world_water');
    if (!shared && name !== split && !axis) continue;
    planes.push({
      name,
      axis,
      array: attr.array,
      offset: shared ? attr.offset : 0,
      stride: shared ? attr.data.stride : attr.itemSize,
      size: attr.itemSize,
      normalized: attr.normalized,
      layers: name === split ? arrays[array!]!.layers.length : undefined,
    });
  }
  return { name: mesh.name, planes };
}

export function regionalGeometry(arrays: RegionalArrays) {
  const bridge = threeAdapter().loader;
  const loader = bridge.createGltfLoader();
  bridge.attachMeshopt(loader);
  const packer = createPacker();
  const life = new AbortController();
  const read = async (bytes: Uint8Array<ArrayBuffer>, signal?: AbortSignal) => {
    life.signal.throwIfAborted();
    signal?.throwIfAborted();
    const gltf = await loader.parseAsync!(
      bytes.byteLength === bytes.buffer.byteLength ? bytes.buffer : bytes.slice().buffer,
      '',
    );
    life.signal.throwIfAborted();
    signal?.throwIfAborted();
    gltf.scene.updateMatrixWorld(true);
    const meshes: THREE.Mesh[] = [];
    const unique = new Map<THREE.BufferGeometry, RegionalSurface>();
    gltf.scene.traverse((node) => {
      const object = node as THREE.Mesh;
      if (!object.isMesh) return;
      meshes.push(object);
      if (!unique.has(object.geometry)) unique.set(object.geometry, surfaceOf(object, arrays));
    });
    const packed = await packer.pack([...unique.values()]);
    let at = 0;
    for (const geometry of unique.keys()) {
      for (const { name, array, size, normalized } of packed[at++]!.planes) {
        const attribute = new THREE.BufferAttribute(array, size, normalized);
        if (name === 'ashfoxLayer') attribute.gpuType = THREE.IntType;
        geometry.setAttribute(name, attribute);
      }
    }
    return { gltf, meshes };
  };
  // A queued read holds only its transport bytes. At most one decoded file and its
  // packed result coexist per reader, irrespective of how many placements arrive.
  let tail = Promise.resolve();
  const openVoxels: typeof openVoxelRegion = async (...args) => {
    life.signal.throwIfAborted();
    const result = await openVoxelRegion(...args);
    if (life.signal.aborted) result.runtime.dispose();
    life.signal.throwIfAborted();
    result.runtime.retainUntil(life.signal);
    return result;
  };
  return {
    openVoxels,
    read(bytes: Uint8Array<ArrayBuffer>, signal?: AbortSignal) {
      const result = tail.then(() => read(bytes, signal));
      tail = result.then(
        () => {},
        () => {},
      );
      return result;
    },
    dispose() {
      life.abort();
      packer.dispose();
    },
  };
}
