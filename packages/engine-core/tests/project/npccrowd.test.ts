import assert from 'node:assert/strict';
import { bakeModelCrowdBat, openAssetProject } from '../../src';
import { sliceShowcaseWorkspaceCached } from '../support/showcasecache';

// Showcase townsfolk archetypes bake deterministic 15 fps crowd BATs with the canonical
// idle/walk/sit/work clip set the world NPC renderer drives.

const NPC_ARCHETYPES = [
  'npc_villager',
  'npc_farmer',
  'npc_smith',
  'npc_merchant',
  'npc_guard',
  'npc_commuter_suit',
  'npc_commuter_casual',
  'npc_commuter_coat',
] as const;
const CANONICAL_CLIPS = ['idle', 'walk', 'sit', 'work'] as const;
const MAX_BAT_BYTES = 48 * 1024;

const compiled = sliceShowcaseWorkspaceCached({ models: NPC_ARCHETYPES });
for (const name of NPC_ARCHETYPES) {
  const product = compiled.products.find((p) => p.entry.entryName === name);
  assert.ok(product, `missing showcase product ${name}`);
  assert.equal(product.kind, 'model');
  const opened = openAssetProject({
    workspace: product.workspace,
    entry: product.entry,
    identity: {
      id: name,
      revision: '1',
      createdAt: '2000-01-01T00:00:00.000Z',
    },
  });
  assert.equal(opened.ok, true, `${name} opens`);
  if (!opened.ok) continue;
  const baked = bakeModelCrowdBat(opened.project.document);
  assert.ok(baked, `${name} declares crowd = true`);
  const { metadata } = baked;
  assert.equal(metadata.fps, 15, `${name} crowd_fps`);
  for (const clip of CANONICAL_CLIPS) {
    const meta = metadata.clips[clip];
    assert.ok(meta, `${name} bakes ${clip}`);
    assert.equal(meta.loop, 'loop', `${name} ${clip} loops`);
    assert.ok(meta.frameCount >= 2, `${name} ${clip} has frames`);
  }
  assert.ok(
    baked.binary.byteLength <= MAX_BAT_BYTES,
    `${name} BAT ${baked.binary.byteLength} B exceeds ${MAX_BAT_BYTES} B`,
  );
  const again = bakeModelCrowdBat(opened.project.document)!;
  assert.deepEqual(
    Buffer.from(again.binary),
    Buffer.from(baked.binary),
    `${name} bake determinism`,
  );
}
