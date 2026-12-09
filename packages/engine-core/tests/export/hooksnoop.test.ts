import assert from 'node:assert/strict';
import { emptyHooksDocument, type HooksDocument } from '../../src';
import type { GltfDocument, GltfNode } from '../../src/export/targets/gltf/contract';
import { appendHooksToGltfDocument } from '../../src/export/targets/gltf/hooksEmit';

type AppendOptions = Parameters<typeof appendHooksToGltfDocument>[2];

const PARTIAL_HUMANOID = ['right_hand', 'left_hand', 'chest'] as const;
const HUMANOID = [...PARTIAL_HUMANOID, 'head'] as const;
const SCALE_NODE_COUNT = 20_000;

/** Binary-tree scene whose frozen nodes count every shallow copy and child-list read. */
const makeTrackedDocument = (boneNames: readonly string[], nodeCount: number) => {
  const reads = { nodeCopies: 0, childLists: 0 };
  const nodes = Array.from({ length: nodeCount }, (_, index): GltfNode => {
    const name = boneNames[index - 1] ?? `bone_${index}`;
    const children = [index * 2 + 1, index * 2 + 2].filter((child) => child < nodeCount);
    Object.freeze(children);
    const node: GltfNode = {
      name,
      ...(children.length > 0 ? { children } : {}),
      extras: Object.freeze({ ashfoxId: name, ashfoxKind: 'bone' as const }),
    };
    return new Proxy(Object.freeze(node), {
      ownKeys: (target) => {
        reads.nodeCopies += 1;
        return Reflect.ownKeys(target);
      },
      get: (target, key, receiver) => {
        if (key === 'children') reads.childLists += 1;
        return Reflect.get(target, key, receiver);
      },
    });
  });
  const rootNodes = [0];
  const scenes = [Object.freeze({ nodes: rootNodes })];
  Object.freeze(rootNodes);
  Object.freeze(scenes);
  Object.freeze(nodes);
  const document: GltfDocument = Object.freeze({
    asset: { version: '2.0' as const, generator: 'test' },
    scene: 0 as const,
    scenes,
    nodes,
  });
  return { document, reads };
};

// 1. No-op emission returns the input document without copying a node or touching a child list.
const noopCases: readonly {
  readonly label: string;
  readonly bones?: readonly string[];
  readonly hooks?: HooksDocument;
  readonly options?: Partial<AppendOptions>;
}[] = [
  { label: 'absent hooks' },
  { label: 'empty hooks document', hooks: emptyHooksDocument('crate') },
  { label: 'empty rig sockets', options: { rigSockets: [] } },
  { label: 'empty rig contract', options: { rigContract: '' } },
  { label: 'incomplete humanoid', bones: PARTIAL_HUMANOID },
];
for (const { label, bones = [], hooks, options } of noopCases) {
  for (const nodeCount of [0, SCALE_NODE_COUNT]) {
    const { document, reads } = makeTrackedDocument(bones, nodeCount);
    const result = appendHooksToGltfDocument(document, hooks, { unitScale: 1 / 16, ...options });
    assert.equal(result, document, `${label} (${nodeCount} nodes): must return the input document`);
    assert.deepEqual(
      reads,
      { nodeCopies: 0, childLists: 0 },
      `${label} (${nodeCount} nodes): must not copy the scene graph`,
    );
  }
}

// 2. Every emission trigger still works on a detached graph and leaves the frozen input unchanged.
const anchor: HooksDocument['anchors'][number] = {
  id: 'grip',
  schema: 'std.slot',
  bone: 'bone_1',
  position: [0, 4, 0],
  normal: [0, 1, 0],
  rotation: [0, 0, 0],
  space: '3d',
  parent: { kind: 'bone', id: 'bone_1' },
  props: {},
};
const socket = {
  id: 'crest',
  contract: 'ArmorSlot',
  jointId: 'bone_2',
  origin: [0, 4, 0],
  xAxis: [1, 0, 0],
  upAxis: [0, 1, 0],
  zAxis: [0, 0, 1],
} as const;
const emitCases: readonly {
  readonly label: string;
  readonly bones?: readonly string[];
  readonly hooks?: HooksDocument;
  readonly options?: Partial<AppendOptions>;
  readonly appended?: { readonly name: string; readonly parent: string };
}[] = [
  {
    label: 'hook anchor',
    hooks: { ...emptyHooksDocument('crate'), anchors: [anchor] },
    appended: { name: 'anchor_grip', parent: 'bone_1' },
  },
  {
    label: 'rig socket',
    options: { rigSockets: [socket] },
    appended: { name: 'anchor_crest', parent: 'bone_2' },
  },
  { label: 'rig contract', options: { rigContract: 'BossMultiRig' } },
  {
    label: 'complete humanoid',
    bones: HUMANOID,
    appended: { name: 'anchor_main_hand', parent: 'right_hand' },
  },
];
for (const { label, bones = [], hooks, options, appended } of emitCases) {
  const { document } = makeTrackedDocument(bones, 9);
  const before = JSON.stringify(document);
  const result = appendHooksToGltfDocument(document, hooks, { unitScale: 1 / 16, ...options });
  assert.notEqual(result, document, `${label}: must emit a new document`);
  assert.ok(result.extras?.ashfox, `${label}: must emit ashfox extras`);
  assert.equal(JSON.stringify(document), before, `${label}: must not mutate the input`);
  document.nodes.forEach((node, index) => {
    assert.notEqual(result.nodes[index], node, `${label}: node ${index} must be detached`);
    if (!node.children) return;
    assert.notEqual(result.nodes[index]?.children, node.children, `${label}: children ${index}`);
  });
  assert.notEqual(result.scenes[0]?.nodes, document.scenes[0]?.nodes, `${label}: scene roots`);
  if (!appended) continue;
  const childIndex = result.nodes.findIndex((node) => node.name === appended.name);
  assert.ok(childIndex >= document.nodes.length, `${label}: must append ${appended.name}`);
  const parent = result.nodes.find((node) => node.name === appended.parent);
  assert.ok(parent?.children?.includes(childIndex), `${label}: must attach ${appended.name}`);
}
