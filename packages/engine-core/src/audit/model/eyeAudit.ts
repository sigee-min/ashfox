import { indexEyeMasks, pixelColor, type MaskedChartLookup } from './eyeMasks';
import { indexStamps } from './eyeStamps';
import { indexBodyTones } from './eyeTones';
import type { CanonicalTextureRaster } from '../../textures/textureRecipe/raster';
import type { UvRect } from '../../model/identity';
import { compareText } from '@ashfox/internal-contracts';
import type { CompiledModel } from '../../model/compiled';
import type { CubeNode, TaperNode } from '../../model/scene';
import type { TextureAsset } from '../../model/texture';
import { hexToOklch, type OklchColor } from '../../textures/oklch';
import type { AuditSuggestedFix } from '../contract';
import type { AuditSceneGeometry } from './geometry';
import { indexEyeOwners } from './eyeOwners';
import type { AuditObb } from './primObb';

interface NeonEyeDetail {
  readonly nodeId: string;
  readonly maxChroma: number;
  readonly maxLightness: number;
  readonly bodyLightness: number;
  readonly glowingRatio: number;
  readonly suggestedFix: AuditSuggestedFix;
}

type ToneMatch = ReturnType<typeof indexBodyTones>;

interface EyeOklchSample {
  readonly maxChroma: number;
  readonly maxLightness: number;
  readonly glowingRatio: number;
}

interface EyeSampleAcc {
  total: number;
  glowing: number;
  maxChroma: number;
  maxLightness: number;
}

const collectTonesForUv = (
  raster: CanonicalTextureRaster,
  uv: UvRect,
  excluded: readonly number[],
) => {
  const tones = new Map<string, OklchColor>();
  let sumL = 0;
  let count = 0;
  let next = 0;
  const [x0, y0, x1, y1] = uv;
  for (let y = Math.max(0, Math.floor(y0)); y < Math.min(y1, raster.height); y++) {
    const height = Math.min(y + 1, y1) - Math.max(y, y0);
    for (let x = Math.max(0, Math.floor(x0)); x < Math.min(x1, raster.width); x++) {
      const pixel = y * raster.width + x;
      // Stamp pixels and the crop are both in row-major order.
      while (next < excluded.length && excluded[next]! < pixel) next++;
      if (excluded[next] === pixel || raster.rgba.at(pixel * 4 + 3)! < 128) continue;
      const key = pixelColor(raster, pixel * 4);
      const ok = tones.get(key) ?? hexToOklch(key);
      tones.set(key, ok);
      const area = height * (Math.min(x + 1, x1) - Math.max(x, x0));
      sumL += ok.l * area;
      count += area;
    }
  }
  return { sumL, count, tones };
};

const ownedNorthFace = (
  obb: AuditObb,
  model: CompiledModel,
): {
  readonly tex: TextureAsset;
  readonly uv: readonly [number, number, number, number];
} | null => {
  const node = model.scene.nodes[obb.nodeId];
  if (!node || (node.kind !== 'cube' && node.kind !== 'taper')) return null;
  const face = (node as CubeNode | TaperNode).faces.north;
  if (!face.enabled || !face.textureId || !face.uv) return null;
  const tex = model.textures[face.textureId];
  return tex ? { tex, uv: face.uv } : null;
};

type ChartStats = ReturnType<typeof collectTonesForUv>;
const buildProfile = (
  solids: readonly AuditObb[],
  chartFor: (obb: AuditObb) => ChartStats | undefined,
) => {
  const tones = new Map<string, OklchColor>();
  const seen = new Set<ChartStats>();
  let sumL = 0;
  let count = 0;
  for (const obb of solids) {
    if (obb.isExpression) continue;
    const stats = chartFor(obb);
    if (!stats) continue;
    sumL += stats.sumL;
    count += stats.count;
    if (seen.has(stats)) continue;
    seen.add(stats);
    for (const [key, tone] of stats.tones) tones.set(key, tone);
  }
  return {
    bodyL: count > 0 ? sumL / count : 0.55,
    matchesTone: indexBodyTones(tones.values()),
  };
};

export const createEyeProfiles = (model: CompiledModel, scene: AuditSceneGeometry) => {
  const stamps = indexStamps(model);
  const profiles = new Map<string | null, ReturnType<typeof buildProfile>>();
  const owners = indexEyeOwners(scene, model.faceRig?.heads ?? []);
  const charts = new Map<TextureAsset, Map<string, ChartStats>>();
  const chartFor = (obb: AuditObb) => {
    const north = ownedNorthFace(obb, model);
    if (!north) return;
    const {
      tex,
      uv: [u, v, s, t],
    } = north;
    if (!tex.raster) return;
    const uv: UvRect = [Math.min(u, s), Math.min(v, t), Math.max(u, s), Math.max(v, t)];
    let cache = charts.get(tex);
    if (!cache) charts.set(tex, (cache = new Map()));
    const key = uv.join(',');
    let stats = cache.get(key);
    if (!stats) {
      const [x, y, right, bottom] = uv;
      const stamp = stamps(tex.id, x, y, right - x, bottom - y);
      stats = collectTonesForUv(scene.paint.get(tex).raster(), uv, stamp?.pixels() ?? []);
      cache.set(key, stats);
    }
    return stats;
  };
  const profileFor = (box: AuditObb) => {
    let result = profiles.get(box.parentId);
    if (!result) {
      result = buildProfile(owners.solids(box.parentId), chartFor);
      profiles.set(box.parentId, result);
    }
    return result;
  };
  return {
    profileFor,
    stamps,
    owners,
    score: indexScores(),
    ...indexEyeMasks(model, scene.paint),
  };
};

type EyeProfiles = ReturnType<typeof createEyeProfiles>;

type MaskedChart = NonNullable<ReturnType<MaskedChartLookup>>;

export const recordEyeColor = (
  ok: OklchColor,
  bodyL: number,
  matchesTone: ToneMatch,
  acc: EyeSampleAcc,
  pixels: number,
) => {
  acc.total += pixels;
  const isNeutral = ok.l < 0.3 || (ok.l >= 0.85 && ok.c < 0.045) || matchesTone(ok);
  if (isNeutral) return;
  if (ok.c > acc.maxChroma) acc.maxChroma = ok.c;
  if (ok.l > acc.maxLightness) acc.maxLightness = ok.l;
  if ((ok.c >= 0.135 && ok.l >= 0.5) || (ok.c >= 0.115 && ok.l >= 0.64 && ok.l > bodyL + 0.1)) {
    acc.glowing += pixels;
  }
};

export const naturalEyeColor = (maxChroma: number, glowingRatio: number) =>
  maxChroma < 0.175 && glowingRatio < 0.28;

type Profile = ReturnType<typeof buildProfile>;
const indexScores = () => {
  const tones = new Map<string, OklchColor>();
  const scores = new WeakMap<MaskedChart, WeakMap<Profile, EyeOklchSample>>();
  return (chart: MaskedChart, profile: Profile) => {
    let group = scores.get(chart);
    if (!group) scores.set(chart, (group = new WeakMap()));
    const cached = group.get(profile);
    if (cached) return cached;
    const acc: EyeSampleAcc = { total: 0, glowing: 0, maxChroma: 0, maxLightness: 0 };
    for (const [color, count] of chart.colors()) {
      const tone = tones.get(color) ?? hexToOklch(color);
      tones.set(color, tone);
      recordEyeColor(tone, profile.bodyL, profile.matchesTone, acc, count);
    }
    const result = {
      maxChroma: acc.maxChroma,
      maxLightness: acc.maxLightness,
      glowingRatio: acc.glowing / acc.total,
    };
    group.set(profile, result);
    return result;
  };
};

const evaluateNeonEyeSlot = (
  expr: AuditObb,
  model: CompiledModel,
  profiles: EyeProfiles,
): NeonEyeDetail | null => {
  const node = model.scene.nodes[expr.nodeId];
  if (!node || node.kind !== 'plane') return null;
  const found = profiles.chartFor(node);
  if (
    !found ||
    found.ones === 0 ||
    found.ones === found.total ||
    found.tex.renderMode === 'emissive'
  )
    return null;
  const profile = profiles.profileFor(expr);
  const stats = profiles.score(found, profile);
  if (naturalEyeColor(stats.maxChroma, stats.glowingRatio)) return null;
  return {
    nodeId: expr.nodeId,
    maxChroma: stats.maxChroma,
    maxLightness: stats.maxLightness,
    bodyLightness: profile.bodyL,
    glowingRatio: stats.glowingRatio,
    suggestedFix: {
      target: expr.nodeId,
      field: 'surface',
      hint: `Tone down iris OKLCH chroma/luminance on "${expr.nodeId}" (C=${stats.maxChroma.toFixed(2)}, glow=${Math.round(stats.glowingRatio * 100)}%) to natural hazel, deep amber, slate-blue, or walnut tones.`,
    },
  };
};

/** Detect non-emissive human/animal `expression_slot` irises with glowing/neon OKLCH chroma or luminance. */
export const findNeonEyeSlots = (
  model: CompiledModel,
  profiles: EyeProfiles,
): readonly NeonEyeDetail[] => {
  const exprObbs = profiles.owners.expressions();
  if (exprObbs.length === 0) return [];
  const seen = new Set<string>();
  const out: NeonEyeDetail[] = [];
  for (const expr of exprObbs) {
    if (seen.has(expr.nodeId)) continue;
    seen.add(expr.nodeId);
    const hit = evaluateNeonEyeSlot(expr, model, profiles);
    if (hit) out.push(hit);
  }
  return out.sort((a, b) => compareText(a.nodeId, b.nodeId));
};
