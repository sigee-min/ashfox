import { clamp01, compareText } from '@ashfox/internal-contracts';
import type { Artifact } from '../../bundle/contract';
import { parseGlb, type GlbJson, type GlbPrimitive } from './glbCodec';
import { blitWithEdgeBleed, encodePngRgba, fillSolidWithBleed, type DecodedPng } from './pngCodec';
import { packRectangles, type PackedRect } from './rectPacker';
import { inspectPropMaterial, type EligibleMaterial } from './worldInspect';
import {
  rewritePropGlb,
  type BuiltWorldAtlas,
  type MaterialRewritePlan,
  type PropRewriteTarget,
} from './worldRewrite';

export interface WorldPropAtlasOptions {
  readonly enabled?: boolean;
  readonly propPaths?: ReadonlySet<string>;
  readonly padding?: number;
  readonly maxAtlasSize?: number;
  readonly atlasBasePath?: string;
  readonly mrAtlasPath?: string;
  readonly normalAtlasPath?: string;
}

export interface WorldPropAtlasStats {
  readonly propsPacked: number;
  readonly texturesMerged: number;
  readonly materialsBefore: number;
  readonly materialsAfter: number;
  readonly atlasWidth: number;
  readonly atlasHeight: number;
  readonly hasMrAtlas: boolean;
  readonly hasNormalAtlas: boolean;
}

export interface WorldPropAtlasResult {
  readonly files: readonly Artifact[];
  readonly sharedTextures: readonly Artifact[];
  readonly stats: WorldPropAtlasStats;
}

interface AtlasSlotData {
  readonly slotKey: string;
  readonly filter: 'nearest' | 'linear';
  readonly base: DecodedPng;
  readonly mr?: DecodedPng;
  readonly normal?: DecodedPng;
  readonly metallicFactor: number;
  readonly roughnessFactor: number;
}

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
    if (!slots.has(item.slotKey)) {
      slots.set(item.slotKey, {
        slotKey: item.slotKey,
        filter: item.filter,
        base: item.base,
        mr: item.mr,
        normal: item.normal,
        metallicFactor: item.metallicFactor,
        roughnessFactor: item.roughnessFactor,
      });
    }
    byFilter.set(item.filter, slots);
  }
  return [...byFilter.entries()]
    .filter(([, slots]) => slots.size >= 2)
    .sort((a, b) => b[1].size - a[1].size || (a[0] === 'nearest' ? -1 : 1));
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
    if (data.mr) blitWithEdgeBleed(data.mr, mrRgba, width, rect.x, rect.y, pad);
    else {
      fillSolidWithBleed(mrRgba, width, rect.x, rect.y, rect.width, rect.height, pad, [
        255,
        Math.round(clamp01(data.roughnessFactor) * 255),
        Math.round(clamp01(data.metallicFactor) * 255),
        255,
      ]);
    }
  }
  if (normalRgba) {
    if (data.normal) blitWithEdgeBleed(data.normal, normalRgba, width, rect.x, rect.y, pad);
    else {
      fillSolidWithBleed(
        normalRgba,
        width,
        rect.x,
        rect.y,
        rect.width,
        rect.height,
        pad,
        [128, 128, 255, 255],
      );
    }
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

const tryPackSlotList = (list: readonly AtlasSlotData[], padding: number, maxAtlasSize: number) => {
  try {
    return packRectangles(
      list.map((s) => ({ id: s.slotKey, width: s.base.width, height: s.base.height })),
      { padding, maxWidth: maxAtlasSize, maxHeight: maxAtlasSize, powerOfTwo: true },
    );
  } catch {
    return null;
  }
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
  const full = tryPackSlotList(candidates, padding, maxAtlasSize);
  if (full) return { used: candidates, packed: full };
  const fitted: AtlasSlotData[] = [];
  for (const item of candidates) {
    if (tryPackSlotList([...fitted, item], padding, maxAtlasSize)) fitted.push(item);
  }
  if (fitted.length < 2) return null;
  const packed = tryPackSlotList(fitted, padding, maxAtlasSize);
  return packed ? { used: fitted, packed } : null;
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
    blitWithEdgeBleed(data.base, baseRgba, packed.width, rect.x, rect.y, padding);
    blitSlotAuxLayers(data, rect, packed.width, padding, mrRgba, normalRgba);
  }
  const paths = resolveAtlasPaths(filter, idx, hasMr, hasNormal, options, occupiedLower);
  const artifacts: Artifact[] = [
    { path: paths.basePath, bytes: encodePngRgba(packed.width, packed.height, baseRgba) },
  ];
  if (mrRgba && paths.mrPath) {
    artifacts.push({
      path: paths.mrPath,
      bytes: encodePngRgba(packed.width, packed.height, mrRgba),
    });
  }
  if (normalRgba && paths.normalPath) {
    artifacts.push({
      path: paths.normalPath,
      bytes: encodePngRgba(packed.width, packed.height, normalRgba),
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

const collectCandidateProps = (
  files: readonly Artifact[],
  propPaths?: ReadonlySet<string>,
): { readonly props: PropRewriteTarget[]; readonly eligible: EligibleMaterial[] } => {
  const props: PropRewriteTarget[] = [];
  files.forEach((file, fileIndex) => {
    if (!file.path.endsWith('.glb')) return;
    const parsed = parseGlb(file.bytes);
    if (!parsed || !isStaticPropGlb(file, parsed.gltf, propPaths)) return;
    props.push({ fileIndex, path: file.path, gltf: parsed.gltf, binChunk: parsed.binChunk });
  });
  const eligible: EligibleMaterial[] = [];
  props.forEach((prop, propIndex) => {
    const primsByMat = groupPrimitivesByMaterial(prop.gltf);
    (prop.gltf.materials ?? []).forEach((mat, matIndex) => {
      const inspected = inspectPropMaterial(
        prop,
        propIndex,
        matIndex,
        mat,
        primsByMat.get(matIndex) ?? [],
      );
      if (inspected) eligible.push(inspected);
    });
  });
  return { props, eligible };
};

/**
 * Pack opaque, non-tiling static prop textures across multiple GLBs into shared atlases
 * (`shared/world_props_atlas.png` + aligned MR/Normal atlases when present) and remap UVs.
 */
export const packSharedWorldPropAtlas = (
  files: readonly Artifact[],
  options: WorldPropAtlasOptions = {},
): WorldPropAtlasResult => {
  if (options.enabled === false) return emptyResult(files);
  const { props, eligible } = collectCandidateProps(files, options.propPaths);
  if (eligible.length < 2) return emptyResult(files);
  const occupiedLower = new Set(files.map((f) => f.path.toLowerCase()));
  const { atlases, textures } = buildGroupAtlases(eligible, options, occupiedLower);
  if (atlases.size === 0) return emptyResult(files);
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
  const rewritten = [...files];
  let materialsBefore = 0;
  let materialsAfter = 0;
  for (const [propIndex, matPlan] of planByProp.entries()) {
    const prop = props[propIndex]!;
    materialsBefore += prop.gltf.materials?.length ?? 0;
    const res = rewritePropGlb(prop, matPlan);
    rewritten[prop.fileIndex] = res.artifact;
    materialsAfter += res.materialsAfter;
  }
  const primaryAtlas = atlases.get('nearest') ?? atlases.values().next().value!;
  return {
    files: rewritten,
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
