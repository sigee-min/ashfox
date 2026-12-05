import type { CompiledModel } from '../../model/compiled';
import type { BoneNode } from '../../model/scene';
import type { AuditObb } from './primObb';

const MAX_PAW_GROUND_Y = 0.6;

interface LegChainIds {
  readonly label: string;
  readonly proximalRe: RegExp;
  readonly distalRe: RegExp;
  readonly footRe: RegExp;
}

const HIND_CHAINS: readonly LegChainIds[] = [
  {
    label: 'back_left',
    proximalRe: /(?:^|\/)(?:back_left_thigh|bl_thigh)$/i,
    distalRe: /(?:^|\/)(?:back_left_hock|bl_hock)$/i,
    footRe: /(?:^|\/)(?:back_left_paw|bl_paw)$/i,
  },
  {
    label: 'back_right',
    proximalRe: /(?:^|\/)(?:back_right_thigh|br_thigh)$/i,
    distalRe: /(?:^|\/)(?:back_right_hock|br_hock)$/i,
    footRe: /(?:^|\/)(?:back_right_paw|br_paw)$/i,
  },
];

const FORE_CHAINS: readonly LegChainIds[] = [
  {
    label: 'front_left',
    proximalRe: /(?:^|\/)(?:front_left_upper|fl_upper)$/i,
    distalRe: /(?:^|\/)(?:front_left_lower|fl_lower)$/i,
    footRe: /(?:^|\/)(?:front_left_paw|fl_paw)$/i,
  },
  {
    label: 'front_right',
    proximalRe: /(?:^|\/)(?:front_right_upper|fr_upper)$/i,
    distalRe: /(?:^|\/)(?:front_right_lower|fr_lower)$/i,
    footRe: /(?:^|\/)(?:front_right_paw|fr_paw)$/i,
  },
];

const obbMinY = (o: AuditObb): number =>
  o.center[1] -
  (Math.abs(o.ax[1]) * o.half[0] + Math.abs(o.ay[1]) * o.half[1] + Math.abs(o.az[1]) * o.half[2]);

const findBoneSolids = (
  bones: readonly BoneNode[],
  pattern: RegExp,
  solidsByBone: ReadonlyMap<string, readonly AuditObb[]>,
): readonly AuditObb[] => {
  const match = bones.find((b) => pattern.test(b.id));
  return match ? (solidsByBone.get(match.id) ?? []) : [];
};

const checkHindChain = (
  chain: LegChainIds,
  bones: readonly BoneNode[],
  solidsByBone: ReadonlyMap<string, readonly AuditObb[]>,
): string | null => {
  const thigh = findBoneSolids(bones, chain.proximalRe, solidsByBone);
  const hock = findBoneSolids(bones, chain.distalRe, solidsByBone);
  const paw = findBoneSolids(bones, chain.footRe, solidsByBone);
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
  const upper = findBoneSolids(bones, chain.proximalRe, solidsByBone);
  const lower = findBoneSolids(bones, chain.distalRe, solidsByBone);
  const paw = findBoneSolids(bones, chain.footRe, solidsByBone);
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
  const hasQuadHind = HIND_CHAINS.every((c) => bones.some((b) => c.proximalRe.test(b.id)));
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
