import { buildSpeciesFoliageMeshes, type FoliageLodTier } from './worldLeafMesh';
import { classifyPropAsset, hashString, isFoliageVariant } from './worldPropShapes';
import {
  buildProceduralPropBundle,
  finishPropDraft,
  type PropGeometryBundle,
} from './worldPropVoxels';

const MAX_CACHE = 512;
const lod1BundleCache = new Map<string, PropGeometryBundle>();
const lod2BundleCache = new Map<string, PropGeometryBundle>();

const buildFoliageLodBundle = (
  asset: string,
  lod: FoliageLodTier,
  cache: Map<string, PropGeometryBundle>,
): PropGeometryBundle => {
  const cached = cache.get(asset);
  if (cached) return cached;
  if (cache.size >= MAX_CACHE) cache.clear();
  const cls = classifyPropAsset(asset);
  if (!isFoliageVariant(cls.variant)) {
    const lod0 = buildProceduralPropBundle(asset);
    cache.set(asset, lod0);
    return lod0;
  }
  const built = buildSpeciesFoliageMeshes(cls.variant, cls.berries, hashString(asset), lod);
  const bundle: PropGeometryBundle = {
    trunk: finishPropDraft(built.trunkDraft),
    leafBlocks: built.leafBlocks,
  };
  cache.set(asset, bundle);
  return bundle;
};

/** Builds LOD1: simplified 4-sided limbs + inner core + 1-quad-per-wing V-boughs (~56-72 tris/tree). */
export const buildProceduralPropLod1Bundle = (asset: string): PropGeometryBundle =>
  buildFoliageLodBundle(asset, 1, lod1BundleCache);

/** Builds LOD2: lean 4-sided trunk prism + crossed conical/dome bough fans (16-24 tris/tree, 0 shadow cost). */
export const buildProceduralPropLod2Bundle = (asset: string): PropGeometryBundle =>
  buildFoliageLodBundle(asset, 2, lod2BundleCache);
