import { blitAtlasAuxChannel, blitPaddedRgba } from '@ashfox/engine-core/exports/nonWorld';
import { clamp01, compareText } from '@ashfox/internal-contracts';
import { BuildFailure, type Artifact } from '../../bundle/contract';
import { parseGlb, type GlbJson, type GlbPrimitive } from './glbCodec';
import {
  decodePackPng,
  encodePackPng,
  packPaddedRects,
  type DecodedPng,
  type PackedRect,
} from './raster';
import { inspectPropMaterials, type EligibleMaterial } from './worldInspect';
import {
  finalizeGlbTarget,
  rewritePropGlbInPlace,
  type BuiltWorldAtlas,
  type MaterialRewritePlan,
  type PropRewriteTarget,
} from './worldRewrite';

interface WorldPropAtlasOptions {
  readonly enabled?: boolean;
  readonly propPaths?: ReadonlySet<string>;
  readonly padding?: number;
  readonly maxAtlasSize?: number;
  readonly atlasBasePath?: string;
  readonly mrAtlasPath?: string;
  readonly normalAtlasPath?: string;
}

interface WorldPropAtlasStats {
  readonly propsPacked: number;
  readonly texturesMerged: number;
  readonly materialsBefore: number;
  readonly materialsAfter: number;
  readonly atlasWidth: number;
  readonly atlasHeight: number;
  readonly hasMrAtlas: boolean;
  readonly hasNormalAtlas: boolean;
}

interface WorldPropAtlasResult {
  readonly files: readonly Artifact[];
  readonly sharedTextures: readonly Artifact[];
  readonly stats: WorldPropAtlasStats;
}

type AtlasSlotData = Pick<
  EligibleMaterial,
  'slotKey' | 'base' | 'mr' | 'normal' | 'metallicFactor' | 'roughnessFactor'
>;

const isStaticPropGlb = (
  file: Artifact,
  gltf: GlbJson,
  propPaths?: ReadonlySet<string>,
): boolean => {
  if (propPaths) return propPaths.has(file.path);
  return !(gltf.skins?.length ?? 0) && !(gltf.animations?.length ?? 0);
};

const addPrimMat = (
  map: Map<number, GlbPrimitive[]>,
  matIdx: number | undefined,
  prim: GlbPrimitive,
): void => {
  if (matIdx === undefined) return;
  const list = map.get(matIdx) ?? [];
  if (!list.includes(prim)) list.push(prim);
  map.set(matIdx, list);
};

const groupPrimitivesByMaterial = (gltf: GlbJson): Map<number, GlbPrimitive[]> => {
  const map = new Map<number, GlbPrimitive[]>();
  for (const mesh of gltf.meshes ?? []) {
    for (const prim of mesh.primitives) {
      addPrimMat(map, prim.material, prim);
      for (const mapping of prim.extensions?.KHR_materials_variants?.mappings ?? []) {
        addPrimMat(map, mapping.material, prim);
      }
    }
  }
  return map;
};

const collectFilterGroups = (eligible: readonly EligibleMaterial[]) => {
  const byFilter = new Map<'nearest' | 'linear', Map<string, AtlasSlotData>>();
  for (const item of eligible) {
    const slots = byFilter.get(item.filter) ?? new Map<string, AtlasSlotData>();
    if (!slots.has(item.slotKey)) slots.set(item.slotKey, item);
    byFilter.set(item.filter, slots);
  }
  return [...byFilter.entries()]
    .filter(([, slots]) => slots.size >= 2)
    .sort((a, b) => b[1].size - a[1].size || (a[0] === 'nearest' ? -1 : 1));
};

/** Only selected images reach this decode; blit the returned pixels before decoding another. */
const decodeSlotImage = (image: AtlasSlotData['base']): DecodedPng => {
  const decoded = decodePackPng(image.bytes);
  if (!decoded) throw new BuildFailure('pack.source', `Unreadable atlas PNG ${image.hash}`);
  return decoded;
};

const blitSlotAuxLayers = (
  data: AtlasSlotData,
  rect: PackedRect,
  width: number,
  pad: number,
  mrRgba: Uint8Array | null,
  normalRgba: Uint8Array | null,
): void => {
  if (mrRgba) {
    blitAtlasAuxChannel(
      mrRgba,
      width,
      data.mr ? decodeSlotImage(data.mr).rgba : undefined,
      rect,
      pad,
      [
        255,
        Math.round(clamp01(data.roughnessFactor) * 255),
        Math.round(clamp01(data.metallicFactor) * 255),
        255,
      ],
    );
  }
  if (normalRgba) {
    blitAtlasAuxChannel(
      normalRgba,
      width,
      data.normal ? decodeSlotImage(data.normal).rgba : undefined,
      rect,
      pad,
      [128, 128, 255, 255],
    );
  }
};

const pickUnoccupiedPath = (preferred: string, occupiedLower: Set<string>): string => {
  if (!occupiedLower.has(preferred.toLowerCase())) {
    occupiedLower.add(preferred.toLowerCase());
    return preferred;
  }
  const dot = preferred.lastIndexOf('.');
  const stem = dot >= 0 ? preferred.slice(0, dot) : preferred;
  const ext = dot >= 0 ? preferred.slice(dot) : '';
  for (let i = 2; ; i += 1) {
    const candidate = `${stem}_${i}${ext}`;
    if (!occupiedLower.has(candidate.toLowerCase())) {
      occupiedLower.add(candidate.toLowerCase());
      return candidate;
    }
  }
};

const resolveAtlasPaths = (
  filter: 'nearest' | 'linear',
  idx: number,
  hasMr: boolean,
  hasNormal: boolean,
  options: WorldPropAtlasOptions,
  occupiedLower: Set<string>,
) => {
  const basePref =
    idx === 0
      ? (options.atlasBasePath ?? 'shared/world_props_atlas.png')
      : `shared/world_props_${filter}_atlas.png`;
  const mrPref =
    idx === 0
      ? (options.mrAtlasPath ?? 'shared/world_props_mr_atlas.png')
      : `shared/world_props_${filter}_mr_atlas.png`;
  const normalPref =
    idx === 0
      ? (options.normalAtlasPath ?? 'shared/world_props_normal_atlas.png')
      : `shared/world_props_${filter}_normal_atlas.png`;
  return {
    basePath: pickUnoccupiedPath(basePref, occupiedLower),
    mrPath: hasMr ? pickUnoccupiedPath(mrPref, occupiedLower) : undefined,
    normalPath: hasNormal ? pickUnoccupiedPath(normalPref, occupiedLower) : undefined,
  };
};

const tryPackSlotList = (list: readonly AtlasSlotData[], padding: number, maxAtlasSize: number) =>
  packPaddedRects(
    list.map((s) => ({ id: s.slotKey, width: s.base.width, height: s.base.height })),
    padding,
    maxAtlasSize,
  );

const slotPaddedArea = (s: AtlasSlotData, padding: number): number =>
  (s.base.width + padding * 2) * (s.base.height + padding * 2);

const maxPrefixFit = (
  candidates: readonly AtlasSlotData[],
  padding: number,
  maxAtlasSize: number,
  maxArea: number,
): {
  readonly count: number;
  readonly packed: NonNullable<ReturnType<typeof tryPackSlotList>>;
} | null => {
  const prefixArea = new Float64Array(candidates.length + 1);
  let maxBudgetIdx = 0;
  for (let i = 0; i < candidates.length; i += 1) {
    prefixArea[i + 1] = prefixArea[i]! + slotPaddedArea(candidates[i]!, padding);
    if (prefixArea[i + 1]! <= maxArea) maxBudgetIdx = i + 1;
  }
  let lo = 1;
  let hi = maxBudgetIdx;
  let bestCount = 0;
  let bestPacked: ReturnType<typeof tryPackSlotList> = null;
  while (lo <= hi) {
    const mid = (lo + hi) >>> 1;
    const packed = tryPackSlotList(candidates.slice(0, mid), padding, maxAtlasSize);
    if (packed) {
      bestCount = mid;
      bestPacked = packed;
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }
  return bestPacked ? { count: bestCount, packed: bestPacked } : null;
};

const packFittingSlots = (
  slotList: readonly AtlasSlotData[],
  padding: number,
  maxAtlasSize: number,
) => {
  const candidates = slotList
    .filter(
      (s) =>
        s.base.width + padding * 2 <= maxAtlasSize && s.base.height + padding * 2 <= maxAtlasSize,
    )
    .sort((a, b) => compareText(a.slotKey, b.slotKey));
  if (candidates.length < 2) return null;
  const maxArea = maxAtlasSize * maxAtlasSize;
  const totalArea = candidates.reduce((sum, s) => sum + slotPaddedArea(s, padding), 0);
  if (totalArea <= maxArea) {
    const full = tryPackSlotList(candidates, padding, maxAtlasSize);
    if (full) return { used: candidates, packed: full };
  }
  const prefix = maxPrefixFit(candidates, padding, maxAtlasSize, maxArea);
  const fitted: AtlasSlotData[] = prefix ? candidates.slice(0, prefix.count) : [];
  let usedArea = fitted.reduce((sum, s) => sum + slotPaddedArea(s, padding), 0);
  let bestPacked = prefix?.packed ?? null;
  for (let i = fitted.length; i < candidates.length; i += 1) {
    const item = candidates[i]!;
    const area = slotPaddedArea(item, padding);
    if (usedArea + area > maxArea) continue;
    const trial = tryPackSlotList([...fitted, item], padding, maxAtlasSize);
    if (trial) {
      fitted.push(item);
      usedArea += area;
      bestPacked = trial;
    }
  }
  return fitted.length >= 2 && bestPacked ? { used: fitted, packed: bestPacked } : null;
};

const buildSingleFilterAtlas = (
  filter: 'nearest' | 'linear',
  slotMap: ReadonlyMap<string, AtlasSlotData>,
  idx: number,
  options: WorldPropAtlasOptions,
  occupiedLower: Set<string>,
): { readonly atlas: BuiltWorldAtlas; readonly artifacts: Artifact[] } | null => {
  const padding = options.padding ?? 2;
  const maxAtlasSize = options.maxAtlasSize ?? 2048;
  const fit = packFittingSlots([...slotMap.values()], padding, maxAtlasSize);
  if (!fit) return null;
  const { used: slotList, packed } = fit;
  const hasMr = slotList.some((s) => s.mr !== undefined);
  const hasNormal = slotList.some((s) => s.normal !== undefined);
  const baseRgba = new Uint8Array(packed.width * packed.height * 4);
  const mrRgba = hasMr ? new Uint8Array(packed.width * packed.height * 4) : null;
  const normalRgba = hasNormal ? new Uint8Array(packed.width * packed.height * 4) : null;
  const slotByKey = new Map<string, PackedRect>();
  for (const rect of packed.slots) {
    slotByKey.set(rect.id, rect);
    const data = slotMap.get(rect.id)!;
    const { base } = data;
    blitPaddedRgba(
      baseRgba,
      packed.width,
      decodeSlotImage(base).rgba,
      base.width,
      base.height,
      rect.x,
      rect.y,
      padding,
      false,
    );
    blitSlotAuxLayers(data, rect, packed.width, padding, mrRgba, normalRgba);
  }
  const paths = resolveAtlasPaths(filter, idx, hasMr, hasNormal, options, occupiedLower);
  const artifacts: Artifact[] = [
    { path: paths.basePath, bytes: encodePackPng(packed.width, packed.height, baseRgba) },
  ];
  if (mrRgba && paths.mrPath) {
    artifacts.push({
      path: paths.mrPath,
      bytes: encodePackPng(packed.width, packed.height, mrRgba),
    });
  }
  if (normalRgba && paths.normalPath) {
    artifacts.push({
      path: paths.normalPath,
      bytes: encodePackPng(packed.width, packed.height, normalRgba),
    });
  }
  return {
    atlas: { filter, width: packed.width, height: packed.height, ...paths, slotByKey },
    artifacts,
  };
};

const buildGroupAtlases = (
  eligible: readonly EligibleMaterial[],
  options: WorldPropAtlasOptions,
  occupiedLower: Set<string>,
): {
  readonly atlases: Map<'nearest' | 'linear', BuiltWorldAtlas>;
  readonly textures: Artifact[];
} => {
  const atlases = new Map<'nearest' | 'linear', BuiltWorldAtlas>();
  const textures: Artifact[] = [];
  let pageIdx = 0;
  for (const [filter, slotMap] of collectFilterGroups(eligible)) {
    const built = buildSingleFilterAtlas(filter, slotMap, pageIdx, options, occupiedLower);
    if (!built) continue;
    atlases.set(filter, built.atlas);
    textures.push(...built.artifacts);
    pageIdx += 1;
  }
  return { atlases, textures: textures.sort((a, b) => compareText(a.path, b.path)) };
};

const emptyResult = (files: readonly Artifact[]): WorldPropAtlasResult => ({
  files,
  sharedTextures: [],
  stats: {
    propsPacked: 0,
    texturesMerged: 0,
    materialsBefore: 0,
    materialsAfter: 0,
    atlasWidth: 0,
    atlasHeight: 0,
    hasMrAtlas: false,
    hasNormalAtlas: false,
  },
});

const inspectEligibleFromProps = (props: readonly PropRewriteTarget[]): EligibleMaterial[] =>
  props.flatMap((prop, propIndex) =>
    inspectPropMaterials(prop, propIndex, groupPrimitivesByMaterial(prop.gltf)),
  );

const collectCandidateProps = (
  files: readonly Artifact[],
  propPaths?: ReadonlySet<string>,
): readonly PropRewriteTarget[] => {
  const candidates: Array<{ readonly file: Artifact; readonly fileIndex: number }> = [];
  files.forEach((file, fileIndex) => {
    if (!file.path.endsWith('.glb')) return;
    if (propPaths && !propPaths.has(file.path)) return;
    candidates.push({ file, fileIndex });
  });
  if (candidates.length < 2) return [];
  const props: PropRewriteTarget[] = [];
  for (const { file, fileIndex } of candidates) {
    const parsed = parseGlb(file.bytes);
    if (!parsed || !isStaticPropGlb(file, parsed.gltf, propPaths)) continue;
    props.push({ fileIndex, path: file.path, gltf: parsed.gltf, binChunk: parsed.binChunk });
  }
  return props;
};

const EMPTY_PROP_ATLAS_STATS: WorldPropAtlasStats = {
  propsPacked: 0,
  texturesMerged: 0,
  materialsBefore: 0,
  materialsAfter: 0,
  atlasWidth: 0,
  atlasHeight: 0,
  hasMrAtlas: false,
  hasNormalAtlas: false,
};

const buildMaterialPlans = (
  eligible: readonly EligibleMaterial[],
  atlases: ReadonlyMap<'nearest' | 'linear', BuiltWorldAtlas>,
): Map<number, Map<number, MaterialRewritePlan>> => {
  const planByProp = new Map<number, Map<number, MaterialRewritePlan>>();
  for (const item of eligible) {
    const atlas = atlases.get(item.filter);
    if (!atlas || !atlas.slotByKey.has(item.slotKey)) continue;
    const map = planByProp.get(item.propIndex) ?? new Map<number, MaterialRewritePlan>();
    map.set(item.matIndex, {
      atlas,
      slotKey: item.slotKey,
      hasMr: item.hasMr,
      hasNormal: item.normal !== undefined,
      ...(item.baseColorFactor ? { baseColorFactor: item.baseColorFactor } : {}),
      metallicFactor: item.metallicFactor,
      roughnessFactor: item.roughnessFactor,
      transform: item.transform,
    });
    planByProp.set(item.propIndex, map);
  }
  return planByProp;
};

/**
 * In-memory static-prop atlas pass operating directly on pre-parsed `PropRewriteTarget` records
 * without re-encoding GLB containers.
 */
export const packSharedWorldPropAtlasInPlace = (
  props: readonly PropRewriteTarget[],
  allFilePaths: readonly string[],
  options: WorldPropAtlasOptions = {},
): { readonly sharedTextures: readonly Artifact[]; readonly stats: WorldPropAtlasStats } => {
  if (options.enabled === false || props.length < 2) {
    return { sharedTextures: [], stats: EMPTY_PROP_ATLAS_STATS };
  }
  const eligible = inspectEligibleFromProps(props);
  if (eligible.length < 2) return { sharedTextures: [], stats: EMPTY_PROP_ATLAS_STATS };
  const occupiedLower = new Set(allFilePaths.map((p) => p.toLowerCase()));
  const { atlases, textures } = buildGroupAtlases(eligible, options, occupiedLower);
  if (atlases.size === 0) return { sharedTextures: [], stats: EMPTY_PROP_ATLAS_STATS };
  const planByProp = buildMaterialPlans(eligible, atlases);
  let materialsBefore = 0;
  let materialsAfter = 0;
  for (const [propIndex, matPlan] of planByProp.entries()) {
    const prop = props[propIndex]!;
    materialsBefore += prop.gltf.materials?.length ?? 0;
    materialsAfter += rewritePropGlbInPlace(prop, matPlan);
  }
  const primaryAtlas = atlases.get('nearest') ?? atlases.values().next().value!;
  return {
    sharedTextures: textures,
    stats: {
      propsPacked: planByProp.size,
      texturesMerged: [...atlases.values()].reduce((sum, a) => sum + a.slotByKey.size, 0),
      materialsBefore,
      materialsAfter,
      atlasWidth: primaryAtlas.width,
      atlasHeight: primaryAtlas.height,
      hasMrAtlas: [...atlases.values()].some((a) => a.mrPath !== undefined),
      hasNormalAtlas: [...atlases.values()].some((a) => a.normalPath !== undefined),
    },
  };
};

/**
 * Pack opaque, non-tiling static prop textures across multiple GLBs into shared atlases
 * (`shared/world_props_atlas.png` + aligned MR/Normal atlases when present) and remap UVs.
 */
export const packSharedWorldPropAtlas = (
  files: readonly Artifact[],
  options: WorldPropAtlasOptions = {},
): WorldPropAtlasResult => {
  if (options.enabled === false || (options.propPaths && options.propPaths.size < 2)) {
    return emptyResult(files);
  }
  const props = collectCandidateProps(files, options.propPaths);
  const { sharedTextures, stats } = packSharedWorldPropAtlasInPlace(
    props,
    files.map((f) => f.path),
    options,
  );
  if (stats.propsPacked === 0) return emptyResult(files);
  const rewritten = [...files];
  for (const prop of props) {
    if (prop.dirty) {
      rewritten[prop.fileIndex] = { path: prop.path, bytes: finalizeGlbTarget(prop) };
    }
  }
  return { files: rewritten, sharedTextures, stats };
};
