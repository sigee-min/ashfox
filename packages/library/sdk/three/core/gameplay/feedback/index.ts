import { AshfoxImpacts, type ImpactPlayback } from '../../impact';
import * as THREE from 'three';
import type { FeedbackHandle, FeedbackRequest } from '../../../../spec/gameplay/feedback';
import type { AshfoxServices } from '../../vfx';
import type { AshfoxActor, AshfoxCueEvent, AshfoxEntityWorld, AshfoxVfxHandle } from '../../types';

// The effect owner accepts the normal and the remaining twist about +Y.
function feedbackOrientation(pose?: THREE.Quaternion) {
  const up = new THREE.Vector3(0, 1, 0);
  if (!pose) return { normal: up, rotation: 0 };
  const normal = up.clone().applyQuaternion(pose);
  const twist = new THREE.Quaternion().setFromUnitVectors(up, normal).invert().multiply(pose);
  return { normal, rotation: 2 * Math.atan2(twist.y, twist.w) };
}

/** What delivers a cue. Without a measured root velocity its footsteps stay unknown. */
export interface CueSource {
  readonly cueOwner: object;
  readonly world?: AshfoxEntityWorld;
  readonly velocity?: THREE.Vector3;
}
type FeedbackSource = AshfoxActor | AshfoxEntityWorld | CueSource;

export type ActorServices = ReturnType<typeof registerFeedback>;

export function registerFeedback(
  playback: AshfoxServices,
  actors: WeakMap<AshfoxActor, CueSource>,
) {
  const feedback = new ActorFeedback(playback, actors);
  return {
    ...playback,
    feedback,
    invalidateSounds() {
      feedback.impacts.mount();
      playback.invalidateSounds();
    },
    retireOwner(owner: object, stop = false) {
      feedback.retire(owner, stop);
      return playback.retireOwner(owner);
    },
    dispose() {
      feedback.impacts.dispose();
      feedback.stop();
      playback.dispose();
    },
  };
}
type LiveFeedback = FeedbackHandle & {
  until: number;
  flash: boolean;
  owner?: object;
  world?: AshfoxEntityWorld;
};

export function playAssetCue(
  playback: Pick<AshfoxServices, 'spawnVfx' | 'playSound'>,
  cue: Pick<AshfoxCueEvent, 'kind' | 'name'>,
  target: THREE.Object3D,
  owner: object,
) {
  if (cue.kind === 'vfx') void playback.spawnVfx(cue.name, target, owner);
  if (cue.kind === 'sound') void playback.playSound(cue.name, target, owner);
}

/** One per runtime. Bind by delivery kind and cue name, before updating the actors.
 * const flash = { color: [1, 0.35, 0.08] as const, lumens: 140, ticks: 6 };
 * runtime.feedback.bindings.set('sound:shot', { sound: 'shot', flash });
 * const shot = runtime.feedback.play({ sound: 'shot', flash }, muzzle, actor);
 * shot.stop();
 */
class ActorFeedback {
  readonly impacts = new AshfoxImpacts<FeedbackSource>(
    this.play.bind(this),
    this.ownership.bind(this),
  );
  readonly bindings = new Map<string, FeedbackRequest>();
  opaqueBounds?: (anchor: THREE.Object3D, world: AshfoxEntityWorld) => readonly THREE.Box3[];
  onPlay?: (cue: AshfoxCueEvent, handle: FeedbackHandle) => void;
  private readonly active = new Set<LiveFeedback>();
  private time = 0;
  constructor(
    private readonly playback: AshfoxServices,
    private readonly actors: WeakMap<AshfoxActor, CueSource>,
  ) {}

  private ownership(source?: FeedbackSource) {
    if (!source) return {};
    if ('bindDynamicEntity' in source) return { world: source };
    const from = 'cueOwner' in source ? source : this.actors.get(source);
    return { owner: from?.cueOwner, world: from?.world };
  }

  /** The anchor supplies the current world pose. Pass the owning actor or world
   * for automatic teardown. Unowned requests end with the runtime. */
  play(
    request: FeedbackRequest,
    anchor: THREE.Object3D,
    source?: FeedbackSource,
    tick = 0,
    ticksPerSecond = 60,
    impact?: ImpactPlayback,
  ): FeedbackHandle {
    const { effect, attach = 'world', lifetime = 2, gain = 1, seed } = request;
    if (!Number.isFinite(lifetime) || lifetime <= 0 || !Number.isFinite(gain) || gain < 0)
      throw new RangeError('Invalid feedback lifetime or gain');
    const releases: (() => void)[] = [];
    let visual: AshfoxVfxHandle | null = null;
    const ownership = this.ownership(source);
    const cancelFlash =
      request.flash && ownership.world?.impacts
        ? this.flash(request.flash, anchor, ownership.world, tick, ticksPerSecond, impact)
        : undefined;
    const handle = {
      ...ownership,
      until: this.time + lifetime,
      flash: !!cancelFlash,
      stop: () => {
        if (!this.active.delete(handle)) return;
        cancelFlash?.();
        impact?.end();
        for (const release of releases) release();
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
    this.audio(request, point, handle, tick, releases, impact);
    if (effect) {
      const { normal, rotation } = feedbackOrientation(world ? point.quaternion : undefined);
      void this.playback
        .spawnVfx(
          effect,
          point,
          handle,
          {
            attach,
            normal,
            rotation,
            intensity: gain,
            seed,
          },
          impact?.ready,
        )
        .then((v) => {
          if (this.active.has(handle)) visual = v;
          else v?.stop();
        });
    }
    return handle;
  }

  private audio(
    request: FeedbackRequest,
    point: THREE.Object3D,
    handle: LiveFeedback,
    tick: number,
    releases: Array<() => void>,
    impact?: ImpactPlayback,
  ) {
    const context = this.playback.ambience?.listener.context;
    const { sound, gain = 1, priority = 0, seed } = request;
    const layers =
      impact?.hit.response.sounds ??
      (sound ? [{ sound, gain, priority, category: 'SFX' as const }] : []);
    if (!context || context.state === 'running' || 'startRendering' in context)
      for (const layer of layers)
        void this.playback
          .playSound(layer.sound, point, handle, {
            ...layer,
            scope: impact && {
              emitter: impact.emitter,
              ready: impact.ready,
              limit: impact.budgets[layer.category] ?? 0,
            },
            tick,
            seed,
          })
          .then((stop) => {
            if (this.active.has(handle) && stop) releases.push(stop);
            else stop?.();
          });
  }

  private flash(
    flash: NonNullable<FeedbackRequest['flash']>,
    anchor: THREE.Object3D,
    world: AshfoxEntityWorld,
    tick: number,
    ticksPerSecond: number,
    impact?: ImpactPlayback,
  ) {
    const key = impact?.hit.event.key ?? THREE.MathUtils.generateUUID();
    const point = anchor.getWorldPosition(new THREE.Vector3());
    // The impact owner lifts contacts 25 cm off the surface. The socket is
    // already in free space, so submit the corresponding contact below it.
    point.y -= 0.25;
    const lights = world.impacts!;
    lights.play(
      impact?.hit ?? {
        event: {
          key,
          cue: undefined,
          point: point.toArray(),
          normal: [0, 1, 0],
          intensity: 1,
          instance: anchor.uuid,
          generation: 0,
          eventId: key,
          occurrence: 0,
          tick,
          seed: 0,
          deadline: tick,
          attachment: 'world',
          weapon: '',
          surface: '',
          speed: 0,
        },
        response: {
          flash,
          sounds: null,
          effect: null,
          shake: null,
          hitstopTicks: 0,
        },
      },
      ticksPerSecond,
      this.opaqueBounds?.(anchor, world) ?? [],
    );
    return () => lights.cancel(key);
  }

  /** Each cue comes here once, after its pose and socket are sampled. `seconds` is the
   * moment of the crossing on the clock of its clip. */
  deliver(cue: AshfoxCueEvent, anchor: THREE.Object3D, source: CueSource, seconds: number) {
    if (cue.kind === 'event' || cue.cue?.edge !== 'point') return;
    const key = cue.kind + ':' + cue.name;
    const route = this.impacts.bindings.get(key);
    const impact =
      cue.semantic === 'footstep'
        ? this.impacts.footstep(cue, source, seconds)
        : route && this.impacts.posed(cue, source, route);
    if (impact) {
      if ('stop' in impact) this.onPlay?.(cue, impact);
      return;
    }
    const request = this.bindings.get(key);
    if (!request) return playAssetCue(this.playback, cue, anchor, source.cueOwner);
    const handle = this.play(request, anchor, source);
    this.onPlay?.(cue, handle);
  }

  retire(owner: object, stop = false) {
    this.impacts.cancel(owner);
    for (const handle of this.active) {
      if (handle.owner !== owner) continue;
      if (stop) handle.stop();
      else {
        handle.owner = undefined;
        if (!this.playback.retireOwner(handle) && !handle.flash) this.active.delete(handle);
      }
    }
  }

  stop(world?: AshfoxEntityWorld) {
    this.impacts.retire(world);
    for (const handle of this.active) if (!world || handle.world === world) handle.stop();
  }

  update(seconds: number) {
    this.time += seconds;
    this.impacts.follow(this.time);
    for (const handle of this.active) if (handle.until <= this.time) handle.stop();
  }
}
