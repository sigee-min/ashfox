import assert from 'node:assert/strict';
import { emptyHooksDocument, type HooksDocument } from '../../src';
import { quatFromMat4 } from '../../src/animation/quat';
import type { GltfDocument, GltfNode } from '../../src/export/targets/gltf/contract';
import { appendHooksToGltfDocument } from '../../src/export/targets/gltf/hooksEmit';
import { multiplyMat4, trsMat4 } from '../../src/export/targets/gltf/mesh/transform';
import { canonicalQuaternionFromEuler } from '../../src/model/transform';

const SIN45 = Math.SQRT1_2;

const near = (a: number, b: number, label: string, eps = 1e-5): void =>
  assert.ok(Math.abs(a - b) <= eps, `${label}: ${a} != ${b}`);

const assertQuatNear = (
  a: readonly [number, number, number, number],
  b: readonly [number, number, number, number],
  label: string,
): void => {
  const same = [0, 1, 2, 3].every((i) => Math.abs(a[i]! - b[i]!) <= 1e-5);
  const neg = [0, 1, 2, 3].every((i) => Math.abs(a[i]! + b[i]!) <= 1e-5);
  assert.ok(same || neg, `${label}: [${a.join(', ')}] != ±[${b.join(', ')}]`);
};

const makeRotatedRigDoc = (): GltfDocument =>
  ({
    asset: { version: '2.0', generator: 'test' },
    scene: 0 as const,
    scenes: [{ nodes: [0] }],
    nodes: [
      { name: 'root', children: [1, 2], extras: { ashfoxId: 'root', ashfoxKind: 'bone' as const } },
      {
        name: 'head',
        translation: [0, 2, 0] as [number, number, number],
        rotation: [0, 0, SIN45, SIN45] as [number, number, number, number],
        extras: { ashfoxId: 'head', ashfoxKind: 'bone' as const },
      },
      { name: 'chest', extras: { ashfoxId: 'chest', ashfoxKind: 'bone' as const } },
    ] as GltfNode[],
  }) as GltfDocument;

// 1. Rotated parent bone (+90 deg Z at [0, 2, 0]m) with nonzero, rotated socket frame (+90 deg Y at [0, 4, 0]u):
//    both GLB node world transform and extras.ashfox.hooks.anchors metadata derive from the exact same composed pose.
const rotatedSocket = {
  id: 'armor_crest',
  contract: 'ArmorSlot',
  jointId: 'head',
  origin: [0, 4, 0] as const,
  xAxis: [0, 0, -1] as const,
  upAxis: [0, 1, 0] as const,
  zAxis: [1, 0, 0] as const,
};
const out = appendHooksToGltfDocument(makeRotatedRigDoc(), undefined, {
  unitScale: 1 / 16,
  rigContract: 'BossMultiRig',
  rigSockets: [rotatedSocket],
});
const headNode = out.nodes[1]!;
const crestIdx = out.nodes.findIndex((n) => n.name === 'anchor_armor_crest');
assert.ok(crestIdx >= 0 && headNode.children?.includes(crestIdx));
const crestNode = out.nodes[crestIdx]!;
const headWorld = trsMat4(headNode.translation!, headNode.rotation!, [1, 1, 1]);
const nodeLocal = trsMat4(
  crestNode.translation ?? [0, 0, 0],
  crestNode.rotation ?? [0, 0, 0, 1],
  [1, 1, 1],
);
const nodeWorld = multiplyMat4(headWorld, nodeLocal);
const hookAnchor = out.extras?.ashfox?.hooks?.anchors.find((a) => a.id === 'armor_crest');
assert.ok(hookAnchor, 'missing hook metadata for armor_crest');
// Expected world position: head [0, 2, 0]m + Rz(+90 deg) * [0, 0.25, 0]m = [-0.25, 2, 0]m = [-4, 32, 0]u.
near(nodeWorld[12]!, -0.25, 'node world x');
near(nodeWorld[13]!, 2, 'node world y');
near(nodeWorld[14]!, 0, 'node world z');
near(hookAnchor.position[0] / 16, nodeWorld[12]!, 'hook vs node world x');
near(hookAnchor.position[1] / 16, nodeWorld[13]!, 'hook vs node world y');
near(hookAnchor.position[2] / 16, nodeWorld[14]!, 'hook vs node world z');
const nodeWorldQuat = quatFromMat4(nodeWorld);
const hookWorldQuat = canonicalQuaternionFromEuler([
  hookAnchor.rotation[0],
  hookAnchor.rotation[1],
  hookAnchor.rotation[2],
]);
assertQuatNear(hookWorldQuat, nodeWorldQuat, 'hook vs node world rotation');

// 2. Reusing an already-emitted matching declared socket succeeds with zero duplicates.
const matchingHooks: HooksDocument = {
  ...emptyHooksDocument('boss'),
  anchors: [hookAnchor],
};
const reused = appendHooksToGltfDocument(makeRotatedRigDoc(), matchingHooks, {
  unitScale: 1 / 16,
  rigContract: 'BossMultiRig',
  rigSockets: [rotatedSocket],
});
assert.equal(
  reused.nodes.filter((n) => n.name === 'anchor_armor_crest').length,
  1,
  'matching declared socket must be reused without duplication',
);
assert.equal(
  reused.extras?.ashfox?.hooks?.anchors.filter((a) => a.id === 'armor_crest').length,
  1,
  'matching declared socket must not duplicate hook entry',
);
assert.deepEqual(reused.scenes[0]?.extras?.ashfox?.rig, {
  contract: 'BossMultiRig',
  slots: ['armor_crest'],
});

// 2b. Pre-existing matching socket node in input GLB with no supplied hooks document is reused
//     and still recorded in canonical hooks + extras.ashfox.rig.slots with zero duplicates.
const prePopulatedDoc: GltfDocument = {
  ...makeRotatedRigDoc(),
  nodes: [
    ...makeRotatedRigDoc().nodes.map((n, i) => (i === 1 ? { ...n, children: [3] } : n)),
    { ...crestNode },
  ],
};
const reusedNoHooks = appendHooksToGltfDocument(prePopulatedDoc, undefined, {
  unitScale: 1 / 16,
  rigContract: 'BossMultiRig',
  rigSockets: [rotatedSocket],
});
assert.equal(
  reusedNoHooks.nodes.filter((n) => n.name === 'anchor_armor_crest').length,
  1,
  'pre-existing matching socket node must be reused without duplicating GLB node',
);
const reusedAnchors = reusedNoHooks.extras?.ashfox?.hooks?.anchors ?? [];
assert.equal(
  reusedAnchors.filter((a) => a.id === 'armor_crest').length,
  1,
  'pre-existing matching socket node must be recorded once in hooks.anchors',
);
assert.deepEqual(reusedNoHooks.scenes[0]?.extras?.ashfox?.rig, {
  contract: 'BossMultiRig',
  slots: ['armor_crest'],
});
assert.deepEqual(reusedNoHooks.extras?.ashfox?.rig, {
  contract: 'BossMultiRig',
  slots: ['armor_crest'],
});

// 3. Conflicting explicit anchor colliding with a declared socket name fails closed across schema, parent, and pose.
const conflictCases: readonly { readonly label: string; readonly anchor: typeof hookAnchor }[] = [
  {
    label: 'different schema',
    anchor: { ...hookAnchor, schema: 'std.slot' },
  },
  {
    label: 'different parent bone',
    anchor: { ...hookAnchor, bone: 'chest', parent: { kind: 'bone', id: 'chest' } },
  },
  {
    label: 'different pose',
    anchor: { ...hookAnchor, position: [0, 16, 0] },
  },
  {
    label: 'different contract',
    anchor: { ...hookAnchor, props: { contract: 'WrongContract' } },
  },
];
for (const { label, anchor } of conflictCases) {
  assert.throws(
    () =>
      appendHooksToGltfDocument(
        makeRotatedRigDoc(),
        { ...emptyHooksDocument('boss'), anchors: [anchor] },
        {
          unitScale: 1 / 16,
          rigContract: 'BossMultiRig',
          rigSockets: [rotatedSocket],
        },
      ),
    /conflicts with declared rig socket/,
    `expected fail-closed collision for ${label}`,
  );
}
