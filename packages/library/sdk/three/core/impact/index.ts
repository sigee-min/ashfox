import * as THREE from 'three';
import {
  IMPACT_REPLAY_LIMIT,
  impactDelivery,
  resolveImpact,
  type ImpactMatrix,
  type PlayImpact,
} from '../../../spec/impact';
import type { SpatialWorld } from '../spatial/world';
import type { EntityCue, EntityState } from '../../../spec/gameplay/entities';
import type { FeedbackHandle, FeedbackRequest } from '../../../spec/gameplay/feedback';

type ImpactRoute = Pick<PlayImpact, 'weapon' | 'surface' | 'speed' | 'intensity' | 'seed'> & {
  slack: number;
};
type ImpactStream = {
  generation: number;
  retired: number;
  seen: Map<string, number>;
  owner?: object;
};
export type ImpactPlayback = {
  hit: ReturnType<typeof resolveImpact>;
  emitter: object;
  budgets: ImpactMatrix['budgets'];
  ready(): Promise<boolean>;
  end(): void;
};
type ImpactDispatch<ImpactOwner> = (
  request: FeedbackRequest,
  anchor: THREE.Object3D,
  owner: ImpactOwner | undefined,
  tick: number,
  hz: number,
  scope: ImpactPlayback,
) => FeedbackHandle;

function impactGate(delivery: () => ReturnType<typeof impactDelivery>, playing: () => boolean) {
  let late = false;
  let resume: (() => void) | undefined;
  let waiting: Promise<void> | undefined;
  const wake = () => {
    resume?.();
    waiting = resume = undefined;
  };
  const ready = async () => {
    while (playing()) {
      const decision = delivery();
      if (decision === 'play') return true;
      if (decision === 'expired') {
        late = true;
        break;
      }
      await (waiting ??= new Promise<void>((resolve) => {
        resume = resolve;
      }));
    }
    return false;
  };
  return {
    ready,
    wake,
    get late() {
      return late;
    },
  };
}

/** Advance the playback clock before dispatching cues. */
export class AshfoxImpacts<ImpactOwner extends object> {
  readonly bindings = new Map<string, ImpactRoute>();
  private readonly streams = new Map<string, ImpactStream>();
  private readonly active = new Map<
    string,
    {
      stream: ImpactStream;
      owner?: object;
      world?: object;
      handle: FeedbackHandle;
      start(): void;
    }
  >();
  private tick = 0;
  private paused = false;
  private hz = 120;
  private matrix?: ImpactMatrix;
  private disposed = false;
  dispose() {
    this.disposed = true;
    this.mount();
  }
  constructor(
    private readonly dispatch: ImpactDispatch<ImpactOwner>,
    private readonly ownership: (source?: ImpactOwner) => {
      owner?: object;
      world?: object;
    },
  ) {}
  register(load: () => Promise<ImpactMatrix>): {
    impacts: AshfoxImpacts<ImpactOwner>;
    playImpact: AshfoxImpacts<ImpactOwner>['playImpact'];
    loadImpacts: () => Promise<ImpactMatrix>;
  } {
    return {
      impacts: this,
      playImpact: this.playImpact.bind(this),
      loadImpacts: async () => {
        const matrix = await load();
        this.mount(matrix);
        return matrix;
      },
    };
  }
  mount(matrix?: ImpactMatrix) {
    if (matrix === this.matrix || (matrix && this.disposed)) return;
    for (const item of this.active.values()) item.handle.stop();
    this.streams.clear();
    this.matrix = matrix;
  }
  advance(tick: number, hz = 120, paused = false) {
    if (!Number.isSafeInteger(tick) || tick < 0 || !(Number.isFinite(hz) && hz > 0))
      throw new RangeError('Invalid impact clock');
    if (tick < this.tick) for (const item of this.active.values()) item.handle.stop();
    this.tick = tick;
    this.hz = hz;
    this.paused = paused;
    for (const item of this.active.values()) item.start();
  }
  follow(tick: number, period: number) {
    if (this.active.size && tick > this.tick) this.advance(tick, 1 / period, this.paused);
  }
  release(instance: string, generation: number) {
    const stream = this.streams.get(instance);
    if (stream?.generation !== generation) return;
    for (const item of this.active.values()) if (item.stream === stream) item.handle.stop();
    this.streams.delete(instance);
  }
  cancel(owner: object) {
    for (const item of this.active.values())
      if (item.owner === owner || item.world === owner) item.handle.stop();
  }
  retire(owner?: ImpactOwner) {
    if (owner) this.cancel(owner);
    for (const [id, s] of this.streams)
      if (!owner || s.owner === owner) this.release(id, s.generation);
  }
  /** A missing world or incomplete cast never authorizes playback. */
  onFootstep?: (
    cue: EntityCue,
    status: 'unknown' | 'unbound' | 'airborne' | 'silent' | 'contact',
    hit?: PlayImpact,
  ) => void;
  footstep(
    cue: EntityCue,
    anchor: THREE.Object3D,
    actor: ImpactOwner,
    period: number,
    motion: EntityState,
    world?: SpatialWorld,
  ) {
    const policy = this.matrix?.footsteps;
    const drop = (status: 'unknown' | 'airborne' | 'unbound') => {
      this.onFootstep?.(cue, status);
      return { status };
    };
    if (!policy) return drop('unbound');
    if (!world || !cue.anchor) return drop('unknown');
    const { reach, action: weapon, intensity, slack, seed } = policy;
    const [x, y, z] = cue.transform.pos;
    const { hits, status } = world.query({
      origin: [x, y + reach, z],
      probe: { kind: 'point' },
      path: { kind: 'cast', direction: [0, -1, 0], travel: 2 * reach },
      exclude: cue.instance.id,
      limit: 16,
    });
    if (status !== 'hit' && status !== 'miss') return drop('unknown');
    const floor = hits.find((h) => h.layer !== 'water' && h.layer !== 'trigger' && h.normal[1] > 0);
    if (!floor) return drop('airborne');
    const wet = hits.some((h) => h.layer === 'water' && h.distance < floor.distance);
    const surface = wet ? policy.water : String(floor.surface);
    if (!this.matrix?.bindings.some((b) => b.weapon === weapon && b.surface === surface))
      return drop('unbound');
    const speed = new THREE.Vector3()
      .fromArray(motion.current.pos)
      .sub(new THREE.Vector3().fromArray(motion.previous.pos))
      .divideScalar(period)
      .sub(new THREE.Vector3().fromArray(floor.velocity))
      .length();
    const handle = this.posed(
      cue,
      anchor,
      actor,
      period,
      { weapon, surface, speed, intensity, slack, seed: (seed + cue.tick) >>> 0 },
      [...floor.normal],
    );
    if ('event' in handle)
      this.onFootstep?.(cue, handle.silent ? 'silent' : 'contact', handle.event);
    return handle;
  }
  posed(
    cue: EntityCue,
    anchor: THREE.Object3D,
    actor: ImpactOwner,
    period: number,
    route: ImpactRoute,
    support?: PlayImpact['normal'],
  ) {
    const { slack, ...input } = route;
    if (cue.tick > this.tick || this.hz !== 1 / period)
      this.advance(Math.max(this.tick, cue.tick), 1 / period, this.paused);
    return this.playImpact(
      {
        ...input,
        instance: cue.instance.id,
        generation: cue.instance.generation,
        eventId: cue.eventId,
        occurrence: cue.generation,
        tick: cue.tick,
        deadline: cue.tick + slack,
        cue: { clip: cue.clip, cycle: cue.cycle, edge: cue.edge },
        attachment: 'world',
        point: cue.transform.pos,
        normal:
          support ??
          new THREE.Vector3(0, 1, 0)
            .applyQuaternion(anchor.getWorldQuaternion(new THREE.Quaternion()))
            .toArray(),
      },
      actor,
      anchor,
    );
  }
  private claim(
    { instance, generation, key, tick, deadline }: ImpactPlayback['hit']['event'],
    owner?: ImpactOwner,
  ) {
    let stream = this.streams.get(instance);
    if (stream && generation < stream.generation) return 'replaced' as const;
    if (this.tick > deadline) return 'expired' as const;
    if (stream && stream.generation !== generation) {
      this.release(instance, stream.generation);
      stream = undefined;
    }
    if (!stream) {
      stream = { generation, retired: -1, seen: new Map(), owner };
      this.streams.set(instance, stream);
    }
    if (stream.seen.has(key)) return 'duplicate' as const;
    if (tick <= stream.retired) return 'unavailable' as const;
    if (stream.seen.size === IMPACT_REPLAY_LIMIT) {
      let oldest = tick;
      for (const [id, at] of stream.seen) if (at < oldest && !this.active.has(id)) oldest = at;
      if (oldest === tick) return 'unavailable' as const;
      for (const [id, at] of stream.seen)
        if (at === oldest && !this.active.has(id)) stream.seen.delete(id);
      stream.retired = Math.max(stream.retired, oldest);
    }
    stream.seen.set(key, tick);
    return stream;
  }
  playImpact(input: PlayImpact, owner?: ImpactOwner, anchor?: THREE.Object3D) {
    const matrix = this.matrix;
    if (!matrix) return { status: 'unavailable' as const };
    const hit = resolveImpact(input, matrix.bindings, () => true); // mount only validated catalog bindings
    const { event, response } = hit;
    const { key, tick, seed, intensity } = event;
    const world = event.attachment === 'world';
    if (!world && !anchor) return { status: 'unavailable' as const };
    const stream = this.claim(event, owner);
    if (typeof stream === 'string') return { status: stream };
    const point = world ? new THREE.Object3D() : anchor!;
    if (world) {
      point.position.fromArray(event.point);
      point.quaternion.setFromUnitVectors(
        new THREE.Vector3(0, 1, 0),
        new THREE.Vector3().fromArray(event.normal),
      );
    }
    let status: 'wait' | 'play' | 'expired' | 'cancelled' = 'wait';
    let playback: FeedbackHandle | undefined;
    let hz = this.hz;
    const delivery = () => impactDelivery(event, this.tick, this.paused ? 'paused' : 'ready');
    const gate = impactGate(delivery, () => status === 'play');
    const end = () => {
      if (this.active.get(key)?.handle === handle) this.active.delete(key);
      status = 'cancelled';
      gate.wake();
    };
    const handle = {
      event,
      silent: response.sounds === null,
      get late() {
        return gate.late;
      },
      get status() {
        return status;
      },
      stop() {
        end();
        playback?.stop();
      },
      response,
      get hz() {
        return hz;
      },
      age: (fraction = 0) => (status === 'play' ? (this.tick - tick + fraction) / hz : Infinity),
    };
    const start = () => {
      if (delivery() !== 'wait') gate.wake();
      if (status !== 'wait') return;
      status = delivery() as typeof handle.status;
      if (status === 'expired') this.active.delete(key);
      if (status !== 'play') return;
      hz = this.hz;
      playback = this.dispatch(
        {
          effect: response.effect ?? undefined,
          flash: response.flash ?? undefined,
          gain: intensity,
          seed,
          attach: world ? 'world' : 'local',
        },
        point,
        owner,
        tick,
        hz,
        { hit, emitter: stream, budgets: matrix.budgets, ready: gate.ready, end },
      );
    };
    this.active.set(key, { stream, ...this.ownership(owner), handle, start });
    start();
    return handle;
  }
}
