import assert from 'node:assert/strict';
import { PlacementResolver } from '../../src/compiler/world/placement';
import { contactBox } from '../../src/compiler/world/footprint';
import { scaleGeometry } from '../../src/compiler/world/placementShape';

const terrain = {
  size: 16,
  chunkSize: 8,
  gridSize: 17,
  cellSize: 1,
  seaLevel: 0,
  heights: new Float32Array(17 ** 2).fill(5),
  waterLevel: new Float32Array(17 ** 2).fill(-10),
};

{
  const resolver = new PlacementResolver(terrain);
  resolver.addCivil([
    {
      x: 1,
      y: 5,
      z: 0,
      shape: 'full',
      tile: 'stone_brick',
      facing: 0,
      kind: 'retaining_wall',
      ownerId: 'quay',
    },
  ]);
  const wide = { footprint: [2, 1], pivot: [0, 0, 0], height: 1 } as const;
  const pose = resolver.ground([1, 0], 0, wide);
  assert.match(resolver.reserveGround('crossing', pose, wide)!, /occupied by retaining_wall\/quay/);
  const narrow = { ...wide, footprint: [1, 1] } as const;
  assert.equal(resolver.reserveGround('free', resolver.ground([0, 0], 0, narrow), narrow), null);
}

{
  const geometry = scaleGeometry({ footprint: [1, 2], pivot: [1, 0.25, -0.5], height: 1 }, 2);
  const pose = new PlacementResolver(terrain).ground([-2, 0], 90, geometry);
  assert.deepEqual(pose.position, [-1, 4.5, 2]);
  assert.deepEqual(contactBox(pose, geometry), {
    position: [-2, 5, 0],
    footprint: [2, 4],
    facingDeg: 90,
  });
}
