import assert from 'node:assert/strict';
import { IDENTITY_TRANSFORM, type BoneNode } from '../../src/model/scene';
import { createProjectDocument } from '../../src/project/create';
import { collectInspectRefs } from '../../src/project/source/inspect';

const sceneNode = (name: string, index: number): BoneNode => ({
  kind: 'bone',
  id: `node-${index}`,
  name,
  parentId: null,
  transform: { ...IDENTITY_TRANSFORM, position: [index, 1, 0] },
  visible: true,
});

const inspect = (source: string, nodes: readonly BoneNode[]) =>
  collectInspectRefs([{ path: 'scene.ashfox', source }], {
    document: {
      ...createProjectDocument({
        id: 'inspect',
        name: 'Inspect',
        revision: 'test',
        createdAt: '2026-01-01T00:00:00Z',
      }),
      scene: {
        roots: nodes.map((node) => node.id),
        nodes: Object.fromEntries(nodes.map((node) => [node.id, node])),
      },
    },
  });

const ambiguousSource = `ashfox 1
model scene {
  group outer {
    group inner {
      bone tip {}
      bone joint.end {}
    }
  }
}`;

const ambiguityCases = [
  {
    description: 'exact ID outranks exact symbol, and the first exact ID wins',
    names: ['outer.inner.tip', 'rig/outer/inner/tip', 'tip', 'tip'],
    first: 2,
  },
  {
    description: 'exact symbol outranks path and leaf matches',
    names: ['rig/outer/inner/tip', 'rig/tip', 'outer.inner.tip'],
    first: 2,
  },
  {
    description: 'a shortened path outranks a later full path and an earlier leaf match',
    names: ['rig/tip', 'rig/inner/tip', 'outer/inner/tip', 'inner/tip'],
    first: 1,
  },
  {
    description: 'a prefixed full path outranks later exact full and shortened paths',
    names: ['rig/outer/inner/tip', 'outer/inner/tip', 'inner/tip'],
    first: 0,
  },
  {
    description: 'the first slash-delimited leaf match wins',
    names: ['rig/untip', 'rig/tip', 'other/deep/tip'],
    first: 1,
  },
] as const;

for (const { description, names, first } of ambiguityCases) {
  const ref = inspect(ambiguousSource, names.map(sceneNode)).find(
    (entry) => entry.symbol === 'outer.inner.tip',
  );
  assert.equal(ref?.id, `node-${first}`, description);
  assert.deepEqual(ref?.position, [first, 1, 0], description);
}

const dotted = inspect(ambiguousSource, ['rig/end', 'rig/joint.end'].map(sceneNode)).find(
  (entry) => entry.symbol === 'outer.inner.joint.end',
);
assert.equal(dotted?.id, 'node-1', 'leaf fallback uses the original dotted ID');

for (const [nodeCount, referenceCount] of [
  [2048, 256],
  [4096, 512],
] as const) {
  const source = `ashfox 1
model scene {
  group parts {
    ${Array.from({ length: referenceCount }, (_, index) => `bone part_${index} {}`).join('\n')}
  }
}`;
  let nameReads = 0;
  const nodes = Array.from({ length: nodeCount }, (_, index): BoneNode => {
    const match = index - nodeCount + referenceCount;
    const name = match < 0 ? `rig/unused/node_${index}` : `rig/parts/part_${match}`;
    return {
      ...sceneNode(name, index),
      get name() {
        nameReads += 1;
        return name;
      },
    };
  });
  const refs = inspect(source, nodes);
  assert.deepEqual(
    refs.slice(2).map((ref) => ref.id),
    nodes.slice(-referenceCount).map((node) => node.id),
  );
  assert.ok(
    nameReads <= nodeCount * 2,
    `${referenceCount} references read ${nameReads} names for ${nodeCount} scene nodes`,
  );
}
