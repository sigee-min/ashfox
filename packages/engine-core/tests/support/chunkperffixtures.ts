import assert from 'node:assert/strict';
import { showcaseEntryNames } from './showcasecache';
import type { GltfMesh } from '../../src/export/targets/gltf/contract';
import { GltfBinaryWriter } from '../../src/export/targets/gltf/mesh/binary';
import {
  hasValidUv1,
  pushChunkLodMesh,
} from '../../src/export/targets/gltf/world/worldChunkSurface';
import { worldInputs, MULTI_CHUNK_WORLD } from './parallelVale';
import { mergeVirtualLibraryFiles } from '@ashfox/engine-core/exports/nonWorld';
import { loadStdLibsCached } from './stdlibs';
import { prepareDirectoryWorld } from './directoryworld';
import type { WorldProduct } from '../../src/compiler/world/contract';

import { buildChunkLods, chunkTerrainSeal } from '../../src/export/targets/gltf/world/chunkLods';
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
  RIVER_PROBE_WORLD,
  modernCitySource,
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
  const { config, files } = worldInputs(
    'parallel_vale',
    MULTI_CHUNK_WORLD,
    livestockEntries.map(({ name }) => name),
  );
  return prepareDirectoryWorld(
    new Map(
      mergeVirtualLibraryFiles(files, loadStdLibsCached(), (path, source) => ({
        path,
        source,
      })).map((file) => [file.path, file]),
    ),
    'assets/worlds/parallel_vale.ashfox',
    config.packages,
  ).world;
};

const villagePlans = VILLAGE_PLANS.map(([plan, center]) =>
  inline('village_probe', plan, villagePlanSource(plan, center), VILLAGE_SIZES),
);
const midpoint = Math.ceil(villagePlans.length / 2);

const groups = {
  publicWorlds: showcaseEntryNames('worlds').map(showcase),
  basin: [inline('river_probe', 'river_probe', RIVER_PROBE_WORLD)],
  inline: [
    inline('eldermere', 'eldermere', PLAYABLE_WORLD),
    inline('sub_corridor', 'sub_corridor', THROUGH_WORLD),
    fixture('parallel_vale', parallelValley),
  ],
  settlement: [
    inline('perf_village', 'perf_village', VILLAGE_SRC, PERF_VILLAGE_SIZES),
    inline('urban_phase2_probe', 'urban_phase2_probe', modernCitySource(96)),
    inline(
      'village_alias_probe',
      'explicit_auto_collision',
      ALIAS_COLLISION_SRC,
      ALIAS_SIZES,
      ALIAS_ROLES,
    ),
  ],
  plans: villagePlans.slice(0, midpoint),
  layouts: villagePlans.slice(midpoint),
  walled: [fixture('walled_city', compileWalledCity)],
} satisfies Readonly<Record<string, readonly TerrainFixture[]>>;

type Group = keyof typeof groups;

type Region = ReturnType<typeof buildChunkLods>['lod0'];

const exportedCounts = (region: Region, tier: 0 | 1 | 2) => {
  const { positions: coordinates, faceEdge, faceSt } = region.terrain;
  const vertexCount = coordinates.length / 3;
  assert.equal(faceEdge?.length, vertexCount * 2, `LOD${tier} face-edge bytes`);
  assert.equal(faceSt?.length, vertexCount * 2, `LOD${tier} face extent bytes`);
  let indices = 0,
    positions = 0;
  // Vertex cache ordering cannot change accessor counts. Keep the export weld.
  const writer = new GltfBinaryWriter({ deferVertexCache: true });
  const meshes: GltfMesh[] = [];

  // Write only terrain, using the same attribute selection and welding as chunk export.
  const mesh = pushChunkLodMesh(
    writer,
    meshes,
    'terrain',
    tier,
    region,
    -1,
    hasValidUv1(region.terrain),
    [],
    new Map(),
    -1,
    -1,
    undefined,
  );
  for (const primitive of meshes[mesh.terrain]!.primitives) {
    indices += writer.state.accessors[primitive.indices!]!.count;
    positions += writer.state.accessors[primitive.attributes.POSITION!]!.count;
  }
  return { indices, positions };
};

// Skirts follow greedy faces and precede fine details. Remove their contiguous
// quads from the consumed fixture and rebase any later detail indices.
const removeSkirts = ({ terrain, skirts }: Region): boolean => {
  if (!skirts?.count) return false;
  const { first, count } = skirts;
  const vertices = terrain.positions.length / 3;
  for (const stream of [
    terrain.positions,
    terrain.normals,
    terrain.uvs,
    terrain.uv1,
    terrain.skyAccess,
    terrain.skyExposure,
    terrain.lightBake,
    terrain.faceEdge,
    terrain.faceSt,
  ]) {
    if (!stream?.length) continue;
    const stride = stream.length / vertices;
    if (!Number.isInteger(stride)) throw new Error('Incomplete terrain vertex stream');
    stream.splice(first * stride, count * stride);
  }
  const offset = (first / 4) * 6;
  terrain.indices.splice(offset, (count / 4) * 6);
  for (let i = offset; i < terrain.indices.length; i++)
    terrain.indices[i] = terrain.indices[i]! - count;
  return true;
};

const growthCounts = (lods: ReturnType<typeof buildChunkLods>) => {
  const before = { indices: 0, positions: 0 },
    after = { indices: 0, positions: 0 };
  const regions = [lods.lod0, lods.lod1, lods.lod2] as const;
  for (const tier of [0, 1, 2] as const) {
    const region = regions[tier];
    const full = exportedCounts(region, tier);
    const base = removeSkirts(region) ? exportedCounts(region, tier) : full;
    before.indices += base.indices;
    before.positions += base.positions;
    after.indices += full.indices;
    after.positions += full.positions;
  }
  return { before, after };
};

const buildChunkEvidence = (product: WorldProduct, cx: number, cz: number) => {
  const { size, chunkSize } = product.heightfield;
  const originX = cx * chunkSize - size * 0.5;
  const originZ = cz * chunkSize - size * 0.5;
  const terrainSeal = chunkTerrainSeal(buildChunkLods(product, originX, originZ, undefined, false));
  const { before, after } = growthCounts(
    buildChunkLods(product, originX, originZ, undefined, true),
  );
  return { cx, cz, glbPath: worldChunkFile(cx, cz, 'glb'), terrainSeal, before, after };
};

export const terrainMetrics = (product: WorldProduct) => {
  const n = product.heightfield.chunksPerAxis;
  const chunks = Array.from({ length: n * n }, (_, i) =>
    buildChunkEvidence(product, i % n, Math.floor(i / n)),
  );
  const gate = checkTerrainWatertightness(product, { chunks });
  const count = (metric: 'indices' | 'positions') => ({
    before: chunks.reduce((sum, chunk) => sum + chunk.before[metric], 0),
    after: chunks.reduce((sum, chunk) => sum + chunk.after[metric], 0),
  });
  const indices = count('indices'),
    positions = count('positions');
  const unlitSkirtsByLod = ([0, 1, 2] as const).map((tier) =>
    chunks.reduce((sum, chunk) => sum + chunk.terrainSeal[tier].skirtQuads, 0),
  );
  return { gate, indices, positions, unlitSkirtsByLod };
};

export const checkTerrainFixtureGroup = (group: Group): readonly string[] => {
  const violations: string[] = [];
  for (const fixture of groups[group]) {
    const metrics = terrainMetrics(fixture.compile());
    if (!metrics.gate.passed) violations.push(`${fixture.id}: ${metrics.gate.message}`);
    for (const metric of ['indices', 'positions'] as const) {
      const { after, before } = metrics[metric];
      if ((after - before) * 200 > before)
        violations.push(`${fixture.id}: ${metric} increased from ${before} to ${after}`);
    }
  }
  return violations;
};
