import type { ModelBlock, ModelStates } from '../../../../../../library/sdk/spec/gameNested';
import {
  validModelStates,
  validSwitchBinding,
} from '../../../../../../library/sdk/spec/gameManifest';
import { driverOf, posesOf, primitiveRuns, worldsOf } from '../world/regional/maps';
import {
  cofactors3x3,
  invertAffineMat4,
  multiplyMat4,
  transformPointMat4,
  trsMat4,
  type Mat4,
} from '../../../../math/affine';
import { quatFromEulerXyzDeg } from '../../../../animation/quat';
import { partBounds, type ModelColliderSet } from '../../../../model/collider';
import { cubeFaceCorners } from '../../../../model/faceTexel';
import type { Vec3 } from '../../../../model/identity';
import type { GltfDocument } from '../contract';
import { parseGlbContainer } from './glb';

function requireBlock(value: unknown): asserts value {
  if (!value) throw new Error('Invalid rigid block geometry, state or collision proxy');
}

const zero: Vec3 = [0, 0, 0];
const one: Vec3 = [1, 1, 1];
const cellFrame = trsMat4([8, 0, 8], [0, 0, 0, 1], [16, 16, 16]);

// The same bind frame drives the local proxy and the rigid index ranges.
// Part zero is fixed. Each other part uses its #4488 channel in bind space.
function blockFrames(doc: GltfDocument, states?: ModelStates) {
  const worlds = worldsOf(doc);
  const joints = new Map<string, number>();
  for (const i of worlds.keys()) {
    const id = doc.nodes![i]!.extras?.ashfoxId;
    if (!id) continue;
    requireBlock(!joints.has(id));
    joints.set(id, i);
  }
  const joint = (id: string) => {
    const index = joints.get(id);
    requireBlock(index !== undefined);
    return index;
  };
  const parts = states?.parts.map((p) => joint(p.joint)) ?? [];
  const driver = driverOf(doc, new Set(parts));
  for (const [i, n] of doc.nodes!.entries())
    if (n.children?.some((child) => parts.includes(child))) requireBlock(driver(i) === undefined);
  const bind = (i: number) => multiplyMat4(cellFrame, worlds.get(i)!);
  const frames = parts.map((i) => {
    const m = bind(i);
    requireBlock(Math.abs(cofactors3x3(m, 4).det) > 1e-12);

    return m;
  });
  const owner = (i: number) => parts.indexOf(driver(i) ?? -1) + 1;
  return { worlds, joint, frames, owner, bind };
}

// The exporter folds position dequantization into inverse binds for a skin
// and into node TRS for a static mesh. Publish the resolved transform once.
function rigidRuns(doc: GltfDocument, bin: Uint8Array, links: ReturnType<typeof blockFrames>) {
  const runs: ModelBlock['runs'][number][] = [];
  const meshes: Mat4[] = [];
  const used = new Set<number>();
  const tiered = doc.nodes!.some((n) => n.extras?.ashfoxTier === 0);
  for (const [index, world] of links.worlds) {
    const node = doc.nodes![index]!;
    const m = node.mesh;
    if (m === undefined || (tiered && node.extras?.ashfoxTier !== 0)) continue;
    const rest =
      node.skin === undefined ? world : posesOf(doc, bin, doc.skins![node.skin]!, links.worlds)[0]!;
    meshes.push(multiplyMat4(cellFrame, rest));
    for (const [p, prim] of doc.meshes![m]!.primitives.entries()) {
      const groups = primitiveRuns(doc, bin, index, p, prim, links.owner);
      requireBlock(groups);
      for (const { first, count, driver } of groups) {
        requireBlock(driver !== undefined);
        runs.push([m, p, first, count, driver]);
        if (driver) used.add(driver);
      }
    }
  }
  requireBlock(runs.length && runs.length <= 65535 && used.size === links.frames.length);
  return { runs, meshes };
}

function heldTransforms(frames: Mat4[], values: readonly number[], states?: ModelStates) {
  return frames.map((bind, i) => {
    const motion = states!.parts[i]!.motion;
    const delta: [number, number, number] = [0, 0, 0];
    const slide = motion.startsWith('slide');
    delta['xyz'.indexOf(motion.slice(-1))] = values[i]! / (slide ? 16 : 1);
    const local = trsMat4(slide ? delta : zero, quatFromEulerXyzDeg(slide ? zero : delta), one);
    return multiplyMat4(multiplyMat4(bind, local), invertAffineMat4(bind));
  });
}

function heldBoxes(solids: ModelColliderSet, links: ReturnType<typeof blockFrames>, held: Mat4[]) {
  return solids.colliders.map((s) => {
    requireBlock(s.shape === 'box');
    const joint = links.joint(s.bone);
    const part = links.owner(joint);
    const bind = links.bind(joint);
    const frame = part ? multiplyMat4(held[part - 1]!, bind) : bind;
    const points = [
      ...cubeFaceCorners('north', s.min, s.max),
      ...cubeFaceCorners('south', s.min, s.max),
    ];
    const { min, max } = partBounds(points.map((v) => transformPointMat4(frame, v)));
    requireBlock(
      min.every((v, i) => Number.isFinite(v) && Number.isFinite(max[i]!) && v < max[i]!),
    );
    return [...min, ...max] as ModelBlock['boxes'][number];
  });
}

export function compileModelBlock(
  bytes: Uint8Array,
  solids: ModelColliderSet,
  bindings: ReadonlyMap<string, number>,
  states?: ModelStates,
): ModelBlock {
  requireBlock(!states || validModelStates(states));
  const parsed = parseGlbContainer<GltfDocument>(bytes);
  requireBlock(parsed && solids && solids.colliders.length >= 1 && solids.colliders.length <= 2);
  const { gltf, binChunk } = parsed;
  requireBlock(validSwitchBinding(states, gltf.extras?.ashfox?.hooks?.anchors));
  const links = blockFrames(gltf, states);
  const poses = states
    ? [...states.poses].sort((a, b) => a.code - b.code)
    : [{ code: 0, values: [] }];
  const boxes = poses.flatMap(({ values }) =>
    heldBoxes(solids, links, heldTransforms(links.frames, values, states)),
  );
  const cues =
    states?.transitions.map((edge) =>
      edge.cues.map((cue) => {
        const id = bindings.get(cue.name);
        if (id === undefined) throw new Error('Unresolved one-shot ' + cue.kind + ' ' + cue.name);
        return id;
      }),
    ) ?? [];
  return {
    cues,
    mask: poses.reduce((m, p) => m | (1 << p.code), 0),
    boxes,
    frames: links.frames,
    ...rigidRuns(gltf, binChunk, links),
  };
}
