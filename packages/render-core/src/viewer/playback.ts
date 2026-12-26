import * as THREE from 'three';
import {
  animationActions,
  applyAshfoxLoop,
  bindEffect,
  isAshfoxLoopClip,
} from '../../../../packages/library/sdk/three/adapters/v185';
import {
  clipAnimatedScaleNodeNames,
  collectGltfExpressionVariants,
  resetGltfExpressionVariants,
  resetUnanimatedExpressionVariants,
} from '../expressionPose';
import { captureNodeRests, restoreNodeRests } from '../glbLoad';
import type { ReducedMotionLike } from './orbit';

type PlaybackMode = 'idle' | 'automatic' | 'explicit' | 'paused' | 'reduced' | 'finished';

export interface ExternalTimelineSpec {
  readonly name: string;
  readonly duration: number;
  readonly loop: boolean;
  readonly poseAt: (seconds: number) => void;
}

const isPlaying = (m: PlaybackMode): boolean => m === 'automatic' || m === 'explicit';

class PlaybackControllerImpl {
  private effect: { readonly pose: (t: number) => void; readonly dispose: () => void } | null =
    null;
  private mixer: THREE.AnimationMixer | null = null;
  private rests: ReturnType<typeof captureNodeRests> | null = null;
  private actions = new Map<string, THREE.AnimationClip>();
  private action: THREE.AnimationAction | null = null;
  private activeClip: string | null = null;
  private playback: PlaybackMode = 'idle';
  private speed = 1;
  private variants: ReturnType<typeof collectGltfExpressionVariants> = [];
  private scaleNames: ReadonlySet<string> = new Set();
  private readonly tracked = new Set<THREE.AnimationAction>();

  constructor(private readonly reducedQuery: ReducedMotionLike) {}

  private setMode(mode: PlaybackMode): void {
    this.playback = mode;
    if (this.action) this.action.paused = !isPlaying(mode);
  }

  private sample(delta = 0): void {
    if (!this.mixer || !this.action) return;
    this.mixer.update(delta);
    this.effect?.pose(this.action.time);
    resetUnanimatedExpressionVariants(this.variants, this.scaleNames);
  }

  private isFinished(): boolean {
    return Boolean(
      this.action &&
      this.action.loop !== THREE.LoopRepeat &&
      this.action.time >= (this.action.getClip().duration || 0),
    );
  }

  private hasExpr(names: ReadonlySet<string>): boolean {
    return this.variants.some((e) => e.matchNames.some((n) => names.has(n)));
  }

  private clearToRest(): null {
    this.mixer?.stopAllAction();
    if (this.rests) restoreNodeRests(this.rests);
    resetGltfExpressionVariants(this.variants);
    this.effect?.pose(0);
    this.action = this.activeClip = null;
    this.scaleNames = new Set();
    this.playback = 'idle';
    return null;
  }

  private swapAction(next: THREE.AnimationAction, fade: boolean): void {
    if (!fade) return void this.mixer!.stopAllAction();
    for (const t of this.tracked) if (t !== this.action && t !== next) t.stop();
    this.action!.fadeOut(0.2);
    next.fadeIn(0.2);
  }

  private applyClip(name: string | null, nextMode: PlaybackMode, instant: boolean): string | null {
    if (!name) return this.clearToRest();
    const clip = this.actions.get(name);
    if (!clip || !this.mixer) return null;
    const next = this.mixer.clipAction(clip);
    const nextNames = clipAnimatedScaleNodeNames(clip);
    const expr = this.hasExpr(this.scaleNames) || this.hasExpr(nextNames);
    const fade = Boolean(
      this.action &&
      this.action !== next &&
      !instant &&
      !this.reducedQuery.matches &&
      isPlaying(nextMode) &&
      !expr,
    );
    this.swapAction(next, fade);
    this.tracked.add(next);
    this.scaleNames = nextNames;
    resetGltfExpressionVariants(this.variants);
    this.action = next;
    applyAshfoxLoop(next, isAshfoxLoopClip(clip));
    next.reset();
    this.setMode(nextMode);
    next.play();
    this.activeClip = name;
    this.mixer.timeScale = this.speed;
    if (!isPlaying(this.playback) || !fade) this.sample(0);
    return this.activeClip;
  }

  attach(
    root: THREE.Object3D,
    animations?: readonly THREE.AnimationClip[],
    previewClip?: string | null,
  ): void {
    this.dispose();
    const effect = bindEffect(root);
    this.effect = effect;
    effect.pose(0);
    this.rests = captureNodeRests(root);
    this.variants = collectGltfExpressionVariants(root);
    this.mixer = new THREE.AnimationMixer(root);
    const clips = effect.clips(Array.isArray(animations) ? [...animations] : []);
    this.actions = animationActions(clips);
    if (this.actions.size === 0 || previewClip === null) return;
    const req =
      previewClip ||
      (root.userData as { ashfoxPreviewClip?: string } | undefined)?.ashfoxPreviewClip;
    const rest = clips.filter((clip) =>
      ['rest', 'aim_rest'].includes(String(clip.userData.ashfoxPurpose)),
    );
    const defaults = rest.length ? rest : clips;
    const preferred =
      req ??
      (this.actions.has('idle')
        ? 'idle'
        : defaults.length === 1
          ? [...this.actions].find(([, clip]) => clip === defaults[0])?.[0]
          : undefined);
    if (!preferred) return;
    if (!this.actions.has(preferred)) throw new Error('Unknown preview action ' + preferred);
    this.applyClip(preferred, this.reducedQuery.matches ? 'reduced' : 'automatic', true);
  }

  attachExternal(spec: ExternalTimelineSpec): void {
    this.dispose();
    const clip = new THREE.AnimationClip(spec.name, spec.duration, []);
    clip.userData.ashfoxLoop = spec.loop ? 'loop' : 'once';
    this.effect = { pose: spec.poseAt, dispose: () => {} };
    this.mixer = new THREE.AnimationMixer(new THREE.Object3D());
    this.actions.set(spec.name, clip);
    this.applyClip(spec.name, this.reducedQuery.matches ? 'reduced' : 'automatic', true);
  }

  select(name: string | null, start = true, instant = false): string | null {
    const mode: PlaybackMode = start
      ? 'explicit'
      : this.playback === 'finished'
        ? 'paused'
        : this.playback;
    return this.applyClip(name, mode, instant);
  }

  syncReducedMotion(): void {
    if (!this.action) return;
    if (this.reducedQuery.matches && this.playback === 'automatic') this.setMode('reduced');
    else if (!this.reducedQuery.matches && this.playback === 'reduced') this.setMode('automatic');
  }

  setPlaying(next: boolean): void {
    if (!this.action) return;
    if (next && this.isFinished()) this.action.time = 0;
    this.setMode(next ? 'explicit' : 'paused');
  }

  setSpeed(rate: number): void {
    const v = Number(rate);
    this.speed = Number.isFinite(v) && v > 0 ? Math.min(4, Math.max(0.1, v)) : 1;
    if (this.mixer) this.mixer.timeScale = this.speed;
  }

  seekTime(seconds: number): void {
    if (!this.mixer || !this.action) return;
    for (const t of this.tracked) if (t !== this.action) t.stop();
    const dur = this.action.getClip().duration || 0;
    this.action.enabled = true;
    this.action.setEffectiveWeight(1);
    this.action.time = Number.isFinite(seconds) ? Math.min(dur, Math.max(0, seconds)) : 0;
    const prev = this.mixer.timeScale;
    this.mixer.timeScale = 1;
    this.action.paused = !isPlaying(this.playback);
    this.sample(0);
    this.mixer.timeScale = prev;
  }

  seek = (norm01: number): void =>
    this.seekTime(
      Math.min(1, Math.max(0, Number(norm01) || 0)) * (this.action?.getClip().duration ?? 0),
    );

  replay(options?: { readonly auto?: boolean }): void {
    const auto = Boolean(options?.auto);
    if (!this.mixer || !this.actions.size) return;
    if (auto && (this.reducedQuery.matches || this.playback === 'paused')) return;
    if (!this.activeClip) return;
    this.applyClip(this.activeClip, auto ? 'automatic' : 'explicit', true);
  }

  update(delta: number): void {
    if (!this.mixer || !this.action || !isPlaying(this.playback)) return;
    this.sample(delta);
    if (this.isFinished()) this.setMode('finished');
  }

  getExpressionVariantScales = () =>
    this.variants.map(({ object, isNeutral }) => {
      const ud = object.userData as { ashfoxId?: string; name?: string } | undefined;
      return {
        id: ud?.ashfoxId || ud?.name || object.name,
        isNeutral,
        scale: object.scale.toArray(),
      };
    });

  getState() {
    const duration = this.action?.getClip().duration ?? 0;
    const time =
      !this.action || !(duration > 0)
        ? 0
        : this.action.loop === THREE.LoopRepeat
          ? this.action.time % duration
          : Math.min(this.action.time, duration);
    return {
      clips: [...this.actions.keys()],
      activeClip: this.activeClip,
      playing: isPlaying(this.playback),
      speed: this.speed,
      time,
      duration,
      progress: duration > 0 ? Math.min(1, Math.max(0, time / duration)) : 0,
    };
  }

  dispose(): void {
    if (this.mixer) {
      this.mixer.stopAllAction();
      const root = this.mixer.getRoot();
      if (root) this.mixer.uncacheRoot(root);
      this.mixer = null;
    }
    this.effect?.dispose();
    this.effect = this.rests = this.action = this.activeClip = null;
    this.tracked.clear();
    this.variants = [];
    this.scaleNames = new Set();
    this.actions.clear();
    this.playback = 'idle';
  }
}

/** Single canonical clip and effect playback clock shared by developer, landing and thumbnail viewers. */
export const createPlaybackController = (reducedQuery: ReducedMotionLike = { matches: false }) =>
  new PlaybackControllerImpl(reducedQuery);

export type PlaybackState = ReturnType<PlaybackControllerImpl['getState']>;

/** Poses a glTF asset at a deterministic thumbnail timestamp using the canonical playback controller. */
export const poseAssetForThumbnail = (
  root: THREE.Object3D,
  animations: readonly THREE.AnimationClip[] | undefined,
  domain: string,
  peakTimeSec?: number,
): { readonly dispose: () => void } => {
  const ctrl = createPlaybackController({ matches: true });
  const preview = (root.userData as { ashfoxPreviewClip?: string } | undefined)?.ashfoxPreviewClip;
  ctrl.attach(root, animations, preview);
  ctrl.seekTime(Number.isFinite(peakTimeSec) ? peakTimeSec! : domain === 'vfx' ? 0.25 : 0.15);
  return { dispose: () => ctrl.dispose() };
};
