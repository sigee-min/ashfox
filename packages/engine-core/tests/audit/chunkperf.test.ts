import assert from 'node:assert/strict';
import {
  makeWorldSnapshot,
  MULTI_CHUNK_WORLD,
} from '../../../../apps/cli/tests/integration/support/worldparallel';
import { checkTerrainGapBaselineFixtures } from '../../src/audit/world/chunkPerf';
import { prepareDirectoryWorld } from '../../src/compiler/directory/world';
import type { WorldProduct } from '../../src/compiler/world/contract';
import { buildWorldChunkArtifact } from '../../src/export/targets/gltf/world/worldGltf';
import { parseWorldSource } from '../../src/project/world';
import {
  ALIAS_COLLISION_SRC,
  ALIAS_ROLES,
  ALIAS_SIZES,
  VILLAGE_PLANS,
  VILLAGE_SIZES,
  villagePlanSource,
} from '../support/sealvillages';
import {
  ARCHIPELAGO_WORLD,
  FROSTSPIRE_WORLD,
  MODERN_CITY_SRC,
  PERF_VILLAGE_SIZES,
  PLAYABLE_WORLD,
  VILLAGE_SRC,
} from '../support/sealworlds';
import { compileShowcaseWorld } from '../support/showworld';
import { THROUGH_WORLD } from '../support/subworld';
import { compileWalledCity } from '../support/towns';
import { compileTestWorld } from '../support/world';

function* checkedInFixtures(): Iterable<WorldProduct> {
  for (const name of [
    'aethelgard_openworld',
    'cbd_boulevard',
    'cbd_towers',
    'frostspire_basin',
    'metro_crossing',
    'thornhold_basin',
  ]) {
    yield compileShowcaseWorld(name);
  }
  yield compileTestWorld(parseWorldSource(PLAYABLE_WORLD, 'eldermere.ashfox'));
  yield compileTestWorld(parseWorldSource(FROSTSPIRE_WORLD, 'frostspire.ashfox'));
  yield compileTestWorld(parseWorldSource(ARCHIPELAGO_WORLD, 'archipelago.ashfox'));
  yield compileTestWorld(parseWorldSource(VILLAGE_SRC, 'perf_village.ashfox'), PERF_VILLAGE_SIZES);
  yield compileTestWorld(parseWorldSource(THROUGH_WORLD, 'sub_corridor.ashfox'));
  yield compileTestWorld(parseWorldSource(MODERN_CITY_SRC, 'urban_phase2_probe.ashfox'));
  yield compileTestWorld(
    parseWorldSource(ALIAS_COLLISION_SRC, 'explicit_auto_collision.ashfox'),
    ALIAS_SIZES,
    ALIAS_ROLES,
  );
  for (const [plan, center] of VILLAGE_PLANS) {
    yield compileTestWorld(
      parseWorldSource(villagePlanSource(plan, center), plan + '.ashfox'),
      VILLAGE_SIZES,
    );
  }
  yield compileWalledCity();
  const { config, files } = makeWorldSnapshot('parallel_vale', MULTI_CHUNK_WORLD);
  yield prepareDirectoryWorld(
    new Map(files.map((file) => [file.path, file])),
    'assets/worlds/parallel_vale.ashfox',
    config.packages,
  ).world;
}

const violations = checkTerrainGapBaselineFixtures(checkedInFixtures(), buildWorldChunkArtifact);
assert.equal(violations.length, 0, violations.join('\n'));
