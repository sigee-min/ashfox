import assert from 'node:assert/strict';
import { buildStructureGlbBytes } from '../../src';
import { parseGlbJson } from '../support/glb';
import { testInteriorLayoutsInGlb } from '../support/interiorglb';
import { registerTest } from '../support/pending';
import { sliceShowcaseWorkspaceCached } from '../support/showcasecache';

type Playback = { clip: number; duration: number; looping: boolean };
type Timing = { extras: { ashfoxDurationSeconds: number; ashfoxLoop: string } };

registerTest(
  testInteriorLayoutsInGlb().then((layouts) => {
    // Both SDKs start the fireplace and pendant from the placement's GLB extras.
    const { products } = sliceShowcaseWorkspaceCached({ structures: ['kiln_hall'] });
    const hall = products.find((p) => p.kind === 'structure' && p.entry.entryName === 'kiln_hall');
    assert.ok(hall?.kind === 'structure');
    const doc = parseGlbJson(buildStructureGlbBytes(hall.structure, { includeLods: false }));
    const clips = new Set<number>();
    for (const node of doc.nodes) {
      const prop = (node.extras as { ashfoxProp?: Playback })?.ashfoxProp;
      if (!prop) continue;
      const animation = doc.animations?.[prop.clip];
      assert.ok(animation && prop.looping && prop.duration > 0);
      const { extras } = animation as typeof animation & Timing;
      assert.equal(extras.ashfoxDurationSeconds, prop.duration);
      assert.equal(extras.ashfoxLoop, 'loop');
      const joints = new Set(node.children);
      for (const i of joints) doc.nodes[i]!.children?.forEach((child) => joints.add(child));
      assert.ok(
        animation.channels.some(({ target }) => joints.has(target.node)),
        node.name,
      );
      clips.add(prop.clip);
    }
    assert.equal(clips.size, 2, 'fireplace and pendant must play independently');
    console.log(`interior GLB ok (${layouts} room layouts)`);
  }),
);
