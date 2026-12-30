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

/** The contract of a block that a model can break. */
type Invariant = 'joint' | 'run' | 'state' | 'proxy';
function requireBlock(value: unknown, invariant: Invariant): asserts value {
  if (!value) throw new Error('Invalid block ' + invariant);
}

const zero: Vec3 = [0, 0, 0];
const one: Vec3 = [1, 1, 1];
const cellFrame = trsMat4([8, 0, 8], [0, 0, 0, 1], [16, 16, 16]);

// The same bind frame drives the local proxy and the rigid index ranges.
// Part zero is fixed. Each other part uses its #4488 channel in bind space.
function blockFrames(doc: GltfDocument, states?: ModelStates) {
  const worlds = worldsOf(doc, true);
  const joints = new Map<string, number>();
  for (const i of worlds.keys()) {
    const id = doc.nodes![i]!.extras?.ashfoxId;
    if (!id) continue;
    requireBlock(!joints.has(id), 'joint');
    joints.set(id, i);
  }
  const joint = (id: string) => {
    const index = joints.get(id);
    requireBlock(index !== undefined, 'joint');
    return index;
  };
  const parts = states?.parts.map((p) => joint(p.joint)) ?? [];
  const driver = driverOf(doc, new Set(parts));
  for (const [i, n] of doc.nodes!.entries())
    if (n.children?.some((child) => parts.includes(child)))
      requireBlock(driver(i) === undefined, 'joint');
  const bind = (i: number) => multiplyMat4(cellFrame, worlds.get(i)!);
  const frames = parts.map((i) => {
    const m = bind(i);
    requireBlock(Math.abs(cofactors3x3(m, 4).det) > 1e-12, 'joint');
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
  for (const [index, world] of links.worlds) {
    const node = doc.nodes![index]!;
    const m = node.mesh;
    if (m === undefined) continue;
    const rest =
      node.skin === undefined ? world : posesOf(doc, bin, doc.skins![node.skin]!, links.worlds)[0]!;
    meshes.push(multiplyMat4(cellFrame, rest));
    for (const [p, prim] of doc.meshes![m]!.primitives.entries()) {
      const groups = primitiveRuns(doc, bin, index, p, prim, links.owner);
      requireBlock(groups, 'run');
      for (const { first, count, driver } of groups) {
        requireBlock(driver !== undefined, 'run');
        runs.push([m, p, first, count, driver]);
        if (driver) used.add(driver);
      }
    }
  }
  requireBlock(runs.length && runs.length <= 65535 && used.size === links.frames.length, 'run');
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
    requireBlock(s.shape === 'box', 'proxy');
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
      'proxy',
    );
    return [...min, ...max] as ModelBlock['boxes'][number];
  });
}

type CellBox = ModelBlock['boxes'][number];

const cornersOf = ([a, b, c, d, e, f]: CellBox): [Vec3, Vec3] => [
  [a, b, c],
  [d, e, f],
];
const cellBox = (points: readonly Vec3[]) => {
  const { min, max } = partBounds(points);
  return [...min, ...max] as CellBox;
};
const hull = (boxes: readonly CellBox[]) => cellBox(boxes.flatMap(cornersOf));
const volumeOf = (boxes: readonly CellBox[]) =>
  boxes.reduce((n, b) => n + (b[3] - b[0]) * (b[4] - b[1]) * (b[5] - b[2]), 0);

/** The split of the boxes along one axis whose two hulls take the least room. */
const fitted = (boxes: readonly CellBox[]) => {
  let best = [hull(boxes)];
  for (const axis of [0, 1, 2]) {
    const sorted = [...boxes].sort((a, b) => a[axis]! + a[axis + 3]! - b[axis]! - b[axis + 3]!);
    for (let at = 1; at < sorted.length; at++) {
      const pair = [hull(sorted.slice(0, at)), hull(sorted.slice(at))];
      if (volumeOf(pair) < volumeOf(best)) best = pair;
    }
  }
  return best;
};

/**
 * The cell proxy of a model that authored none: a cell holds at most two boxes, and the automatic
 * colliders of a prop follow its parts.
 */
export function cellProxy(bytes: Uint8Array, solids: ModelColliderSet): ModelColliderSet {
  const { colliders } = solids;
  if (colliders.length <= 2 && colliders.every((s) => s.shape === 'box')) return solids;
  const parsed = parseGlbContainer<GltfDocument>(bytes);
  requireBlock(parsed, 'run');
  const links = blockFrames(parsed.gltf);
  const cells = colliders.map((s) => {
    const points =
      s.shape === 'box'
        ? [...cubeFaceCorners('north', s.min, s.max), ...cubeFaceCorners('south', s.min, s.max)]
        : s.vertices;
    const bind = links.bind(links.joint(s.bone));
    return cellBox(points.map((v) => transformPointMat4(bind, v)));
  });
  const { bone } = colliders[0]!;
  const back = invertAffineMat4(links.bind(links.joint(bone)));
  return {
    ...solids,
    colliders: fitted(cells).map((b) => ({
      shape: 'box',
      bone,
      ...partBounds(cornersOf(b).map((v) => transformPointMat4(back, v))),
    })),
  };
}

export function compileModelBlock(
  bytes: Uint8Array,
  solids: ModelColliderSet,
  bindings: ReadonlyMap<string, number>,
  states?: ModelStates,
): ModelBlock {
  requireBlock(!states || validModelStates(states), 'state');
  const parsed = parseGlbContainer<GltfDocument>(bytes);
  requireBlock(parsed, 'run');
  requireBlock(solids && solids.colliders.length >= 1 && solids.colliders.length <= 2, 'proxy');
  const { gltf, binChunk } = parsed;
  requireBlock(validSwitchBinding(states, gltf.extras?.ashfox?.hooks?.anchors), 'state');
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
