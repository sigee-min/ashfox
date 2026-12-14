import type { CompiledModel } from '../../model/compiled';
import type { BoneNode } from '../../model/scene';
import type { AuditObb } from './primObb';

const MAX_PAW_GROUND_Y = 0.6;

const legChains = (pair: 'front' | 'back') =>
  (['left', 'right'] as const).map((side) => ({ label: pair + '_' + side, side, pair }));
type LegChainIds = ReturnType<typeof legChains>[number];
const HIND_CHAINS = legChains('back');
const FORE_CHAINS = legChains('front');
const segment = (bones: readonly BoneNode[], chain: LegChainIds, role: BoneNode['role']) =>
  bones.find(
    (b) => b.limb === 'leg' && b.side === chain.side && b.pair === chain.pair && b.role === role,
  );

const obbMinY = (o: AuditObb): number =>
  o.center[1] -
  (Math.abs(o.ax[1]) * o.half[0] + Math.abs(o.ay[1]) * o.half[1] + Math.abs(o.az[1]) * o.half[2]);

const findBoneSolids = (
  bones: readonly BoneNode[],
  chain: LegChainIds,
  role: BoneNode['role'],
  solidsByBone: ReadonlyMap<string, readonly AuditObb[]>,
): readonly AuditObb[] => {
  const match = segment(bones, chain, role);
  return match ? (solidsByBone.get(match.id) ?? []) : [];
};

const checkHindChain = (
  chain: LegChainIds,
  bones: readonly BoneNode[],
  solidsByBone: ReadonlyMap<string, readonly AuditObb[]>,
): string | null => {
  const thigh = findBoneSolids(bones, chain, 'upper_limb', solidsByBone);
  const hock = findBoneSolids(bones, chain, 'lower_limb', solidsByBone);
  const paw = findBoneSolids(bones, chain, 'end_limb', solidsByBone);
  if (thigh.length === 0 || hock.length === 0 || paw.length === 0) {
    return `Quadruped ${chain.label} hind leg must define sculpted thigh, hock, and paw segments.`;
  }
  const hasSculptedAngle =
    thigh.some((o) => o.angled) || hock.some((o) => o.angled) || hock.length >= 2;
  if (!hasSculptedAngle) {
    return `Quadruped ${chain.label} hind leg lacks sculpted angled thigh/hock silhouette.`;
  }
  const footMinY = Math.min(...paw.map(obbMinY));
  if (footMinY > MAX_PAW_GROUND_Y) {
    return `Quadruped ${chain.label} paw is ungrounded (minY=${footMinY.toFixed(2)}u > ${MAX_PAW_GROUND_Y}u).`;
  }
  return null;
};

const checkForeChain = (
  chain: LegChainIds,
  bones: readonly BoneNode[],
  solidsByBone: ReadonlyMap<string, readonly AuditObb[]>,
): string | null => {
  const upper = findBoneSolids(bones, chain, 'upper_limb', solidsByBone);
  const lower = findBoneSolids(bones, chain, 'lower_limb', solidsByBone);
  const paw = findBoneSolids(bones, chain, 'end_limb', solidsByBone);
  if (upper.length === 0 || lower.length === 0 || paw.length === 0) {
    return `Quadruped ${chain.label} foreleg must define upper, lower, and grounded paw segments.`;
  }
  const footMinY = Math.min(...paw.map(obbMinY));
  if (footMinY > MAX_PAW_GROUND_Y) {
    return `Quadruped ${chain.label} paw is ungrounded (minY=${footMinY.toFixed(2)}u > ${MAX_PAW_GROUND_Y}u).`;
  }
  return null;
};

/** Validate the 3-part sculpted hind-leg and articulated foreleg convention on quadrupeds. */
export const findQuadrupedLegIssue = (
  model: CompiledModel,
  solidsByBone: ReadonlyMap<string, readonly AuditObb[]>,
): string | null => {
  const bones = Object.values(model.scene.nodes).filter((n): n is BoneNode => n.kind === 'bone');
  const hasQuadHind = HIND_CHAINS.every((c) => segment(bones, c, 'upper_limb'));
  if (!hasQuadHind) return null;
  for (const chain of HIND_CHAINS) {
    const issue = checkHindChain(chain, bones, solidsByBone);
    if (issue) return issue;
  }
  for (const chain of FORE_CHAINS) {
    const issue = checkForeChain(chain, bones, solidsByBone);
    if (issue) return issue;
  }
  return null;
};
