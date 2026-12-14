import type { CompiledHitZone, ModelDamageStateMeta } from './hitzone';
import type { ProjectForwardDirection } from './identity';
import type { AnimationClip } from './motion';
import type { SceneGraph } from './scene';
import type { TextureAsset } from './texture';

export type AssetQualityProfile = 'creature' | 'prop' | 'block';

/**
 * Version-neutral compiler output consumed by the project and target layers.
 * It contains only canonical product semantics; source AST and HIR types do
 * not cross this boundary.
 */
export interface CompiledModel {
  readonly faceRig?: {
    readonly face?: boolean;
    readonly heads: readonly string[];
    readonly winged: boolean;
    readonly eyes: readonly {
      readonly textureId: string;
      readonly bounds: readonly [number, number, number, number];
      readonly pixels: readonly number[];
    }[];
  };
  readonly id: string;
  readonly name: string;
  readonly forward: ProjectForwardDirection;
  readonly profile?: AssetQualityProfile;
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
