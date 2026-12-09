import assert from 'node:assert/strict';
import { createProjectDocument } from '../../src/project/create';
import {
  nodeOrigin,
  sealCanonicalBoneFrame,
  type AxisCubeNode,
  type BoneNode,
  type CubeFace,
  type ProjectDocument,
  type SceneNode,
  type TransformChannel,
  type Vec3,
} from '../../src/model';
import { adaptProjectForExport, canonicalProjectFromExportAdapter } from '../../src/export/adapter';
import { validateExportTarget } from '../../src/export/pipeline/validate';
import {
  bakeMirroredBoneFrames,
  unbakeMirroredBoneFrames,
} from '../../src/export/adapter/mirrorBake';

// Fixture: one bone chain where two of every three bones are mirrored. Every bone carries a
// box-UV cube and a channel, and as many unrelated root locators sit outside the chain.
const face = (u: number): CubeFace => ({
  uv: [u, 0, u + 2, 4],
  enabled: true,
  textureId: null,
});
const boneId = (i: number) => `bone_${String(i).padStart(6, '0')}`;

const chainBone = (i: number): BoneNode => {
  const mirrored = i % 3 !== 2;
  const pivot: Vec3 = [(i % 7) - 2.75, i / 4, 1];
  const bone: BoneNode = {
    id: boneId(i),
    name: boneId(i),
    kind: 'bone',
    parentId: i === 0 ? null : boneId(i - 1),
    visible: true,
    transform: {
      position: [(i % 5) / 4, 0, 0],
      rotation: [0, 0, 0],
      scale: [mirrored ? -1 : 1, 1, 1],
      pivot,
    },
    canonicalFrame: {
      origin: [...pivot],
      xAxis: [mirrored ? -1 : 1, 0, 0],
      yAxis: [0, 1, 0],
      zAxis: [0, 0, 1],
      determinant: mirrored ? -1 : 1,
      rotation: [0, 0, 0],
    },
  };
  sealCanonicalBoneFrame(bone);
  return bone;
};

const chainCube = (i: number): AxisCubeNode => ({
  id: `cube_${boneId(i)}`,
  name: 'cube',
  kind: 'cube',
  geometryMode: 'axis-box',
  parentId: boneId(i),
  visible: true,
  transform: {
    position: [0, 0, 0],
    rotation: [0, 15, 5],
    scale: [1, 1, 1],
    pivot: [i % 4, 0, 0],
  },
  bounds: { from: [i % 4, 0, 0], to: [(i % 4) + 1.5, 2, 2] },
  inflate: 0,
  mirror: false,
  boxUv: true,
  uvOffset: [i % 8, 3],
  faces: {
    north: face(0),
    south: face(2),
    east: { ...face(4), rotation: 90, cullFace: 'east' },
    west: face(6),
    up: face(8),
    down: face(10),
  },
});

const chainRig = (size: number): ProjectDocument => {
  const document = createProjectDocument({
    id: 'rig',
    name: 'rig',
    revision: 'r1',
    createdAt: '2026-01-01T00:00:00.000Z',
  });
  const nodes: Record<string, SceneNode> = {};
  const channels: Record<string, TransformChannel> = {};
  // Children precede parents, so the index cannot rely on scene order.
  for (let i = size - 1; i >= 0; i -= 1) {
    const bone = chainBone(i);
    const cube = chainCube(i);
    nodes[cube.id] = cube;
    nodes[bone.id] = bone;
    nodes[`free_${i}`] = {
      id: `free_${i}`,
      name: 'free',
      kind: 'locator',
      parentId: null,
      visible: true,
      transform: {
        position: [1, 0, 0],
        rotation: [0, 0, 0],
        scale: [1, 1, 1],
        pivot: [0, 0, 0],
      },
    };
    channels[bone.id] = {
      id: bone.id,
      targetNodeId: bone.id,
      property: 'rotation',
      keys: [
        {
          id: `key_${i}`,
          timeSeconds: 0,
          value: [1, 2, { kind: 'molang', source: 'q.x' }],
          interpolation: 'linear',
        },
      ],
    };
  }
  return {
    ...document,
    scene: { ...document.scene, nodes },
    animations: {
      swing: {
        id: 'swing',
        name: 'swing',
        durationSeconds: 1,
        fps: 20,
        loop: 'loop',
        triggers: {},
        channels,
      },
    },
  };
};

const mirroredIds = (size: number): string[] =>
  Array.from({ length: size }, (_, i) => i)
    .filter((i) => i % 3 !== 2)
    .map(boneId);

/** World X of a cube's authored low and high sides, walked independently of the bake. */
const worldSides = (document: ProjectDocument, cube: AxisCubeNode): number[] =>
  [cube.bounds.from[0], cube.bounds.to[0]]
    .map((side) => {
      let x = side;
      let parentId = cube.parentId;
      while (parentId !== null) {
        const bone: SceneNode = document.scene.nodes[parentId]!;
        // Bind coordinates are absolute, so a bone scales about its own origin.
        const origin = nodeOrigin(bone)[0];
        x = origin + bone.transform.scale[0] * (x - origin);
        parentId = bone.parentId;
      }
      return x;
    })
    .sort((a, b) => a - b);

// Nested folds keep world geometry, and the record inverts them exactly.
const SIZE = 60;
const rig = chainRig(SIZE);
const bake = bakeMirroredBoneFrames(rig);
assert.deepEqual(bake.bakedBoneIds, mirroredIds(SIZE));
assert.deepEqual(
  Object.keys(bake.cubes),
  Array.from({ length: SIZE }, (_, i) => `cube_${boneId(i)}`),
);
for (let i = 0; i < SIZE; i += 1) {
  const id = `cube_${boneId(i)}`;
  const source = rig.scene.nodes[id] as AxisCubeNode;
  const folded = bake.document.scene.nodes[id] as AxisCubeNode;
  assert.deepEqual(worldSides(bake.document, folded), worldSides(rig, source), id);
  const odd = mirroredIds(i + 1).length % 2 === 1;
  assert.deepEqual(folded.transform.rotation, odd ? [0, -15, -5] : [0, 15, 5], id);
  assert.deepEqual(folded.faces.west.uv, odd ? [6, 0, 4, 4] : [6, 0, 8, 4], id);
  // A channel moves with the folds strictly above its bone.
  const oddAbove = mirroredIds(i).length % 2 === 1;
  assert.deepEqual(
    bake.document.animations['swing']!.channels[boneId(i)]!.keys[0]!.value,
    [1, oddAbove ? -2 : 2, { kind: 'molang', source: oddAbove ? '-(q.x)' : 'q.x' }],
    boneId(i),
  );
}
assert.deepEqual(unbakeMirroredBoneFrames(bake.document, bake.bakedBoneIds, bake.cubes), rig);

// Rounding and overflow: one cube under two nested mirrors, as an actor export sees it.
const nestedPair = (pivots: readonly [number, number], from: Vec3, to: Vec3): ProjectDocument => {
  const base = chainRig(2);
  const nodes: Record<string, SceneNode> = {};
  pivots.forEach((x, i) => {
    const bone = chainBone(i);
    const pivot: Vec3 = [x, 0, 0];
    nodes[bone.id] = {
      ...bone,
      transform: { ...bone.transform, position: [0, 0, 0], pivot },
      canonicalFrame: { ...bone.canonicalFrame!, origin: [...pivot] },
    };
    sealCanonicalBoneFrame(nodes[bone.id] as BoneNode);
  });
  const cube = chainCube(1);
  nodes[cube.id] = {
    ...cube,
    transform: { ...cube.transform, rotation: [0, 0, 0], pivot: [0, 0, 0] },
    bounds: { from, to },
  };
  return { ...base, scene: { ...base.scene, roots: [boneId(0)], nodes }, animations: {} };
};
const pairCubeId = `cube_${boneId(1)}`;
const pairBounds = (document: ProjectDocument) =>
  (document.scene.nodes[pairCubeId] as AxisCubeNode).bounds;

// A flat box just above the validator's minimum span survives the delivery round trip exactly.
const thin = nestedPair([0.1, 0], [0.9, 0, 0], [0.900001, 1, 0]);
const actor = { target: 'bedrock', namespace: 'demo', modelPath: 'main' } as const;
const thinDelivery = adaptProjectForExport(thin, actor);
const validateActor = (document: typeof thinDelivery) =>
  validateExportTarget(document, {
    profileId: 'minecraft.bedrock',
    errorMessage: 'Bedrock export rejected the rig.',
  });
assert.doesNotThrow(() => validateActor(thinDelivery));
assert.deepEqual(thinDelivery.deliveryAdaptation?.mirroredBoneIds, [boneId(0), boneId(1)]);
assert.deepEqual(pairBounds(canonicalProjectFromExportAdapter(thinDelivery)), pairBounds(thin));

// The record never hides delivery geometry that changed after the fold.
const thinCube = thinDelivery.scene.nodes[pairCubeId] as AxisCubeNode;
const { from: thinFrom, to: thinTo } = thinCube.bounds;
const collapsedCube: AxisCubeNode = {
  ...thinCube,
  bounds: { from: thinFrom, to: [thinFrom[0], thinTo[1], thinTo[2]] },
};
const collapsed = {
  ...thinDelivery,
  scene: {
    ...thinDelivery.scene,
    nodes: { ...thinDelivery.scene.nodes, [pairCubeId]: collapsedCube },
  },
};
assert.throws(() => validateActor(collapsed), /must span at least two axes/);

// The composed shift is -2e308, beyond the number range, while every folded coordinate is finite.
const huge = nestedPair([5e307, 1.5e308], [1e308, 0, 0], [1.1e308, 1, 0]);
const hugeBake = bakeMirroredBoneFrames(huge);
const hugeBounds = pairBounds(hugeBake.document);
for (const [actual, expected] of [
  [hugeBounds.from[0], -1e308],
  [hugeBounds.to[0], -9e307],
] as const) {
  assert.ok(Math.abs(actual / expected - 1) < 1e-12, `${actual} folds to ${expected}`);
}
const hugeRestored = unbakeMirroredBoneFrames(
  hugeBake.document,
  hugeBake.bakedBoneIds,
  hugeBake.cubes,
);
assert.deepEqual(pairBounds(hugeRestored), pairBounds(huge));

// An entity-space channel blocks every bone strictly above its target, and only those.
const swing = rig.animations['swing']!;
const blockedAt = 30;
const blocked = bakeMirroredBoneFrames({
  ...rig,
  animations: {
    swing: {
      ...swing,
      channels: {
        ...swing.channels,
        [boneId(blockedAt)]: {
          ...swing.channels[boneId(blockedAt)]!,
          rotationSpace: 'entity',
        },
      },
    },
  },
});
assert.deepEqual(
  blocked.bakedBoneIds,
  mirroredIds(SIZE).filter((id) => id >= boneId(blockedAt)),
);

// Malformed input terminates with an explicit error.
assert.throws(
  () => unbakeMirroredBoneFrames(bake.document, [boneId(0), boneId(0)], bake.cubes),
  /not a folded bone/,
);
const cyclic = {
  ...rig.scene.nodes,
  [boneId(0)]: { ...rig.scene.nodes[boneId(0)]!, parentId: boneId(SIZE - 1) },
};
assert.throws(
  () => bakeMirroredBoneFrames({ ...rig, scene: { ...rig.scene, nodes: cyclic } }),
  /parent cycle/,
);

/** Counts hierarchy-link reads on input nodes and bone-frame rewrites (each seals one frame). */
const countWork = (document: ProjectDocument, run: (counted: ProjectDocument) => void) => {
  let linkReads = 0;
  let frameSeals = 0;
  const nodes = Object.fromEntries(
    Object.entries(document.scene.nodes).map(([id, node]) => [
      id,
      new Proxy(node, {
        get: (target, key, receiver) => {
          if (key === 'parentId') linkReads += 1;
          return Reflect.get(target, key, receiver);
        },
      }),
    ]),
  );
  const seal = WeakMap.prototype.set;
  WeakMap.prototype.set = function count(key, value) {
    frameSeals += 1;
    return seal.call(this, key, value);
  };
  try {
    run({ ...document, scene: { ...document.scene, nodes } });
  } finally {
    WeakMap.prototype.set = seal;
  }
  return { linkReads, frameSeals };
};

// Scale: per-node work stays constant while depth and mirrored-bone count grow together.
for (const size of [300, 3000]) {
  const deep = chainRig(size);
  const folded = bakeMirroredBoneFrames(deep);
  assert.equal(folded.bakedBoneIds.length, (size / 3) * 2);
  const passes = {
    bake: countWork(deep, (counted) => void bakeMirroredBoneFrames(counted)),
    unbake: countWork(
      folded.document,
      (counted) => void unbakeMirroredBoneFrames(counted, folded.bakedBoneIds, folded.cubes),
    ),
  };
  for (const [name, work] of Object.entries(passes)) {
    const nodeCount = size * 3;
    assert.ok(work.linkReads <= nodeCount * 8, `${name} ${size}: ${work.linkReads} link reads`);
    // One seal per fold from above plus one per toggled bone; never one per enclosing mirror.
    assert.equal(work.frameSeals, size - 1 + (size / 3) * 2, `${name} ${size} frame seals`);
  }
  assert.deepEqual(
    unbakeMirroredBoneFrames(folded.document, folded.bakedBoneIds, folded.cubes),
    deep,
  );
}
