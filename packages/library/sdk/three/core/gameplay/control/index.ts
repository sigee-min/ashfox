import type { EntityMovement, InstanceId } from '../../../../spec/gameplay/entities';
import type { LocalTravel } from '../../../../language/motion';
import * as THREE from 'three';
import type {
  CapsuleConfig,
  CapsuleIntent,
  CapsuleState,
  CapsuleTravel,
} from '../../../../spec/gameplay/control';
import type { SpatialHit, SpatialPoint, SpatialQuery } from '../../../../spec/spatial';
import type { SpatialWorld } from '../../spatial/world';

type CapsuleSpace = Pick<SpatialWorld, 'query'>;
const capsuleEpsilon = 1e-9;
const capsuleDown = new THREE.Vector3(0, -1, 0);
const capsuleUp = new THREE.Vector3(0, 1, 0);
const capsuleZero: SpatialPoint = [0, 0, 0];
// Reserve double elements once. Replacing the entire tuple with integer fills can rebox it each tick.
const capsuleTuple = (): [number, number, number] => [-0, -0, -0];
const capsuleLayers = ['terrain', 'bridge', 'structure', 'door', 'model'] as const;

export class CapsuleMotion implements CapsuleState {
  readonly position = capsuleTuple();
  readonly velocity = capsuleTuple();
  readonly groundNormal = capsuleTuple();
  readonly actual = capsuleTuple();
  readonly rejected = capsuleTuple();
  groundId?: string;
  contactId?: string;
  yawRadians = 0;
  immersion = 0;
  mode: CapsuleState['mode'] = 'airborne';
  status: CapsuleState['status'] = 'ok';
  settledEpoch?: number;

  constructor(feet: SpatialPoint) {
    this.position[0] = feet[0];
    this.position[1] = feet[1];
    this.position[2] = feet[2];
  }
}

/** Scratch belongs to one sequential lane. Outputs live on the caller's state. */
export class CapsuleControl {
  private readonly p = new THREE.Vector3();
  private readonly v = new THREE.Vector3();
  private readonly carry = new THREE.Vector3();
  private readonly request = new THREE.Vector3();
  private readonly left = new THREE.Vector3();
  private readonly dir = new THREE.Vector3();
  private readonly start = new THREE.Vector3();
  private readonly normal = new THREE.Vector3();
  private readonly first = new THREE.Vector3();
  private readonly crease = new THREE.Vector3();
  private readonly origin = capsuleTuple();
  private readonly path = { kind: 'cast' as const, direction: capsuleTuple(), travel: 0 };
  private readonly capsule: SpatialQuery;
  private readonly point: SpatialQuery;
  private readonly water: SpatialQuery;
  private failure?: CapsuleState['status'];
  private contact?: string;

  constructor(
    private readonly config: CapsuleConfig,
    exclude?: string,
  ) {
    const { height, radius, stepHeight, minGroundY, gravity, jumpSpeed, waterDrag, buoyancy } =
      config;
    if (!(
      radius > 0 &&
      height >= 2 * radius &&
      stepHeight >= 0 &&
      minGroundY > 0 &&
      minGroundY <= 1 &&
      gravity >= 0 &&
      jumpSpeed >= 0 &&
      waterDrag >= 0 &&
      buoyancy >= 0 &&
      Number.isFinite(height + stepHeight + gravity + jumpSpeed + waterDrag + buoyancy)
    ))
      throw new RangeError('Invalid capsule configuration');
    this.capsule = {
      origin: this.origin,
      path: this.path,
      layers: capsuleLayers,
      exclude,
      limit: 16,
      probe: { kind: 'capsule', axis: [0, height / 2 - radius, 0], radius },
    };
    this.point = { ...this.capsule, probe: { kind: 'point' } };
    this.water = { ...this.point, layers: ['water'] };
  }

  private cast(world: CapsuleSpace, direction: THREE.Vector3, q = this.capsule) {
    if (this.failure) return;
    if (q === this.capsule) {
      this.p.toArray(this.origin);
      this.origin[1] += this.config.height / 2;
    }
    direction.toArray(this.path.direction);
    const travel = this.path.travel;
    const { status, hits } = world.query(q);
    if (status === 'miss') return;
    if (status !== 'hit') {
      this.failure = status;
      return;
    }
    // Coplanar parts of a posed door can differ by ulps across native solvers.
    // Use the spatial contract's ordinal feature order at a simultaneous contact.
    let best: SpatialHit | undefined;
    let end = Infinity;
    for (let i = 0; i < hits.length; i++) {
      const hit = hits[i]!;
      if (hit.distance > end) break;
      if (
        q === this.capsule &&
        this.normal.fromArray(hit.normal).dot(direction) >= -capsuleEpsilon / Math.max(1, travel)
      )
        continue;
      if (!best) end = hit.distance + 1e-12;
      if (!best || hit.id < best.id) best = hit;
    }
    if (best) this.normal.fromArray(best.normal);
    return best;
  }

  private wet(world: CapsuleSpace) {
    this.p.toArray(this.origin);
    this.origin[1] += this.config.height;
    this.path.travel = this.config.height;
    const h = this.cast(world, capsuleDown, this.water);
    return h ? 1 - h.distance / this.config.height : 0;
  }

  // A closed cast also reports tangency. Only positive separating depth needs repair.
  private recover(world: CapsuleSpace) {
    const half = this.config.height / 2,
      r = this.config.radius;
    for (let i = 0; i < 5; i++) {
      this.p.toArray(this.origin);
      this.origin[1] += half;
      this.path.travel = 0;
      capsuleDown.toArray(this.path.direction);
      const { status, hits } = world.query(this.capsule);
      if (status !== 'hit' && status !== 'miss') {
        this.failure = status;
        return;
      }
      let depth = capsuleEpsilon;
      for (let j = 0; j < hits.length; j++) {
        const h = hits[j]!,
          n = this.normal.fromArray(h.normal);
        const d =
          r +
          (half - r) * Math.abs(n.y) +
          this.dir.fromArray(h.point).sub(this.p).dot(n) -
          half * n.y;
        if (d > depth) {
          this.first.copy(n);
          depth = d;
        }
      }
      if (depth === capsuleEpsilon) return;
      this.p.addScaledVector(this.first, depth);
    }
    this.failure = 'blocked';
  }

  // At a square lip the capsule touches the rounded expansion before its centre
  // reaches the tread. Confirm a walkable top at that witness, never on a ramp.
  private support(world: CapsuleSpace, hit: SpatialHit) {
    if (hit.normal[1] >= this.config.minGroundY) return hit;
    if (hit.normal[1] <= capsuleEpsilon || !this.config.stepHeight) return;
    const id = hit.id;
    this.normal
      .fromArray(hit.point)
      .addScaledVector(capsuleUp, capsuleEpsilon * 8)
      .toArray(this.origin);
    this.origin[0] -= hit.normal[0] * capsuleEpsilon * 8;
    this.origin[2] -= hit.normal[2] * capsuleEpsilon * 8;
    this.path.travel = capsuleEpsilon * 16;
    const top = this.cast(world, capsuleDown, this.point);
    if (top?.id === id && top.normal[1] >= this.config.minGroundY) return top;
  }

  private rise(world: CapsuleSpace) {
    const lift = this.config.stepHeight;
    this.path.travel = lift;
    if (!lift || this.cast(world, capsuleUp)) return false;
    this.start.copy(this.p);
    this.p.y += lift;
    this.path.travel = this.left.length();
    if (!this.cast(world, this.dir)) {
      this.p.add(this.left);
      this.path.travel = lift + capsuleEpsilon;
      const land = this.cast(world, capsuleDown);
      if (land) {
        const drop = land.distance;
        if (this.support(world, land)) {
          this.p.y -= drop;
          return true;
        }
      }
    }
    this.p.copy(this.start);
    return false;
  }

  // Remove incoming travel. Above the slope limit preserve downhill slide
  // but never turn horizontal drive into additional vertical speed.
  private clip(motion: THREE.Vector3, n: THREE.Vector3) {
    const limit = Math.max(0, motion.y);
    motion.addScaledVector(n, -Math.min(0, motion.dot(n)));
    if (n.y > 0 && n.y < this.config.minGroundY && motion.y > limit) {
      const correction = ((motion.y - limit) * n.y) / (n.x * n.x + n.z * n.z);
      motion.addScaledVector(n, correction).setY(limit);
    }
  }

  private slide(world: CapsuleSpace, walk: boolean) {
    const left = this.left.copy(this.request);
    for (let i = 0; i < 4 && left.lengthSq() > capsuleEpsilon * capsuleEpsilon; i++) {
      this.path.travel = left.length();
      this.dir.copy(left).divideScalar(this.path.travel);
      const h = this.cast(world, this.dir);
      if (!h) {
        this.p.add(left);
        return;
      }
      this.contact = h.id;
      const distance = h.distance;
      if (i === 0) this.first.copy(this.normal);
      if (i === 0 && walk && this.rise(world)) return;
      if (i === 0) this.normal.copy(this.first);
      this.p.addScaledVector(this.dir, distance);
      left.addScaledVector(this.dir, -distance);
      const n = this.normal;
      this.clip(this.v, n);
      this.clip(left, n);
      if (i === 0) this.first.copy(n);
      else if (left.dot(this.first) < 0) {
        this.crease.crossVectors(this.first, n).normalize();
        left.copy(this.crease.multiplyScalar(left.dot(this.crease)));
      }
    }
  }

  private propose(intent: CapsuleIntent, dt: number, wet: number, ground?: SpatialHit) {
    const c = this.config;
    if (ground) {
      if (intent.support?.id === ground.id) this.carry.fromArray(intent.support.delta);
      else this.carry.fromArray(ground.velocity).multiplyScalar(dt);
      if (intent.jump) this.v.y = c.jumpSpeed;
      else this.v.y = Math.max(0, this.v.y);
    } else this.carry.setScalar(0);
    this.v.add(this.dir.fromArray(intent.impulse ?? capsuleZero));
    const force = c.gravity * (wet * c.buoyancy - 1);
    if (!ground || this.v.y > 0 || force > 0) this.v.y += dt * force;
    const drag = 1 / (1 + c.waterDrag * wet * dt);
    this.v.multiplyScalar(drag);
    this.request.multiplyScalar(drag).addScaledVector(this.v, dt).add(this.carry);
  }

  private drive(travel: CapsuleTravel, dt: number, yaw: number) {
    if (travel.kind === 'host') {
      this.request.fromArray(travel.velocity).multiplyScalar(dt);
      return yaw;
    }
    const t = travel.delta.translation,
      c = Math.cos(yaw),
      s = Math.sin(yaw);
    this.request.set(c * t[0] + s * t[2], t[1], c * t[2] - s * t[0]);
    return yaw + travel.delta.radians;
  }

  step(
    world: CapsuleSpace,
    epoch: number,
    s: CapsuleMotion,
    intent: CapsuleIntent,
    travel: CapsuleTravel,
    dt: number,
  ): CapsuleMotion {
    this.failure = undefined;
    this.contact = undefined;
    this.p.fromArray(s.position);
    this.v.fromArray(s.velocity);
    const yaw = this.drive(travel, dt, s.yawRadians);
    s.contactId = undefined;
    s.status = 'ok';
    s.actual[0] = s.actual[1] = s.actual[2] = 0;
    s.rejected[0] = s.rejected[1] = s.rejected[2] = 0;
    if (!(dt > 0 && Number.isFinite(dt) && Number.isFinite(yaw))) {
      s.status = 'invalid';
      return s;
    }
    const settled =
      s.settledEpoch === epoch &&
      !intent.jump &&
      !intent.support &&
      this.dir.fromArray(intent.impulse ?? capsuleZero).lengthSq() === 0;
    if (settled && this.request.lengthSq() === 0) {
      s.yawRadians = yaw;
      return s;
    }
    s.settledEpoch = undefined;
    let walk = settled;
    if (settled) {
      this.carry.setScalar(0);
      this.request.multiplyScalar(1 / (1 + this.config.waterDrag * s.immersion * dt));
    } else {
      this.recover(world);
      const wet = this.wet(world);
      this.path.travel = capsuleEpsilon;
      const floor = this.cast(world, capsuleDown);
      const support = floor && this.support(world, floor);
      if (!this.failure) this.propose(intent, dt, wet, support);
      walk = !!support;
    }
    if (!Number.isFinite(this.request.lengthSq())) {
      s.status = 'invalid';
      return s;
    }
    walk = walk && this.request.y === 0 && this.v.y === 0;
    this.slide(world, walk);
    this.finish(world, epoch, s, walk);
    if (!this.failure) s.yawRadians = yaw;
    return s;
  }

  private finish(world: CapsuleSpace, epoch: number, s: CapsuleMotion, walk: boolean) {
    this.path.travel = walk ? this.config.stepHeight + capsuleEpsilon : capsuleEpsilon;
    const hit = this.cast(world, capsuleDown);
    const landingY = hit ? this.p.y - hit.distance : this.p.y;
    const ground = hit && this.support(world, hit);
    const id = ground?.id;
    const stationary = ground && this.dir.fromArray(ground.velocity).lengthSq() === 0;
    if (ground) {
      this.p.y = landingY;
      this.first.fromArray(ground.normal);
      this.v.y = Math.max(0, this.v.y);
    }
    const immersion = this.wet(world);
    if (this.failure) {
      s.status = this.failure;
      this.request.toArray(s.rejected);
      return;
    }
    s.contactId = this.contact;
    s.groundId = id;
    if (id) this.first.toArray(s.groundNormal);
    else s.groundNormal[0] = s.groundNormal[1] = s.groundNormal[2] = 0;
    s.immersion = immersion;
    s.mode = id ? 'grounded' : immersion > 0 ? 'swimming' : 'airborne';
    this.v.toArray(s.velocity);
    this.dir.fromArray(s.position);
    this.p.toArray(s.position);
    this.p.sub(this.dir).toArray(s.actual);
    this.request.sub(this.p).toArray(s.rejected);
    if (
      stationary &&
      !this.v.lengthSq() &&
      !this.carry.lengthSq() &&
      immersion * this.config.buoyancy <= 1
    )
      s.settledEpoch = epoch;
  }
}

/** Bind move through EntitySimulation.ready once per generation. Set velocity in
 * world m/s before each tick. Extracted root travel takes precedence. */
export class CapsuleMotor {
  velocity: SpatialPoint = capsuleZero;
  jump = false;
  impulse?: SpatialPoint;
  support?: CapsuleIntent['support'];
  private readonly host = { kind: 'host' as const, velocity: capsuleZero };
  private readonly root = {
    kind: 'root' as const,
    delta: { translation: capsuleZero, radians: 0 } as LocalTravel,
  };
  private readonly control: CapsuleControl;
  private state = new CapsuleMotion(capsuleZero);
  private active = false;
  private readonly frame = {
    pos: this.state.position,
    basis: [capsuleTuple(), capsuleTuple(), capsuleTuple()] as const,
  };

  constructor(
    config: CapsuleConfig,
    private readonly instance: InstanceId,
  ) {
    this.control = new CapsuleControl(config, instance.id);
  }

  /** Restore the persistent forces of a free motor on an unpublished root. */
  resumeMotion(position: SpatialPoint, velocity: SpatialPoint, yaw: number) {
    this.move.reset();
    const s = this.state;
    for (const i of [0, 1, 2] as const) {
      s.position[i] = position[i];
      s.velocity[i] = velocity[i];
    }
    s.yawRadians = yaw;
    this.active = true;
  }

  get motion(): CapsuleState | undefined {
    return this.active ? this.state : undefined;
  }

  readonly move = Object.assign(
    (input: EntityMovement<SpatialWorld | undefined>) => {
      const { world, epoch, previous, dt, travel, instance } = input;
      if (!world) throw new Error('Capsule movement requires a spatial world');
      if (instance.id !== this.instance.id || instance.generation !== this.instance.generation)
        throw new Error('Capsule belongs to another instance');
      const s = this.state;
      const { pos, basis } = previous;
      if (s.position[0] !== pos[0] || s.position[1] !== pos[1] || s.position[2] !== pos[2]) {
        for (let i = 0; i < 3; i++) s.position[i] = pos[i]!;
        s.settledEpoch = undefined;
      }
      const facing = Math.atan2(basis[2][0], basis[2][2]);
      const turn = facing - s.yawRadians;
      s.yawRadians = this.active
        ? s.yawRadians + Math.atan2(Math.sin(turn), Math.cos(turn))
        : facing;
      this.active = true;
      const before = s.yawRadians;
      this.host.velocity = this.velocity;
      if (travel) this.root.delta = travel;
      this.control.step(world, epoch, s, this, travel ? this.root : this.host, dt);
      this.jump = false;
      this.impulse = this.support = undefined;
      if (s.status !== 'ok') return;
      const angle = s.yawRadians - before;
      if (!angle && !s.actual[0] && !s.actual[1] && !s.actual[2]) return;
      const cos = Math.cos(angle),
        sin = Math.sin(angle);
      for (let i = 0; i < 3; i++) {
        const from = basis[i]!,
          to = this.frame.basis[i]!;
        to[0] = from[0] * cos + from[2] * sin;
        to[1] = from[1];
        to[2] = from[2] * cos - from[0] * sin;
      }
      return this.frame;
    },
    {
      motion: () => this.motion,
      reset: () => {
        this.active = false;
        this.state = new CapsuleMotion(capsuleZero);
        this.frame.pos = this.state.position;
        this.velocity = capsuleZero;
        this.jump = false;
        this.impulse = this.support = undefined;
      },
    },
  );
}
