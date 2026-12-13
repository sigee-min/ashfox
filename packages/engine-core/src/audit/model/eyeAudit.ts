import { createLazyValue } from '../../lazy';
import { indexStamps } from './eyeStamps';
import { indexBodyTones } from './eyeTones';
import { indexEyeBounds } from './eyeBounds';
import type { UvRect } from '../../model/identity';
import { compareText } from '@ashfox/internal-contracts';
import type { CompiledModel } from '../../model/compiled';
import type { CubeNode, PlaneNode, TaperNode } from '../../model/scene';
import type { TextureAlphaMask, TextureAsset, TextureCanvasDetail } from '../../model/texture';
import { hexToOklch, type OklchColor } from '../../textures/oklch';
import type { AuditSuggestedFix } from '../contract';
import type { AuditSceneGeometry } from './geometry';
import { indexOwnedSolids } from './exprAudit';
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

const findMaskedChart = (
  node: PlaneNode,
  textures: Readonly<Record<string, TextureAsset>>,
): {
  readonly tex: TextureAsset;
  readonly mask: TextureAlphaMask;
  readonly uv: readonly [number, number, number, number];
} | null => {
  const face = node.faces.front;
  if (!face.enabled || !face.textureId || !face.uv) return null;
  const tex = textures[face.textureId];
  const masks = tex?.raster?.alphaMasks;
  if (!tex || !masks || masks.length === 0) return null;
  const [x0, x1] = [Math.min(face.uv[0], face.uv[2]), Math.max(face.uv[0], face.uv[2])];
  const [y0, y1] = [Math.min(face.uv[1], face.uv[3]), Math.max(face.uv[1], face.uv[3])];
  for (const m of masks) {
    if (m.x < x1 && m.x + m.width > x0 && m.y < y1 && m.y + m.height > y0 && m.bits.includes('0')) {
      return { tex, mask: m, uv: [x0, y0, x1, y1] };
    }
  }
  return null;
};

// A detail can straddle a stamp. Only subtract texels inside both rectangles.
const bodyAreaFor = (tex: TextureAsset, uv: UvRect, stamps: ReturnType<typeof indexStamps>) => {
  const x = Math.min(uv[0], uv[2]),
    y = Math.min(uv[1], uv[3]);
  const pixels = stamps(tex.id, x, y, Math.abs(uv[2] - uv[0]), Math.abs(uv[3] - uv[1]));
  const visit = pixels?.length
    ? indexEyeBounds(
        pixels.map((i) => {
          const x0 = i % tex.width,
            y0 = Math.floor(i / tex.width);
          return { x0, y0, x1: x0 + 1, y1: y0 + 1 };
        }),
      )
    : undefined;
  return (d: TextureCanvasDetail) => {
    if (d.alpha < 128) return 0;
    const x0 = Math.max(x, d.x),
      y0 = Math.max(y, d.y);
    const x1 = Math.min(Math.max(uv[0], uv[2]), d.x + d.width);
    const y1 = Math.min(Math.max(uv[1], uv[3]), d.y + d.height);
    if (x1 <= x0 || y1 <= y0) return 0;
    let area = (x1 - x0) * (y1 - y0);
    visit?.({ x0, y0, x1, y1 }, (pixel) => {
      area -=
        (Math.min(x1, pixel.x1) - Math.max(x0, pixel.x0)) *
        (Math.min(y1, pixel.y1) - Math.max(y0, pixel.y0));
      return false;
    });
    return area;
  };
};

const indexDetails = (details: readonly TextureCanvasDetail[]) => {
  const entries = details.map((detail, order) => ({
    detail,
    order,
    x0: detail.x,
    y0: detail.y,
    x1: detail.x + detail.width,
    y1: detail.y + detail.height,
  }));
  const visit = indexEyeBounds(entries);
  return ([u, v, s, t]: UvRect) => {
    const matches: typeof entries = [];
    visit(
      { x0: Math.min(u, s), y0: Math.min(v, t), x1: Math.max(u, s), y1: Math.max(v, t) },
      (item) => {
        matches.push(item);
        return false;
      },
    );
    return matches.sort((a, b) => a.order - b.order).map((item) => item.detail);
  };
};

const collectTonesForUv = (
  details: readonly TextureCanvasDetail[],
  bodyArea: ReturnType<typeof bodyAreaFor>,
) => {
  const tones = new Map<string, OklchColor>();
  let sumL = 0;
  let count = 0;
  for (const d of details) {
    const area = bodyArea(d);
    if (area <= 0) continue;
    const key = d.color.toLowerCase();
    const ok = tones.get(key) ?? hexToOklch(key);
    tones.set(key, ok);
    sumL += ok.l * area;
    count += area;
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
  const indexes = new Map<TextureAsset, ReturnType<typeof indexDetails>>();
  const detailsFor = (tex: TextureAsset, uv: UvRect) => {
    let query = indexes.get(tex);
    if (!query) {
      query = indexDetails(tex.raster?.canvasDetails ?? []);
      indexes.set(tex, query);
    }
    return query(uv);
  };
  const owned = createLazyValue(() => indexOwnedSolids(scene));
  const charts = new Map<TextureAsset, Map<string, ChartStats>>();
  const chartFor = (obb: AuditObb) => {
    const north = ownedNorthFace(obb, model);
    if (!north) return;
    const { tex, uv } = north;
    let cache = charts.get(tex);
    if (!cache) charts.set(tex, (cache = new Map()));
    const key = uv.join(',');
    let stats = cache.get(key);
    if (!stats) {
      stats = collectTonesForUv(detailsFor(tex, uv), bodyAreaFor(tex, uv, stamps));
      cache.set(key, stats);
    }
    return stats;
  };
  const profileFor = (box: AuditObb) => {
    let result = profiles.get(box.parentId);
    if (!result) {
      result = buildProfile(owned()(box.parentId), chartFor);
      profiles.set(box.parentId, result);
    }
    return result;
  };
  return { profileFor, detailsFor, stamps };
};

type EyeProfiles = ReturnType<typeof createEyeProfiles>;

const isOpaqueMaskPixel = (mask: TextureAlphaMask, px: number, py: number): boolean => {
  const lx = px - mask.x;
  const ly = py - mask.y;
  return (
    lx >= 0 &&
    ly >= 0 &&
    lx < mask.width &&
    ly < mask.height &&
    mask.bits[ly * mask.width + lx] === '1'
  );
};

const countMaskOverlapPixels = (
  mask: TextureAlphaMask,
  ox0: number,
  ox1: number,
  oy0: number,
  oy1: number,
): number => {
  let count = 0;
  for (let py = oy0; py < oy1; py += 1) {
    for (let px = ox0; px < ox1; px += 1) {
      if (isOpaqueMaskPixel(mask, px, py)) count += 1;
    }
  }
  return count;
};

const accumulateEyeDetail = (
  d: TextureCanvasDetail,
  mask: TextureAlphaMask,
  uv: readonly [number, number, number, number],
  bodyL: number,
  matchesTone: ToneMatch,
  acc: EyeSampleAcc,
): void => {
  if (d.alpha < 128) return;
  const ox0 = Math.max(Math.floor(uv[0]), d.x);
  const ox1 = Math.min(Math.ceil(uv[2]), d.x + d.width);
  const oy0 = Math.max(Math.floor(uv[1]), d.y);
  const oy1 = Math.min(Math.ceil(uv[3]), d.y + d.height);
  if (ox1 <= ox0 || oy1 <= oy0) return;
  const pixels = countMaskOverlapPixels(mask, ox0, ox1, oy0, oy1);
  if (pixels === 0) return;
  const ok = hexToOklch(d.color);
  recordEyeColor(ok, bodyL, matchesTone, acc, pixels);
};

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

const sampleEyeOklch = (
  details: readonly TextureCanvasDetail[],
  mask: TextureAlphaMask,
  uv: readonly [number, number, number, number],
  bodyL: number,
  matchesTone: ToneMatch,
): EyeOklchSample | null => {
  const acc: EyeSampleAcc = { total: 0, glowing: 0, maxChroma: 0, maxLightness: 0 };
  for (const d of details) accumulateEyeDetail(d, mask, uv, bodyL, matchesTone, acc);
  return acc.total > 0
    ? {
        maxChroma: acc.maxChroma,
        maxLightness: acc.maxLightness,
        glowingRatio: acc.glowing / acc.total,
      }
    : null;
};

const evaluateNeonEyeSlot = (
  expr: AuditObb,
  model: CompiledModel,
  profiles: EyeProfiles,
): NeonEyeDetail | null => {
  const node = model.scene.nodes[expr.nodeId];
  if (!node || node.kind !== 'plane') return null;
  const found = findMaskedChart(node, model.textures);
  if (!found || found.tex.renderMode === 'emissive') return null;
  const profile = profiles.profileFor(expr);
  const stats = sampleEyeOklch(
    profiles.detailsFor(found.tex, found.uv),
    found.mask,
    found.uv,
    profile.bodyL,
    profile.matchesTone,
  );
  if (!stats || naturalEyeColor(stats.maxChroma, stats.glowingRatio)) return null;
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
  scene: AuditSceneGeometry,
  profiles: EyeProfiles,
): readonly NeonEyeDetail[] => {
  const exprObbs = scene.obbs.filter((o) => o.isExpression === true);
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
