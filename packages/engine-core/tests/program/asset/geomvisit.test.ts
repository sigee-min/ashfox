import assert from 'node:assert/strict';

import { visitGeometry } from '../../../src/compiler/program/asset/geometryVisit';

interface TreeNode {
  readonly id: string;
  readonly children?: readonly TreeNode[] | null;
}

const tree: readonly TreeNode[] = [
  {
    id: 'a',
    children: [
      { id: 'a1', children: [] },
      { id: 'a2', children: [{ id: 'a2i' }] },
    ],
  },
  { id: 'b', children: null },
];

// 1. Pre-order enter and post-order leave traversal
{
  const events: string[] = [];
  const completed = visitGeometry(tree, {
    childrenOf: (node) => node.children,
    enter: (node) => {
      events.push(`enter:${node.id}`);
    },
    leave: (node) => {
      events.push(`leave:${node.id}`);
    },
  });
  assert.equal(completed, true);
  assert.deepEqual(events, [
    'enter:a',
    'enter:a1',
    'leave:a1',
    'enter:a2',
    'enter:a2i',
    'leave:a2i',
    'leave:a2',
    'leave:a',
    'enter:b',
    'leave:b',
  ]);
}

// 2. Returning false from enter skips children and leave for that node only
{
  const events: string[] = [];
  const completed = visitGeometry(tree, {
    childrenOf: (node) => node.children,
    enter: (node) => {
      events.push(`enter:${node.id}`);
      return node.id !== 'a2';
    },
    leave: (node) => {
      events.push(`leave:${node.id}`);
    },
  });
  assert.equal(completed, true);
  assert.deepEqual(events, [
    'enter:a',
    'enter:a1',
    'leave:a1',
    'enter:a2',
    'leave:a',
    'enter:b',
    'leave:b',
  ]);
}

// 3. shouldContinue returning false stops traversal across recursion and siblings
{
  const visited: string[] = [];
  const completed = visitGeometry(tree, {
    shouldContinue: () => visited.length < 3,
    childrenOf: (node) => node.children,
    enter: (node) => {
      visited.push(node.id);
    },
  });
  assert.equal(completed, false);
  assert.deepEqual(visited, ['a', 'a1', 'a2']);
}
