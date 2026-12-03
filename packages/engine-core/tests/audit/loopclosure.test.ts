import assert from 'node:assert/strict';
import type { AnimationClip, ProjectDocument } from '../../src';
import { createProjectDocument } from '../../src/project/create';
import { evaluateAnimationReadiness } from '../../src/readiness/animation';

const fullTurnClip = (id: string, name: string): AnimationClip => ({
  id,
  name,
  durationSeconds: 2,
  fps: 20,
  loop: 'loop',
  triggers: {},
  channels: {
    spin: {
      id: 'spin',
      targetNodeId: 'node-body',
      property: 'rotation',
      keys: [
        { id: 'k0', timeSeconds: 0, value: [0, 0, 0], interpolation: 'linear' },
        { id: 'k1', timeSeconds: 1, value: [0, 180, 0], interpolation: 'linear' },
        { id: 'k2', timeSeconds: 2, value: [0, 360, 0], interpolation: 'linear' },
      ],
    },
  },
});

const document: ProjectDocument = {
  ...createProjectDocument({
    id: 'project-loop',
    name: 'loop_closure',
    revision: 'revision-1',
    createdAt: '2026-12-03T00:00:00.000Z',
  }),
  animations: {
    idle: fullTurnClip('idle', 'idle'),
    spin: fullTurnClip('spin', 'spin'),
  },
};

const codes = evaluateAnimationReadiness(document, new Set(['node-body'])).findings.map(
  (finding) => `${finding.code}:${finding.clipIds?.join(',') ?? ''}`,
);

assert.ok(
  !codes.includes('production.animation_loop_invalid:spin'),
  'a full-turn rotation closes a loop clip',
);
assert.ok(
  !codes.includes('production.idle_loop_invalid:idle'),
  'idle loop closure must follow the same full-turn rotation rule as every loop clip',
);

const openIdle: AnimationClip = {
  ...fullTurnClip('idle', 'idle'),
  channels: {
    spin: {
      ...fullTurnClip('idle', 'idle').channels.spin!,
      keys: [
        { id: 'k0', timeSeconds: 0, value: [0, 0, 0], interpolation: 'linear' },
        { id: 'k1', timeSeconds: 2, value: [0, 90, 0], interpolation: 'linear' },
      ],
    },
  },
};
const openCodes = evaluateAnimationReadiness(
  { ...document, animations: { idle: openIdle } },
  new Set(['node-body']),
).findings.map((finding) => finding.code);
assert.ok(openCodes.includes('production.idle_loop_invalid'), 'an open idle rotation still fails');
