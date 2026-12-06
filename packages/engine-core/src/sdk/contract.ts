import type { HookSchemaDecl } from '../hooks/contract';
import type { ModelDamageStateMeta } from '../model/hitzone';

export const SDK_TARGETS = ['three', 'unity', 'godot'] as const;

export type SdkTarget = (typeof SDK_TARGETS)[number];

export interface GeneratedSdkFile {
  readonly target: SdkTarget;
  readonly fileName: string;
  readonly content: string;
}

interface SdkManifestSoundVariant {
  readonly id: string;
  readonly file: string;
  readonly durationSeconds?: number;
  readonly sampleRate?: number;
  readonly channels?: number;
  readonly playback?: {
    readonly kind: string;
    readonly startFrame?: number;
    readonly endFrame?: number;
  };
  /** True for long ambient/loop tracks that should stream instead of preloading. */
  readonly stream?: boolean;
  /** Variant-level codec override (e.g. streamed variants transcoded inside a wav pack). */
  readonly codec?: 'wav' | 'ogg';
}

interface SdkManifestCrowdClip {
  readonly id: number;
  readonly startRow: number;
  readonly frameCount: number;
  readonly durationSeconds: number;
  readonly loop: 'once' | 'loop' | 'hold_on_last_frame';
}

interface SdkManifestCrowd {
  readonly texture: string;
  readonly meta: string;
  readonly boneCount: number;
  readonly texelsPerBone: 3;
  readonly width: number;
  readonly height: number;
  readonly fps: number;
  readonly format: 'rgba16f';
  readonly normalScale?: readonly [number, number, number];
  readonly clips: Readonly<Record<string, SdkManifestCrowdClip>>;
}

export interface SdkManifestAsset {
  readonly id: string;
  readonly kind: 'model' | 'structure' | 'sprite' | 'sound' | 'vfx' | 'world';
  readonly path?: string;
  readonly model?: string;
  readonly image?: string;
  readonly meta?: string;
  readonly vfxSpec?: string;
  /** VFX timing from the compiled `.vfx.json`; runtimes keep `loop` alive and retire `once` at durationSeconds. */
  readonly loop?: 'once' | 'loop';
  readonly durationSeconds?: number;
  readonly hooks?: string;
  readonly codec?: 'wav' | 'ogg';
  readonly clips?: readonly { readonly name: string; readonly durationSeconds: number }[];
  readonly variants?: readonly SdkManifestSoundVariant[];
  readonly colliders?: unknown;
  readonly damageState?: ModelDamageStateMeta;
  readonly crowd?: SdkManifestCrowd;
  readonly width?: number;
  readonly height?: number;
  readonly pixelsPerUnit?: number;
  readonly filter?: 'nearest' | 'linear';
  readonly nineSlice?: {
    readonly left: number;
    readonly right: number;
    readonly top: number;
    readonly bottom: number;
  };
}

export interface SdkManifestInput {
  readonly name?: string;
  readonly baseUrl?: string;
  readonly assets: readonly SdkManifestAsset[];
}

export interface SdkGenerationOptions {
  readonly namespace?: string;
  readonly hookNamespace?: string;
  readonly classPrefix?: string;
  readonly manifest?: SdkManifestInput;
  readonly hookSchemas?: readonly HookSchemaDecl[];
}

export interface SdkTargetStrategy {
  readonly target: SdkTarget;
  readonly files: (options?: SdkGenerationOptions) => readonly GeneratedSdkFile[];
}
