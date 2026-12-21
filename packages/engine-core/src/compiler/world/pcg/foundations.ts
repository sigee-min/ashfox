import { compareText } from '@ashfox/internal-contracts';
import { placementCorners, placementWorldPoint, type PlacementBox } from '../footprint';
import { hashCoord, PcgConstraintError, type BridgeSpan, type Vec3 } from './routes';
import type { ParcelField, ResolvedParcel } from './parcels';

export type SkirtKind = 'none' | 'plinth' | 'retaining' | 'pilings' | 'keel';

export interface CornerSupport {
  readonly x: number;
  readonly z: number;
  readonly groundY: number;
  readonly waterLevel: number;
  readonly delta: number;
}

export interface SkirtDescriptor {
  readonly id: string;
  readonly ownerCell: readonly [number, number];
  readonly kind: SkirtKind;
  readonly baseY: number;
  readonly skirtBottomY: number;
  readonly embedDepth: number;
  readonly maxDrop: number;
  readonly maxCut: number;
  readonly perimeterDepths: readonly CornerSupport[];
  readonly supportsWater: boolean;
}

export interface ArchetypeRule {
  readonly archetypeId: string;
  readonly roles: readonly string[];
  readonly footprintRange: readonly [number, number, number, number];
  readonly maxSlope: number;
  readonly allowedSkirts: readonly SkirtKind[];
  readonly waterAdjacent?: boolean;
  readonly priority: number;
}

export interface ArchetypeCandidate {
  readonly parcelId: string;
  readonly ownerCell: readonly [number, number];
  readonly archetypeId: string;
  readonly role: string;
  readonly variantSeed: number;
  readonly footprint: readonly [number, number];
  readonly position: Vec3;
  readonly facingDeg: number;
  readonly score: number;
  readonly skirtKind: SkirtKind;
}

export interface FoundationPlan {
  readonly skirts: readonly SkirtDescriptor[];
  readonly bridgeSkirts: readonly SkirtDescriptor[];
  readonly candidates: readonly ArchetypeCandidate[];
}

export interface FoundationOptions {
  readonly embedDepth?: number;
  readonly retainingThreshold?: number;
  readonly maxSkirtDepth?: number;
  readonly maxCandidatesPerParcel?: number;
}

const DEFAULT_EMBED_DEPTH_M = 0.5;
const DEFAULT_RETAINING_THRESHOLD_M = 2.0;
const DEFAULT_MAX_SKIRT_DEPTH_M = 24.0;
const DEFAULT_MAX_CANDIDATES = 3;

const sampleFootprintPerimeter = (
  parcel: ResolvedParcel,
  field: ParcelField,
): readonly CornerSupport[] => {
  const box: PlacementBox = {
    position: parcel.position,
    footprint: parcel.footprint,
    facingDeg: parcel.facingDeg,
  };
  const corners = placementCorners(box);
  const hw = parcel.footprint[0] * 0.5;
  const hd = parcel.footprint[1] * 0.5;
  const mids = [
    [0, -hd],
    [hw, 0],
    [0, hd],
    [-hw, 0],
    [0, 0],
  ] as const;
  const pts: (readonly [number, number])[] = [
    ...corners,
    ...mids.map(([lx, lz]) => {
      const [wx, , wz] = placementWorldPoint(box, [lx, 0, lz]);
      return [wx, wz] as const;
    }),
  ];
  return pts.map(([x, z]) => {
    const s = field.routes.sample(x, z);
    return {
      x,
      z,
      groundY: s.rawElevation,
      waterLevel: s.waterLevel,
      delta: parcel.padElevation - s.rawElevation,
    };
  });
};

const computeParcelSkirt = (
  parcel: ResolvedParcel,
  field: ParcelField,
  embedDepth: number,
  retainingThreshold: number,
  maxSkirtDepth: number,
): SkirtDescriptor => {
  const supports = sampleFootprintPerimeter(parcel, field);
  let minGround = Infinity;
  let maxGround = -Infinity;
  let touchesWater = false;
  for (const pt of supports) {
    if (pt.groundY < minGround) minGround = pt.groundY;
    if (pt.groundY > maxGround) maxGround = pt.groundY;
    if (pt.waterLevel > pt.groundY) touchesWater = true;
  }
  const baseY = parcel.padElevation;
  const maxDrop = Math.max(0, baseY - minGround);
  const maxCut = Math.max(0, maxGround - baseY);
  const isFloatingWater = parcel.waterDepth > 0 && Math.abs(baseY - parcel.waterLevel) < 1e-4;
  let kind: SkirtKind;
  let skirtBottomY: number;
  if (isFloatingWater) {
    kind = 'keel';
    skirtBottomY = baseY - Math.min(0.6, Math.max(0.2, parcel.waterDepth * 0.5));
  } else if (touchesWater) {
    kind = 'pilings';
    skirtBottomY = minGround - embedDepth;
  } else if (maxDrop <= 0.05) {
    kind = 'none';
    skirtBottomY = minGround - embedDepth;
  } else {
    kind = maxDrop > retainingThreshold ? 'retaining' : 'plinth';
    skirtBottomY = minGround - embedDepth;
  }
  if (maxDrop > maxSkirtDepth) {
    throw new PcgConstraintError(
      'skirt_depth_exceeded',
      parcel.id,
      parcel.source,
      `foundation drop ${maxDrop.toFixed(2)}m exceeds limit ${maxSkirtDepth}m`,
    );
  }
  return {
    id: parcel.id,
    ownerCell: parcel.ownerCell,
    kind,
    baseY,
    skirtBottomY,
    embedDepth,
    maxDrop,
    maxCut,
    perimeterDepths: supports,
    supportsWater: touchesWater || isFloatingWater,
  };
};

const computeBridgeSkirt = (
  bridge: BridgeSpan,
  field: ParcelField,
  embedDepth: number,
  maxSkirtDepth: number,
): SkirtDescriptor => {
  const probes = [bridge.start, bridge.mid, bridge.end];
  const supports: CornerSupport[] = probes.map(([x, y, z]) => {
    const s = field.routes.sample(x, z);
    return { x, z, groundY: s.rawElevation, waterLevel: s.waterLevel, delta: y - s.rawElevation };
  });
  let minGround = Infinity;
  let maxGround = -Infinity;
  for (const pt of supports) {
    if (pt.groundY < minGround) minGround = pt.groundY;
    if (pt.groundY > maxGround) maxGround = pt.groundY;
  }
  const baseY = bridge.mid[1];
  const maxDrop = Math.max(0, baseY - minGround);
  if (maxDrop > maxSkirtDepth) {
    throw new PcgConstraintError(
      'skirt_depth_exceeded',
      bridge.id,
      bridge.source,
      `bridge pier drop ${maxDrop.toFixed(2)}m exceeds limit ${maxSkirtDepth}m`,
    );
  }
  return {
    id: bridge.id,
    ownerCell: bridge.ownerCell,
    kind: 'pilings',
    baseY,
    skirtBottomY: minGround - embedDepth,
    embedDepth,
    maxDrop,
    maxCut: Math.max(0, maxGround - baseY),
    perimeterDepths: supports,
    supportsWater: true,
  };
};

const selectCandidates = (
  parcel: ResolvedParcel,
  skirt: SkirtDescriptor,
  rules: readonly ArchetypeRule[],
  seed: number,
  maxCount: number,
): ArchetypeCandidate[] => {
  const [w, d] = parcel.footprint;
  const nearWater = Number.isFinite(parcel.waterDist) && parcel.waterDist <= 24;
  const scored: ArchetypeCandidate[] = [];
  for (const rule of rules) {
    if (!rule.roles.includes(parcel.role)) continue;
    const [minW, maxW, minD, maxD] = rule.footprintRange;
    if (w < minW || w > maxW || d < minD || d > maxD) continue;
    if (parcel.slope > rule.maxSlope) continue;
    if (!rule.allowedSkirts.includes(skirt.kind)) continue;
    if (rule.waterAdjacent && !nearWater && !skirt.supportsWater) continue;
    const hintBonus = rule.archetypeId === parcel.archetypeHint ? 10 : 0;
    const midW = (minW + maxW) * 0.5;
    const midD = (minD + maxD) * 0.5;
    const fitPenalty = Math.abs(w - midW) + Math.abs(d - midD);
    const jitter = hashCoord(
      seed,
      71,
      Math.floor(parcel.position[0]),
      Math.floor(parcel.position[2]),
    );
    const score = rule.priority + hintBonus - fitPenalty * 0.1 + jitter * 0.01;
    const variantSeed = Math.floor(
      hashCoord(seed, 89, Math.floor(parcel.position[0]), Math.floor(parcel.position[2])) *
        0x7fffffff,
    );
    scored.push({
      parcelId: parcel.id,
      ownerCell: parcel.ownerCell,
      archetypeId: rule.archetypeId,
      role: parcel.role,
      variantSeed,
      footprint: parcel.footprint,
      position: parcel.position,
      facingDeg: parcel.facingDeg,
      score,
      skirtKind: skirt.kind,
    });
  }
  if (scored.length === 0) {
    throw new PcgConstraintError(
      'no_archetype_candidate',
      parcel.id,
      parcel.source,
      `no archetype rule matches role=${parcel.role} skirt=${skirt.kind} slope=${parcel.slope.toFixed(2)}`,
    );
  }
  scored.sort(
    (a, b) =>
      b.score - a.score ||
      compareText(a.archetypeId, b.archetypeId) ||
      compareText(a.parcelId, b.parcelId),
  );
  return scored.slice(0, maxCount);
};

/** Computes embedded skirt descriptors and scored archetype candidates for all parcels and bridges. */
export const solveFoundations = (
  field: ParcelField,
  rules: readonly ArchetypeRule[],
  options: FoundationOptions = {},
): FoundationPlan => {
  const embedDepth = options.embedDepth ?? DEFAULT_EMBED_DEPTH_M;
  const retainingThreshold = options.retainingThreshold ?? DEFAULT_RETAINING_THRESHOLD_M;
  const maxSkirtDepth = options.maxSkirtDepth ?? DEFAULT_MAX_SKIRT_DEPTH_M;
  const maxCandidates = options.maxCandidatesPerParcel ?? DEFAULT_MAX_CANDIDATES;
  const skirts: SkirtDescriptor[] = [];
  const candidates: ArchetypeCandidate[] = [];
  for (const parcel of field.parcels) {
    const skirt = computeParcelSkirt(parcel, field, embedDepth, retainingThreshold, maxSkirtDepth);
    skirts.push(skirt);
    candidates.push(
      ...selectCandidates(parcel, skirt, rules, field.routes.base.seed, maxCandidates),
    );
  }
  const bridgeSkirts = field.routes.bridges.map((b) =>
    computeBridgeSkirt(b, field, embedDepth, maxSkirtDepth),
  );
  return { skirts, bridgeSkirts, candidates };
};
