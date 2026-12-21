import { compareText } from '@ashfox/internal-contracts';
import type { Vec3 } from '../../../model/identity';
import { placementCorners, placementWorldPoint, type PlacementBox } from '../footprint';
import { hashCoord, PcgConstraintError, type PcgSourceSpan } from './routes';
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

const probeSupport = (field: ParcelField, x: number, z: number, refY: number): CornerSupport => {
  const s = field.routes.sample(x, z);
  return { x, z, groundY: s.rawElevation, waterLevel: s.waterLevel, delta: refY - s.rawElevation };
};

const sampleFootprintPerimeter = (
  parcel: ResolvedParcel,
  field: ParcelField,
): readonly CornerSupport[] => {
  const box: PlacementBox = {
    position: parcel.position,
    footprint: parcel.footprint,
    facingDeg: parcel.facingDeg,
  };
  const hw = parcel.footprint[0] * 0.5;
  const hd = parcel.footprint[1] * 0.5;
  const mids = [
    [0, -hd],
    [hw, 0],
    [0, hd],
    [-hw, 0],
    [0, 0],
  ] as const;
  return [
    ...placementCorners(box),
    ...mids.map(([lx, lz]) => {
      const [wx, , wz] = placementWorldPoint(box, [lx, 0, lz]);
      return [wx, wz] as const;
    }),
  ].map(([x, z]) => probeSupport(field, x, z, parcel.padElevation));
};

const buildSkirt = (
  id: string,
  ownerCell: readonly [number, number],
  source: PcgSourceSpan,
  baseY: number,
  supports: readonly CornerSupport[],
  embedDepth: number,
  maxSkirtDepth: number,
  label: string,
  selectKind: (
    maxDrop: number,
    touchesWater: boolean,
  ) => { kind: SkirtKind; bottomY: number; water: boolean },
): SkirtDescriptor => {
  let minGround = Infinity;
  let maxGround = -Infinity;
  let touchesWater = false;
  for (const pt of supports) {
    if (pt.groundY < minGround) minGround = pt.groundY;
    if (pt.groundY > maxGround) maxGround = pt.groundY;
    if (pt.waterLevel > pt.groundY) touchesWater = true;
  }
  const maxDrop = Math.max(0, baseY - minGround);
  if (maxDrop > maxSkirtDepth) {
    throw new PcgConstraintError(
      'skirt_depth_exceeded',
      id,
      source,
      `${label} drop ${maxDrop.toFixed(2)}m exceeds limit ${maxSkirtDepth}m`,
    );
  }
  const { kind, bottomY, water } = selectKind(maxDrop, touchesWater);
  return {
    id,
    ownerCell,
    kind,
    baseY,
    skirtBottomY: bottomY === -Infinity ? minGround - embedDepth : bottomY,
    embedDepth,
    maxDrop,
    maxCut: Math.max(0, maxGround - baseY),
    perimeterDepths: supports,
    supportsWater: water,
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
  const px = Math.floor(parcel.position[0]);
  const pz = Math.floor(parcel.position[2]);
  const variantSeed = Math.floor(hashCoord(seed, 89, px, pz) * 0x7fffffff);
  const jitter = hashCoord(seed, 71, px, pz);
  const scored: ArchetypeCandidate[] = [];
  for (const rule of rules) {
    if (!rule.roles.includes(parcel.role)) continue;
    const [minW, maxW, minD, maxD] = rule.footprintRange;
    if (w < minW || w > maxW || d < minD || d > maxD) continue;
    if (parcel.slope > rule.maxSlope) continue;
    if (!rule.allowedSkirts.includes(skirt.kind)) continue;
    if (rule.waterAdjacent && !nearWater && !skirt.supportsWater) continue;
    const hintBonus = rule.archetypeId === parcel.archetypeHint ? 10 : 0;
    const fitPenalty = Math.abs(w - (minW + maxW) * 0.5) + Math.abs(d - (minD + maxD) * 0.5);
    scored.push({
      parcelId: parcel.id,
      ownerCell: parcel.ownerCell,
      archetypeId: rule.archetypeId,
      role: parcel.role,
      variantSeed,
      footprint: parcel.footprint,
      position: parcel.position,
      facingDeg: parcel.facingDeg,
      score: rule.priority + hintBonus - fitPenalty * 0.1 + jitter * 0.01,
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
    const baseY = parcel.padElevation;
    const floating = parcel.waterDepth > 0 && Math.abs(baseY - parcel.waterLevel) < 1e-4;
    const skirt = buildSkirt(
      parcel.id,
      parcel.ownerCell,
      parcel.source,
      baseY,
      sampleFootprintPerimeter(parcel, field),
      embedDepth,
      maxSkirtDepth,
      'foundation',
      (maxDrop, touchesWater) => {
        if (floating) {
          return {
            kind: 'keel',
            bottomY: baseY - Math.min(0.6, Math.max(0.2, parcel.waterDepth * 0.5)),
            water: true,
          };
        }
        if (touchesWater) return { kind: 'pilings', bottomY: -Infinity, water: true };
        const kind: SkirtKind =
          maxDrop <= 0.05 ? 'none' : maxDrop > retainingThreshold ? 'retaining' : 'plinth';
        return { kind, bottomY: -Infinity, water: false };
      },
    );
    skirts.push(skirt);
    candidates.push(
      ...selectCandidates(parcel, skirt, rules, field.routes.base.seed, maxCandidates),
    );
  }
  const bridgeSkirts = field.routes.bridges.map((b) =>
    buildSkirt(
      b.id,
      b.ownerCell,
      b.source,
      b.mid[1],
      [b.start, b.mid, b.end].map(([x, y, z]) => probeSupport(field, x, z, y)),
      embedDepth,
      maxSkirtDepth,
      'bridge pier',
      () => ({ kind: 'pilings', bottomY: -Infinity, water: true }),
    ),
  );
  return { skirts, bridgeSkirts, candidates };
};
