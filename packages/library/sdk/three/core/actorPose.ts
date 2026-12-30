import { installedSimulationModule, installSimulationModule } from '../../spec/simulation';
import { sdkModuleBaseUrl } from './adapter';
import * as THREE from 'three';
import type { LiveChannel, PoseOwner } from '../../language/poseBindings';
import type { AshfoxReactionJoint, AshfoxHitZone } from './types';
import type { ThreeGltfParser, ThreeGltfLoaderPlugin } from './adapter';
import {
  readPoseRig,
  type AshfoxPoseRig,
  type AshfoxPoseReaction,
  type AshfoxPoseGrip,
  type AshfoxPoseLayer,
  type AshfoxPose,
} from './pose';

export const actorAllows = (owner: PoseOwner | undefined, channel: LiveChannel) =>
  !owner || (!owner.terminal && owner.allow.includes(channel));

export const poseSources: WeakMap<THREE.AnimationClip, AshfoxPoseRig['clips'][number]> =
  new WeakMap();
export const templatePoses = new WeakMap<
  THREE.Object3D,
  { rig: AshfoxPoseRig; animations: THREE.AnimationClip[] }
>();
export function actorAnimation(source: AshfoxPoseRig['clips'][number]) {
  const clip = new THREE.AnimationClip(source.name, source.duration, []);
  clip.userData = source.extras;
  poseSources.set(clip, source);
  return clip;
}
export function actorRigPlugin(
  parser: ThreeGltfParser,
  fetchFn?: typeof fetch,
): ThreeGltfLoaderPlugin {
  const name = 'ASHFOX_actor_pose';
  let rig: AshfoxPoseRig;
  const plugin = {
    name,
    async beforeRoot() {
      await loadPoseModule(fetchFn);
      const bin = parser.extensions.KHR_binary_glTF?.body as ArrayBuffer | undefined;
      rig = readPoseRig(bin ? new Uint8Array(bin) : new Uint8Array(), [], parser.json);
    },
    loadAnimation(index: number) {
      return Promise.resolve(actorAnimation(rig.clips[index]!));
    },
    async afterRoot(result: { scene: THREE.Object3D; animations: THREE.AnimationClip[] }) {
      templatePoses.set(result.scene, { rig, animations: result.animations });
    },
  };
  return plugin;
}

const poseTrackPaths = new Map([
  ['position', 'translation'],
  ['quaternion', 'rotation'],
  ['scale', 'scale'],
]);
// Host-created Three tracks have no GLB. Present their typed arrays to the same
// accessor reader as the binary chunk, once when the template is bound.
function programmaticRig(root: THREE.Object3D, clips: readonly THREE.AnimationClip[]) {
  const nodes: object[] = [];
  const index = new Map<THREE.Object3D, number>();
  const targets = new Map<string, number>();
  root.traverse((n) => {
    index.set(n, index.size);
    targets.set(n.name || n.uuid, index.get(n)!);
  });
  for (const [node] of index) {
    nodes.push({
      ...(node === root
        ? {}
        : {
            translation: node.position.toArray(),
            rotation: node.quaternion.toArray(),
            scale: node.scale.toArray(),
          }),
      children: node.children.map((c) => index.get(c)),
      extras: node.userData,
    });
  }
  const bufferViews: object[] = [],
    accessors: object[] = [],
    values: number[] = [];
  const append = (array: ArrayLike<number>, width: number) => {
    const byteOffset = values.length * 4;
    for (let i = 0; i < array.length; i++) values.push(array[i]!);
    bufferViews.push({ buffer: 0, byteOffset, byteLength: array.length * 4 });
    return (
      accessors.push({
        bufferView: bufferViews.length - 1,
        componentType: 5126,
        count: array.length / width,
        type: width === 1 ? 'SCALAR' : width === 4 ? 'VEC4' : 'VEC3',
      }) - 1
    );
  };
  const animations = clips.map((clip) => {
    const channels: object[] = [],
      samplers: object[] = [];
    for (const track of clip.tracks) {
      const parsed = THREE.PropertyBinding.parseTrackName(track.name);
      const node = targets.get(parsed.nodeName);
      if (node === undefined) continue;
      const path = poseTrackPaths.get(parsed.propertyName);
      if (!path) throw new Error('Unsupported track ' + track.name);
      const sampler =
        samplers.push({
          input: append(track.times, 1),
          output: append(track.values, track.getValueSize()),
          interpolation: track.getInterpolation() === THREE.InterpolateDiscrete ? 'STEP' : 'LINEAR',
        }) - 1;
      channels.push({ sampler, target: { node, path } });
    }
    return {
      name: clip.name,
      extras: {
        ashfoxDurationSeconds: clip.duration,
        ashfoxLoop: 'once',
        ashfoxActions: [],
        ...clip.userData,
        ashfoxCues: undefined,
      },
      channels,
      samplers,
    };
  });
  const rig = readPoseRig(new Uint8Array(new Float32Array(values).buffer), [], {
    nodes,
    accessors,
    bufferViews,
    animations,
  });
  clips.forEach((clip, i) => poseSources.set(clip, rig.clips[i]!));
  return rig;
}
export function actorRig(
  scene: THREE.Object3D,
  root: THREE.Object3D,
  clips: readonly THREE.AnimationClip[],
) {
  const loaded = templatePoses.get(scene);
  if (loaded) return loaded.rig;
  if (!clips.length) return;
  return programmaticRig(root, clips);
}

type ReactionInput = [number, AshfoxPoseReaction[1], AshfoxPoseReaction[2]];
function bindReactions(
  rig: AshfoxPoseRig | undefined,
  samples: readonly AshfoxReactionJoint[],
): ReactionInput[] {
  if (new Set(samples.map((s) => s.joint)).size !== samples.length)
    throw new Error('Duplicate reaction joint');
  return samples.map(({ joint, sample, reference }) => {
    const i = rig?.bindings[joint];
    if (i === undefined || !rig) throw new Error('Expected a reaction joint: ' + joint);
    const rest = rig.joints[i]!.rest;
    const ref = reference?.rotation ?? new THREE.Quaternion().fromArray(rest.rotation);
    const origin = reference?.position?.toArray() ?? rest.translation;
    const translation = sample.position?.toArray() ?? origin;
    if (
      Math.abs(ref.lengthSq() - 1) >= 1e-5 ||
      Math.abs(sample.rotation.lengthSq() - 1) >= 1e-5 ||
      ![...origin, ...translation, ...ref.toArray(), ...sample.rotation.toArray()].every(
        Number.isFinite,
      )
    )
      throw new RangeError('Invalid reaction transform');
    return [
      i,
      { translation: origin, rotation: ref.toArray() },
      { translation, rotation: sample.rotation.toArray() },
    ];
  });
}
function actorControls(rig: AshfoxPoseRig | undefined) {
  const canAim = rig?.joints.some((j) => j.data?.aimWeight || j.data?.lookWeight);
  let turn: number[] | undefined;
  const reactions = new Map<string, { weight: number; deltas: ReactionInput[] }>();
  return {
    reaction(id: string) {
      if (!id) throw new Error('Empty reaction ID');
      let c = reactions.get(id);
      if (!c) {
        c = { weight: 0, deltas: [] };
        reactions.set(id, c);
      }
      const channel = c;
      return {
        set weight(w: number) {
          channel.weight = w;
        },
        bind(samples: readonly AshfoxReactionJoint[], weight: number) {
          channel.deltas = bindReactions(rig, samples);
          channel.weight = weight;
        },
      };
    },
    setAim(y: number, p: number, ly = 0, lp = 0) {
      if (![y, p, ly, lp].every(Number.isFinite)) throw new RangeError('Invalid aim');
      if (!canAim && [y, p, ly, lp].some(Boolean)) throw new Error('Rig has no aim joints');
      turn = [y, p, ly, lp];
    },
    clear() {
      turn = undefined;
      reactions.clear();
    },
    input(owner: PoseOwner | undefined, grips: AshfoxPoseGrip[]) {
      if (!turn && !reactions.size && !grips.length) return;
      const samples: AshfoxPoseReaction[] = [];
      for (const id of [...reactions.keys()].sort()) {
        const c = reactions.get(id)!;
        if (c.weight && actorAllows(owner, ('reaction:' + id) as LiveChannel))
          for (const d of c.deltas) samples.push([...d, c.weight]);
      }
      const angles = actorAllows(owner, 'aim') ? turn : undefined;
      return {
        aim: angles?.slice(0, 2),
        look: angles?.slice(2),
        reactions: samples,
        grips,
      };
    },
  };
}

// Synchronized instances can apply the same immutable sample. Controls and
// layered blends remain instance-specific. No playback cursor lives here.
const sharedFrame = new WeakMap<
  AshfoxPoseRig,
  { clip: number; seconds: number; loop: boolean | undefined; pose: AshfoxPose }
>();
function instanceFrame(
  rig: AshfoxPoseRig,
  layers: AshfoxPoseLayer[],
  controls: ReturnType<ReturnType<typeof actorControls>['input']>,
) {
  const single = layers.length === 1 ? layers[0] : undefined;
  if (controls || !single || single.additive || single.selection || single.weight !== 1)
    return rig.sample(layers, controls);
  const { clip, seconds, loop } = single;
  const frame = sharedFrame.get(rig);
  if (frame?.clip === clip && frame.seconds === seconds && frame.loop === loop) return frame.pose;
  const pose = rig.sample(layers);
  sharedFrame.set(rig, { clip, seconds, loop, pose });
  return pose;
}
function colliderInput(rig: AshfoxPoseRig, instance: THREE.Object3D, collider: unknown) {
  const rec = collider as {
    object?: THREE.Object3D;
    point?: THREE.Vector3 | number[];
    isObject3D?: boolean;
  } | null;
  const obj = rec?.object ?? (rec?.isObject3D ? (collider as THREE.Object3D) : undefined);
  let id = typeof collider === 'string' ? collider : undefined,
    bone = id;
  for (let n: THREE.Object3D | null = obj ?? null; n; n = n.parent) {
    id ??=
      n.userData.ashfox?.hitzone?.id ??
      (n.name.startsWith('hitzone_') ? n.name.slice(8) : undefined);
    const candidate = n.userData.ashfoxId ?? n.userData.ashfox?.id ?? n.name;
    if (rig.bindings[candidate] !== undefined) bone ??= candidate;
    if (n === instance) break;
  }
  const pt = rec?.point ?? obj?.getWorldPosition(new THREE.Vector3());
  return { id, bone, pt };
}
function applyActorLocals(
  bound: (THREE.Object3D | undefined)[],
  root: THREE.Object3D,
  a: Float32Array,
) {
  for (let i = 0; i < bound.length; i++) {
    const node = bound[i];
    if (!node || node === root) continue;
    const at = i * 10,
      q = node.quaternion;
    node.position.fromArray(a, at);
    if (q.x !== a[at + 3] || q.y !== a[at + 4] || q.z !== a[at + 5] || q.w !== a[at + 6])
      q.fromArray(a, at + 3);
    node.scale.fromArray(a, at + 7);
  }
}
export function createActorPose(
  rig: AshfoxPoseRig | undefined,
  all: ReadonlyMap<string, THREE.Object3D>,
  root: THREE.Object3D,
) {
  const controls = actorControls(rig);
  const bound = rig?.joints.map((j) => (j.id ? all.get(j.id) : undefined));
  let current: AshfoxPose | undefined;
  return {
    ...controls,
    get rig() {
      return rig;
    },
    replace(next: AshfoxPoseRig) {
      rig = next;
      current = undefined;
    },
    apply(layers: AshfoxPoseLayer[], owner: PoseOwner | undefined, grips: AshfoxPoseGrip[]) {
      if (!rig || !bound) return;
      current = instanceFrame(rig, layers, controls.input(owner, grips));
      applyActorLocals(bound, root, current.local);
    },
    hit(instance: THREE.Object3D, zones: readonly AshfoxHitZone[] | undefined, collider: unknown) {
      if (!zones?.length || !rig) return;
      const pose = current ?? rig.sample([]);
      const { id, bone, pt } = colliderInput(rig, instance, collider);
      instance.updateWorldMatrix(true, false);
      const [i] = rig.query(
        pose.world,
        instance.matrixWorld.elements,
        zones,
        id,
        bone,
        Array.isArray(pt) ? pt : pt?.toArray(),
      );
      if (i !== null) return zones[i];
      if (typeof collider === 'string')
        return zones.find((z) => z.tag === collider || 'hitzone_' + z.id === collider);
      return undefined;
    },
  };
}

let posePending: Promise<void> | undefined;
/** Await before synchronous actor, crowd or rig construction. Runtime loaders do this automatically. */
export async function loadPoseModule(fetchFn: typeof fetch = fetch) {
  if (installedSimulationModule()) return;
  const file = 'ashfox-voxel.wasm';
  const url = URL.canParse(file, sdkModuleBaseUrl) ? new URL(file, sdkModuleBaseUrl).href : file;
  return (posePending ??= fetchFn(url)
    .then(async (r) => {
      if (!r.ok) throw new Error('Cannot load ' + url);
      installSimulationModule(await WebAssembly.compile(await r.arrayBuffer()));
    })
    .finally(() => {
      posePending = undefined;
    }));
}
