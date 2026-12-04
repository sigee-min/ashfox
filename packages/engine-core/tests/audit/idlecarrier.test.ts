import assert from 'node:assert/strict';
import { IDENTITY_TRANSFORM, type AnimationClip, type ProjectDocument } from '../../src';
import { evaluateProductionReadiness } from '../../src/readiness/evaluate';
import { createSceneProject } from '../helpers';

const idleOn = (targetNodeId: string): AnimationClip => ({
  id: 'idle',
  name: 'idle',
  durationSeconds: 1,
  fps: 20,
  loop: 'loop',
  triggers: {},
  channels: {
    sway: {
      id: 'sway',
      targetNodeId,
      property: 'rotation',
      keys: [
        { id: 'k0', timeSeconds: 0, value: [0, 0, 0], interpolation: 'linear' },
        { id: 'k1', timeSeconds: 0.5, value: [0, 0, 5], interpolation: 'linear' },
        { id: 'k2', timeSeconds: 1, value: [0, 0, 0], interpolation: 'linear' },
      ],
    },
  },
});

const base = createSceneProject();
// An empty helper bone (weapon socket with nothing attached) under the root.
const project: ProjectDocument = {
  ...base,
  scene: {
    ...base.scene,
    nodes: {
      ...base.scene.nodes,
      'bone-socket': {
        id: 'bone-socket',
        kind: 'bone',
        name: 'socket',
        parentId: 'bone-root',
        transform: { ...IDENTITY_TRANSFORM, pivot: [0, 8, 0] },
        visible: true,
      },
    },
  },
};

const idleCodes = (target: string): readonly string[] =>
  evaluateProductionReadiness({ ...project, animations: { idle: idleOn(target) } }).findings.map(
    (f) => f.code,
  );

assert.ok(
  idleCodes('bone-socket').includes('production.idle_channels_missing'),
  'an idle that only moves an empty bone shows no motion and must not pass readiness',
);
assert.ok(
  !idleCodes('bone-root').includes('production.idle_channels_missing'),
  'a bone whose subtree carries visible geometry is a valid idle target',
);
assert.ok(
  !idleCodes('cube-body').includes('production.idle_channels_missing'),
  'visible geometry itself is a valid idle target',
);
