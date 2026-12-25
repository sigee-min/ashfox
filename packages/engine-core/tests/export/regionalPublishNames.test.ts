import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { publishRegional } from '../../../asset-build/src/bundle/regional/publish';
import * as spec from '../../../library/sdk/spec/regionalIndex';
import * as regional from '../../src/compiler/world/regional';
import * as delivery from '../../src/export/targets/gltf/world/regional';
import * as wi from '../../src/project/world/intent';
import { withDelivery } from '../support/regionalfaces';
import { registerTest } from '../support/pending';
import {
  access,
  deliveryWorld,
  ground,
  gridOf,
  KIT,
  load,
  NEAR,
  placementsOf,
  scope,
} from '../support/regionaldelivery';

/** Every name a world and its pack give, changed; strings keep their paths. */
const renamed = (text: string): string => {
  const names =
    /"[^"]*"|\b(w|k|ground|core|main|homes|lamps|gate|coast|bay|gravel|a|ink|grit|hall|post)\b/g;
  return text.replace(names, (match, name) => (name ? `${name}_x` : match));
};
/** What every tile draws, without the names its objects carry. */
const shapesOf = (directory: string) => {
  const text = readFileSync(join(directory, spec.REGIONAL_INDEX_FILE), 'utf8');
  return [...spec.readRegionalIndex(text).tiles.values()].map((tile) => {
    const placed = placementsOf(directory, tile).map(({ id, ...at }) => at);
    return [tile.pack.path, tile.sections.mesh?.sha256, tile.sections.height?.sha256, placed];
  });
};

registerTest(
  withDelivery(async (root) => {
    const { input, world } = deliveryWorld(NEAR);
    const first = await publishRegional(root, delivery.writeRegional(world));
    const mine = load('a/kit.ashfox', renamed(KIT)).pack!;
    const draftOf = wi.parseWorldIntent(renamed(NEAR), 'a/world.ashfox').draft!;
    const namedIntent = wi.resolveWorldIntent(draftOf, [mine.module]).intent!;
    const named = { ...input, intent: namedIntent, packs: [mine, load(ground).pack!] };
    const replanned = regional.planRegionalWorld(named);
    assert.ok(replanned.ok, JSON.stringify(replanned));
    const twin = await publishRegional(
      mkdtempSync(join(root, 'named-')),
      delivery.writeRegional({
        ...world,
        input: named,
        plan: replanned.plan,
        scene: delivery.resolveRegionalScene(named, replanned.plan, {
          scope,
          read: access.read,
          gridOf,
        }),
      }),
    );
    assert.notEqual(twin.generation, first.generation, 'nothing was renamed');
    assert.deepEqual(shapesOf(twin.directory), shapesOf(first.directory), 'a name shaped a tile');
  }),
);
