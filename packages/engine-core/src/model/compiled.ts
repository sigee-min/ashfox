import type { CompiledHitZone, ModelDamageStateMeta } from './hitzone';
import type { ProjectForwardDirection } from './identity';
import type { AnimationClip } from './motion';
import type { SceneGraph } from './scene';
import type { TextureAsset } from './texture';

export type AssetQualityProfile = 'creature' | 'prop' | 'block';

export const MODEL_LOD: Readonly<{
  targetLod1Ratio: number;
  maxLod2Triangles: number;
}> = Object.freeze({ targetLod1Ratio: 0.55, maxLod2Triangles: 60 });
/**
 * Geometry a middle tier cannot lose: the boxes an articulated figure needs, or the crown
 * shell that both tiers of a tree draw.
 */
export type LodMandatory =
  | { readonly triangles: number; readonly boxes: number; readonly crown?: never }
  | {
      readonly triangles: number;
      readonly crown: true;
      readonly reducible: number;
      readonly boxes?: never;
    };

/**
 * The one LOD1 triangle limit: the ratio target, raised to the mandatory cost only where
 * that exceeds it, never above the near tier. A crown shell counts in full and the ratio
 * judges only the rest. A model without a stated cost that is already
 * at the LOD2 proxy floor, outside the enforced profiles, has no part to prune.
 */
export const lod1Allowance = (
  near: number,
  budget: { readonly maxLod1Ratio: number; readonly enforceLods?: boolean },
  mandatory?: LodMandatory,
): number => {
  if (mandatory?.crown) {
    const rest = Math.floor((near - mandatory.triangles) * budget.maxLod1Ratio);
    return Math.min(near, mandatory.triangles + rest);
  }
  const unpruned = !budget.enforceLods && near <= MODEL_LOD.maxLod2Triangles;
  const required = mandatory?.triangles ?? (unpruned ? near : 0);
  return Math.min(near, Math.max(Math.floor(near * budget.maxLod1Ratio), required));
};

/** The basis of a raised limit, as the audit and the exporter report it. */
export const describeLodMandatory = (mandatory: LodMandatory | undefined): string =>
  !mandatory
    ? ''
    : mandatory.crown
      ? ` The crown shell of both tiers needs ${mandatory.triangles}; ${mandatory.reducible} are reducible.`
      : ` ${mandatory.boxes} required boxes need ${mandatory.triangles}.`;

const modelBudget = <K extends string>(
  kind: K,
  maxTriangles: number,
  kib: number,
  maxSkinnedDrawCalls: number,
  maxLod1Ratio: number = MODEL_LOD.targetLod1Ratio,
) => ({
  kind,
  maxTriangles,
  maxGlbBytes: kib * 1024,
  maxDrawCalls: 4,
  maxSkinnedDrawCalls,
  maxLod1Ratio,
  requiredLod2DrawCalls: 1 as const,
  ...MODEL_LOD,
});

export const MODEL_BUDGET_PROFILES = {
  vehicle: Object.freeze({
    enforceLods: true,
    ...modelBudget('vehicle', 24576, 768, 4),
    maxLod2Triangles: 512,
    maxEstimatedVramBytes: 96 * 1024 * 1024,
  }),
  rigged_medium: Object.freeze({
    enforceLods: true,
    ...modelBudget('rigged_medium', 2304, 384, 3),
    minExtent: 1.5,
    minJoints: 8,
  }),
  rigged_large: Object.freeze({
    enforceLods: true,
    ...modelBudget('rigged_large', 3456, 512, 3),
    maxLod2Triangles: 192,
    minExtent: 2,
    minJoints: 20,
  }),
} as const;

export type ModelBudgetProfile = keyof typeof MODEL_BUDGET_PROFILES;
export const BUDGET_PROFILES = Object.keys(MODEL_BUDGET_PROFILES) as ModelBudgetProfile[];
const prop = Object.freeze(modelBudget('prop', 2000, 192, 2, 0.65));
const creature = Object.freeze(modelBudget('creature', 1500, 384, 3));
export const resolveModelBudget = (model: CompiledModel) =>
  model.explicitBudget ?? (model.profile === 'creature' ? creature : prop);

export type ModelBudget = ReturnType<typeof resolveModelBudget>;

/**
 * Version-neutral compiler output consumed by the project and target layers.
 * It contains only canonical product semantics; source AST and HIR types do
 * not cross this boundary.
 */
export interface CompiledModel {
  readonly states?: import('../../../library/sdk/spec/gameNested').ModelStates;
  readonly id: string;
  readonly name: string;
  readonly forward: ProjectForwardDirection;
  readonly profile?: AssetQualityProfile;
  readonly explicitBudget?: (typeof MODEL_BUDGET_PROFILES)[ModelBudgetProfile];
  readonly crowd?: boolean;
  readonly crowdFps?: number;
  /** v1 keeps one model unit aligned with one texture texel. */
  readonly textureDensity: 16;
  readonly textureResolution: readonly [number, number];
  readonly scene: SceneGraph;
  readonly textures: Readonly<Record<string, TextureAsset>>;
  readonly animations: Readonly<Record<string, AnimationClip>>;
  readonly hitzones?: readonly CompiledHitZone[];
  readonly damageState?: ModelDamageStateMeta;
}
