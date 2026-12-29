import { requireSimulationModule } from '../../spec/simulation';
type AshfoxHitZoneShape = 'box' | 'capsule' | 'sphere';

export interface AshfoxHitZone {
  readonly id: string;
  readonly bone: string;
  readonly shape: AshfoxHitZoneShape;
  readonly multiplier: number;
  readonly tag: string;
  readonly center: readonly [number, number, number];
  readonly localCenter: readonly [number, number, number];
  readonly size?: readonly [number, number, number];
  readonly min?: readonly [number, number, number];
  readonly max?: readonly [number, number, number];
  readonly radius?: number;
  readonly height?: number;
}

interface PoseExports extends WebAssembly.Exports {
  memory: WebAssembly.Memory;
  pose_bytes(n: number): number;
  pose_input(n: number): number;
  pose_open(doc: number, bin: number): number;
  pose_sample(n: number, controls: number): number;
  pose_hits(): number;
  pose_batch(n: number, zones: number): number;
  pose_clock(seconds: number, duration: number, loop: number): number;
}
interface PoseJoint {
  node: number;
  id: string | null;
  parent: number | null;
  socket: string | null;
  data: {
    aimWeight?: number;
    lookWeight?: number;
    hook?: { props?: { assist?: string; role?: string } };
  } | null;
  rest: { translation: number[]; rotation: number[]; scale: number[] };
}
interface PoseClip {
  name: string;
  duration: number;
  looping: boolean;
  actions: string[];
  extras: Record<string, unknown>;
  tracks: { joint: number; path: string }[];
  paint: [number, { mask: number; value: number }, [number, boolean][]][];
}
interface PoseMetadata {
  skin: number[];
  joints: PoseJoint[];
  clips: PoseClip[];
  bindings: Record<string, number>;
  sockets: Record<string, number>;
  zones: AshfoxHitZone[];
}
export interface AshfoxPoseLayer {
  clip: number;
  seconds: number;
  weight: number;
  loop?: boolean;
  additive?: boolean;
  group?: number;
  selection?: readonly number[];
}
type PoseInputFrame = {
  readonly translation: readonly number[];
  readonly rotation: readonly number[];
};
export type AshfoxPoseGrip = readonly [socket: number, support: readonly number[]];
export type AshfoxPoseReaction = readonly [
  joint: number,
  reference: PoseInputFrame,
  sample: PoseInputFrame,
  weight: number,
];
export interface AshfoxPoseControls {
  aim?: readonly number[];
  look?: readonly number[];
  reactions?: readonly AshfoxPoseReaction[];
  grips?: readonly AshfoxPoseGrip[];
}
export interface AshfoxPose {
  readonly rig: AshfoxPoseRig;
  /** Translation, rotation (xyzw) and scale, ten floats per joint. */
  readonly local: Float32Array;
  /** Column-major model matrices, sixteen floats per joint including sockets. */
  readonly world: Float32Array;
}
export interface AshfoxWorldZone {
  zone: AshfoxHitZone;
  transform: number[];
}
export interface AshfoxPoseRig extends PoseMetadata {
  samples(clips: Uint32Array, seconds: Float64Array, instances?: Float32Array): Float32Array;
  sample(layers: readonly AshfoxPoseLayer[], controls?: AshfoxPoseControls): AshfoxPose;
  query(
    world: Float32Array,
    instance: readonly number[],
    zones: readonly AshfoxHitZone[],
    id?: string,
    bone?: string,
    point?: readonly number[],
  ): [number | null, AshfoxWorldZone[]];
}

let poseClock: PoseExports | undefined;

let clockResult: Float64Array | undefined;
function poseInstance(module: WebAssembly.Module) {
  return new WebAssembly.Instance(module).exports as PoseExports;
}
const poseDecode = new TextDecoder();
const poseEncode = new TextEncoder();
function poseBytes(api: PoseExports, n: number) {
  const ptr = api.pose_bytes(n);
  return new Uint8Array(api.memory.buffer, ptr, n);
}
function poseResult(api: PoseExports, n: number) {
  if (n < 0) throw new RangeError(poseDecode.decode(poseBytes(api, -n)));
  return n;
}
function poseRead<T>(api: PoseExports, n: number): T {
  return JSON.parse(poseDecode.decode(poseBytes(api, poseResult(api, n)))) as T;
}
function poseNumbers(api: PoseExports, n: number) {
  const ptr = api.pose_input(n);
  return new Float64Array(api.memory.buffer, ptr, n);
}
export function poseTime(seconds: number, duration: number, loop: boolean) {
  const api = (poseClock ??= poseInstance(requireSimulationModule()));
  const ptr = poseResult(api, api.pose_clock(seconds, duration, +loop));
  if (clockResult?.buffer !== api.memory.buffer || clockResult.byteOffset !== ptr)
    clockResult = new Float64Array(api.memory.buffer, ptr, 2);
  return clockResult.slice();
}
function poseLayers(api: PoseExports, layers: readonly AshfoxPoseLayer[]) {
  let size = 0;
  for (const layer of layers) size += 7 + (layer.selection?.length ?? 0);
  const input = poseNumbers(api, size);
  let at = 0;
  for (const l of layers) {
    input[at++] = l.clip;
    input[at++] = l.seconds;
    input[at++] = l.weight;
    input[at++] = l.loop ? 1 : 0;
    input[at++] = l.additive ? 1 : 0;
    input[at++] = l.group ?? 0;
    input[at++] = l.selection?.length ?? -1;
    if (l.selection) {
      input.set(l.selection, at);
      at += l.selection.length;
    }
  }
}
function freezePoseData<T>(value: T): T {
  if (value && typeof value === 'object') {
    for (const child of Object.values(value)) freezePoseData(child);
    Object.freeze(value);
  }
  return value;
}
/** Read actor channels from borrowed GLB bytes without resolving images. Samples own their arrays.
 * Release the reader and its samples to reclaim the private WASM instance. */
export function readPoseRig(
  bin: Uint8Array,
  zones: readonly AshfoxHitZone[] = [],
  documentData?: unknown,
): AshfoxPoseRig {
  const api = poseInstance(requireSimulationModule());
  const doc = poseEncode.encode(documentData ? JSON.stringify(documentData) : '');
  const encoded = poseEncode.encode(JSON.stringify(zones));
  const input = poseBytes(api, doc.length + bin.length + encoded.length);
  input.set(doc);
  input.set(bin, doc.length);
  input.set(encoded, doc.length + bin.length);
  const data = freezePoseData(poseRead<PoseMetadata>(api, api.pose_open(doc.length, bin.length)));
  const count = data.joints.length;
  return Object.freeze<AshfoxPoseRig>({
    ...data,
    samples(clips, seconds, instances) {
      const n = clips.length;
      if (seconds.length !== n || (instances && instances.length !== n * 16))
        throw new RangeError('Incomplete pose columns');
      const numbers = poseNumbers(api, n * (instances ? 18 : 2));
      numbers.set(clips);
      numbers.set(seconds, n);
      if (instances) numbers.set(instances, n * 2);
      const ptr = poseResult(api, api.pose_batch(n, Number(!!instances)));
      const stride = count * 26 + (instances ? data.zones.length * 16 : 0);
      return new Float32Array(api.memory.buffer, ptr, n * stride).slice();
    },
    sample(layers, controls) {
      poseLayers(api, layers);
      if (controls) {
        const bytes = poseEncode.encode(JSON.stringify(controls));
        poseBytes(api, bytes.length).set(bytes);
      }
      const ptr = poseResult(api, api.pose_sample(layers.length, controls ? 1 : 0));
      const values = new Float32Array(api.memory.buffer, ptr, count * 26).slice();
      return {
        rig: this,
        local: values.subarray(0, count * 10),
        world: values.subarray(count * 10),
      };
    },
    query(world, instance, hits, id, bone, point) {
      if (instance.length !== 16) throw new RangeError('Expected a 4x4 instance matrix');
      const bytes = poseEncode.encode(JSON.stringify([hits, id, bone, point]));
      poseBytes(api, bytes.length).set(bytes);
      const matrices = poseNumbers(api, world.length + 16);
      matrices.set(instance);
      matrices.set(world, 16);
      return poseRead(api, api.pose_hits());
    },
  });
}
export function evaluatePose(
  rig: AshfoxPoseRig,
  clip: string,
  t: number,
  controls?: AshfoxPoseControls,
) {
  const index = rig.clips.findIndex((c) => c.name === clip || c.actions.includes(clip));
  if (index < 0) throw new Error('Unknown clip ' + clip);
  return rig.sample(
    [{ clip: index, seconds: t, weight: 1, loop: rig.clips[index]!.looping }],
    controls,
  );
}
export function hitzonesAt(pose: AshfoxPose, instance: readonly number[]) {
  return pose.rig.query(pose.world, instance, pose.rig.zones)[1];
}
export function poseHit(
  pose: AshfoxPose,
  instance: readonly number[],
  point: readonly number[],
  id?: string,
  bone?: string,
) {
  const zones = pose.rig.zones;
  const [i] = pose.rig.query(pose.world, instance, zones, id, bone, point);
  return i === null ? undefined : zones[i];
}
