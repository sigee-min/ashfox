import { ramp, round4 } from '@ashfox/internal-contracts';
import type {
  StructureAuditMetrics,
  StructureBakedMesh,
  StructureGrid,
} from '../../compiler/structure/contract';
import { scoreStructureSpecs, structureScoreSpec } from './scoreSpec';

export const computeMeshAndSemanticRatios = (
  grid: StructureGrid,
  mesh?: StructureBakedMesh,
): { readonly greedyCompressionRatio: number; readonly semanticRatio: number } => {
  const raw = mesh?.rawFaceCount ?? 0;
  const merged = mesh?.mergedQuadCount ?? 0;
  const greedyCompressionRatio = raw > 0 ? round4(Math.min(1, merged / raw)) : 1;
  const s = grid.semanticStats;
  const semanticOps = s.roomCount + s.facadeCount + s.stairCount + s.weatheringCount;
  const totalOps = semanticOps + s.rawSetCount;
  const semanticRatio = totalOps > 0 ? round4(semanticOps / totalOps) : 0;
  return { greedyCompressionRatio, semanticRatio };
};

const craftRatios = (grid: StructureGrid, m: StructureAuditMetrics, mesh?: StructureBakedMesh) => {
  const trimCount = mesh?.trimCount ?? 0;
  const trimBonus = trimCount > 0 ? ramp(trimCount, 4, 40) : 0;
  const mod =
    0.55 * ramp(m.prefabUses, 0, 3) +
    0.25 * (grid.density === 2 ? 1 : 0.4) +
    0.2 * Math.max(m.semanticRatio, m.prefabUses >= 2 ? 0.8 : 0);
  const custom = Math.min(
    1,
    0.6 * ramp(m.customAssetCount, 0, 2) +
      0.4 * ramp(grid.customPlacements.length, 0, 4) +
      0.25 * trimBonus,
  );
  const hasMeshStats = (mesh?.rawFaceCount ?? 0) > 0;
  const opt = hasMeshStats
    ? Math.min(1, ramp(1 - m.greedyCompressionRatio, 0.2, 0.6) + 0.2 * trimBonus)
    : Math.min(1, 0.75 + 0.25 * trimBonus);
  const optDetail = hasMeshStats
    ? `${Math.round((1 - m.greedyCompressionRatio) * 100)}% quad reduction${trimCount > 0 ? `, ${trimCount} trims` : ''}`
    : trimCount > 0
      ? `${trimCount} sub-voxel trims`
      : 'Greedy stats deferred';
  const customDetail =
    trimCount > 0
      ? `${m.customAssetCount} custom prop types (${grid.customPlacements.length} placed), ${trimCount} trims`
      : `${m.customAssetCount} custom prop types (${grid.customPlacements.length} placed)`;
  return { mod, custom, opt, optDetail, customDetail };
};

/** Evaluates Pillar 4: Modularity & Craft (20 pts). */
export const evaluateCraftPillar = (
  grid: StructureGrid,
  m: StructureAuditMetrics,
  mesh?: StructureBakedMesh,
) => {
  const r = craftRatios(grid, m, mesh);
  return scoreStructureSpecs('craft', [
    structureScoreSpec(
      'craft.palette',
      'Material Palette Richness',
      ramp(m.distinctMaterials, 3, 10),
      7,
      m.distinctMaterials,
      10,
      `${m.distinctMaterials} distinct block materials`,
      'Mix complementary stone, timber, trim, glass, and accent block materials.',
    ),
    structureScoreSpec(
      'craft.modularity',
      'Modular Prefabs & Semantic DSL',
      r.mod,
      5,
      m.prefabUses,
      3,
      `${m.prefabUses} prefab uses, density=${grid.density}`,
      'Reuse modular prefabs/modules and semantic room/facade/roof directives.',
    ),
    structureScoreSpec(
      'craft.custom_props',
      'Custom .ashfox Props',
      r.custom,
      4,
      m.customAssetCount,
      2,
      r.customDetail,
      'Import and place custom .ashfox props such as wall lanterns or carved pillars.',
    ),
    structureScoreSpec(
      'craft.optimization',
      'Greedy Mesh Optimization',
      r.opt,
      4,
      m.greedyCompressionRatio,
      0.4,
      r.optDetail,
      'Use cohesive wall/floor planes so greedy meshing merges coplanar quads.',
    ),
  ]);
};
