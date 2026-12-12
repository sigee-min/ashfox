import {
  makeWorldSnapshot,
  MULTI_CHUNK_WORLD,
} from '../../../../apps/cli/tests/integration/support/worldparallel';
import { prepareDirectoryWorld } from '../../src/compiler/directory/world';
import type { WorldProduct } from '../../src/compiler/world/contract';
import {
  buildChunkLods,
  chunkTerrainSeal,
} from '../../src/export/targets/gltf/world/worldChunkGlb';
import { worldChunkFile } from '../../src/export/targets/gltf/world/worldManifest';
import { parseWorldSource } from '../../src/project/world';
import {
  ALIAS_COLLISION_SRC,
  ALIAS_ROLES,
  ALIAS_SIZES,
  VILLAGE_PLANS,
  VILLAGE_SIZES,
  villagePlanSource,
} from './sealvillages';
import {
  FROSTSPIRE_WORLD,
  MODERN_CITY_SRC,
  PERF_VILLAGE_SIZES,
  PLAYABLE_WORLD,
  VILLAGE_SRC,
} from './sealworlds';
import { livestockEntries } from './livestock';
import { compileShowcaseWorld } from './showworld';
import { THROUGH_WORLD } from './subworld';
import { checkTerrainWatertightness } from '../../src/audit/world/chunkPerf';
import { compileWalledCity } from './towns';
import { compileTestWorld } from './world';

interface TerrainFixture {
  readonly id: string;
  readonly compile: () => WorldProduct;
}

const fixture = (id: string, compile: TerrainFixture['compile']): TerrainFixture => ({
  id,
  compile,
});

const showcase = (id: string): TerrainFixture => fixture(id, () => compileShowcaseWorld(id));

const inline = (
  id: string,
  file: string,
  source: string,
  sizes?: Parameters<typeof compileTestWorld>[1],
  roles?: Parameters<typeof compileTestWorld>[2],
): TerrainFixture =>
  fixture(id, () => compileTestWorld(parseWorldSource(source, file + '.ashfox'), sizes, roles));

const parallelValley = (): WorldProduct => {
  const { config, files } = makeWorldSnapshot(
    'parallel_vale',
    MULTI_CHUNK_WORLD,
    livestockEntries.map(({ name }) => name),
  );
  return prepareDirectoryWorld(
    new Map(files.map((file) => [file.path, file])),
    'assets/worlds/parallel_vale.ashfox',
    config.packages,
  ).world;
};

const groups = {
  openworld: [
    showcase('aethelgard_openworld'),
    inline('eldermere', 'eldermere', PLAYABLE_WORLD),
    showcase('metro_crossing'),
    showcase('cbd_towers'),
  ],
  city: [showcase('cbd_boulevard')],
  basin: [
    showcase('frostspire_basin'),
    inline('frostspire_basin', 'frostspire', FROSTSPIRE_WORLD),
    showcase('thornhold_basin'),
    inline('sub_corridor', 'sub_corridor', THROUGH_WORLD),
    fixture('parallel_vale', parallelValley),
  ],
  settlement: [
    inline('perf_village', 'perf_village', VILLAGE_SRC, PERF_VILLAGE_SIZES),
    inline('urban_phase2_probe', 'urban_phase2_probe', MODERN_CITY_SRC),
    inline(
      'village_alias_probe',
      'explicit_auto_collision',
      ALIAS_COLLISION_SRC,
      ALIAS_SIZES,
      ALIAS_ROLES,
    ),
    ...VILLAGE_PLANS.map(([plan, center]) =>
      inline('village_probe', plan, villagePlanSource(plan, center), VILLAGE_SIZES),
    ),
    fixture('walled_city', compileWalledCity),
  ],
} satisfies Readonly<Record<string, readonly TerrainFixture[]>>;

type Group = keyof typeof groups;

const buildChunkEvidence = (product: WorldProduct, cx: number, cz: number) => {
  const { size, chunkSize } = product.heightfield;
  const originX = cx * chunkSize - size * 0.5;
  const originZ = cz * chunkSize - size * 0.5;
  // Light attributes can subdivide greedy rectangles but leave their covered face units unchanged.
  const lods = buildChunkLods(product, originX, originZ, undefined, false);
  const tiers = [lods.lod0, lods.lod1, lods.lod2];
  const quads = tiers.reduce((sum, tier) => sum + tier.terrain.indices.length / 6, 0);
  const terrainSeal = chunkTerrainSeal(lods);
  const skirts = terrainSeal.reduce((sum, tier) => sum + tier.skirtQuads, 0);
  return { cx, cz, glbPath: worldChunkFile(cx, cz, 'glb'), terrainSeal, quads, skirts };
};

export const terrainMetrics = (product: WorldProduct) => {
  const n = product.heightfield.chunksPerAxis;
  const chunks = Array.from({ length: n * n }, (_, i) =>
    buildChunkEvidence(product, i % n, Math.floor(i / n)),
  );
  const gate = checkTerrainWatertightness(product, { chunks });
  const added = chunks.reduce((sum, chunk) => sum + chunk.skirts, 0);
  const before = chunks.reduce((sum, chunk) => sum + chunk.quads, 0) - added;
  return { gate, added, before };
};

export const checkTerrainFixtureGroup = (group: Group): readonly string[] => {
  const violations: string[] = [];
  for (const fixture of groups[group]) {
    const { gate, added, before } = terrainMetrics(fixture.compile());
    if (!gate.passed) violations.push(`${fixture.id}: ${gate.message}`);
    if (added * 200 > before)
      violations.push(`${fixture.id}: ${added} skirt quads on ${before} terrain quads`);
  }
  return violations;
};
