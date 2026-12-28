import type { CompiledHitZone, ModelDamageStateMeta } from './hitzone';
import type { ProjectForwardDirection } from './identity';
import type { AnimationClip } from './motion';
import type { SceneGraph } from './scene';
import type { TextureAsset } from './texture';

export type AssetQualityProfile = 'creature' | 'prop' | 'block';

export const MODEL_LOD = Object.freeze({ targetLod1Ratio: 0.55, maxLod2Triangles: 60 });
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

export const RIGGED_BUDGETS = {
  rigged_medium: Object.freeze({
    ...modelBudget('rigged_medium', 2304, 384, 3),
    minExtent: 1.5,
    minJoints: 8,
  }),
  rigged_large: Object.freeze({
    ...modelBudget('rigged_large', 3456, 512, 3),
    minExtent: 2,
    minJoints: 20,
  }),
} as const;

export type RiggedProfile = keyof typeof RIGGED_BUDGETS;
export const RIGGED_PROFILES = Object.keys(RIGGED_BUDGETS) as RiggedProfile[];
const prop = Object.freeze(modelBudget('prop', 2000, 192, 2, 0.65));
const creature = Object.freeze(modelBudget('creature', 1500, 320, 3));
export const resolveModelBudget = (model: CompiledModel) =>
  model.riggedBudget ?? (model.profile === 'creature' ? creature : prop);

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
  readonly riggedBudget?: (typeof RIGGED_BUDGETS)[RiggedProfile];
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
