import * as THREE from 'three';
import type { FeedbackHandle, FeedbackRequest } from '../../../../spec/gameplay/feedback';
import type { EntityCue } from '../../../../spec/gameplay/entities';
import type { AshfoxServices } from '../../vfx';
import type { AshfoxActor, AshfoxEntityWorld, AshfoxVfxHandle } from '../../types';

// The effect owner accepts the normal and the remaining twist about +Y.
function feedbackOrientation(pose?: THREE.Quaternion) {
  const up = new THREE.Vector3(0, 1, 0);
  if (!pose) return { normal: up, rotation: 0 };
  const normal = up.clone().applyQuaternion(pose);
  const twist = new THREE.Quaternion().setFromUnitVectors(up, normal).invert().multiply(pose);
  return { normal, rotation: 2 * Math.atan2(twist.y, twist.w) };
}

export type ActorServices = ReturnType<typeof registerFeedback>;

export function registerFeedback(
  playback: AshfoxServices,
  actors: WeakMap<AshfoxActor, { cueOwner: object }>,
  bindings: ReadonlyMap<THREE.Object3D, { world: AshfoxEntityWorld }>,
) {
  const feedback = new ActorFeedback(playback, (actor) => ({
    owner: actors.get(actor)?.cueOwner,
    world: bindings.get(actor.root)?.world,
  }));
  return {
    ...playback,
    feedback,
    retireOwner(owner: object, stop = false) {
      feedback.retire(owner, stop);
      playback.retireOwner(owner);
    },
    dispose() {
      feedback.stop();
      playback.dispose();
    },
  };
}
type LiveFeedback = FeedbackHandle & { until: number; owner?: object; world?: AshfoxEntityWorld };

/** One per runtime. Bind by delivery kind and cue name, before advancing the simulation.
 * runtime.feedback.bindings.set('sound:shot', { sound: 'shot', effect: 'flash' });
 * const shot = runtime.feedback.play({ sound: 'shot' }, muzzle);
 * shot.stop();
 */
class ActorFeedback {
  readonly bindings = new Map<string, FeedbackRequest>();
  onPlay?: (cue: EntityCue, handle: FeedbackHandle) => void;
  private readonly active = new Set<LiveFeedback>();
  private time = 0;
  constructor(
    private readonly playback: AshfoxServices,
    private readonly ownerOf: (actor: AshfoxActor) => { owner?: object; world?: AshfoxEntityWorld },
  ) {}

  private ownership(source?: AshfoxActor | AshfoxEntityWorld) {
    if (!source) return {};
    if ('bindDynamicEntity' in source) return { world: source };
    return this.ownerOf(source);
  }

  /** The anchor supplies the current world pose. Pass the owning actor or world
   * for automatic teardown. Unowned requests end with the runtime. */
  play(
    request: FeedbackRequest,
    anchor: THREE.Object3D,
    source?: AshfoxActor | AshfoxEntityWorld,
    tick = 0,
  ): FeedbackHandle {
    const { sound, effect, attach = 'world', lifetime = 2, gain = 1, priority = 0, seed } = request;
    if (!Number.isFinite(lifetime) || lifetime <= 0 || !Number.isFinite(gain) || gain < 0)
      throw new RangeError('Invalid feedback lifetime or gain');
    let release: (() => void) | undefined;
    let visual: AshfoxVfxHandle | null = null;
    const handle = {
      ...this.ownership(source),
      until: this.time + lifetime,
      stop: () => {
        if (!this.active.delete(handle)) return;
        release?.();
        this.playback.retireOwner(handle);
        visual?.stop();
      },
    };
    this.active.add(handle);
    const world = attach === 'world';
    const point = world ? new THREE.Object3D() : anchor;
    if (world) {
      anchor.getWorldPosition(point.position);
      anchor.getWorldQuaternion(point.quaternion);
    }
    const context = this.playback.ambience?.listener.context;
    if (sound && (!context || context.state === 'running' || 'startRendering' in context))
      void this.playback
        .playSound(sound, point, handle, {
          gain,
          priority,
          tick,
          seed,
        })
        .then((stop) => {
          if (this.active.has(handle)) release = stop;
          else stop?.();
        });
    if (effect) {
      const { normal, rotation } = feedbackOrientation(world ? point.quaternion : undefined);
      void this.playback
        .spawnVfx(effect, point, handle, {
          attach,
          normal,
          rotation,
          intensity: gain,
          seed,
        })
        .then((v) => {
          if (this.active.has(handle)) visual = v;
          else v?.stop();
        });
    }
    return handle;
  }

  dispatch(cue: EntityCue, anchor: THREE.Object3D, actor: AshfoxActor) {
    if (cue.edge !== 'point' || cue.reason) return;
    const request =
      this.bindings.get(cue.kind + ':' + cue.name) ??
      (cue.kind === 'sound' ? { sound: cue.name } : { effect: cue.name });
    const handle = this.play(request, anchor, actor, cue.tick);
    this.onPlay?.(cue, handle);
  }

  retire(owner: object, stop = false) {
    for (const handle of this.active) {
      if (handle.owner !== owner) continue;
      if (stop) handle.stop();
      else {
        handle.owner = undefined;
        this.playback.retireOwner(handle);
      }
    }
  }

  stop(world?: AshfoxEntityWorld) {
    for (const handle of this.active) if (!world || handle.world === world) handle.stop();
  }

  update(seconds: number) {
    this.time += seconds;
    for (const handle of this.active) if (handle.until <= this.time) handle.stop();
  }
}
