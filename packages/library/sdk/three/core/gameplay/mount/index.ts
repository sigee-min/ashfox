import type { DeltaLink } from '../../../../spec/gameplay/delta';
import * as THREE from 'three';
import type { EntityFrame, InstanceId } from '../../../../spec/gameplay/entities';
import type {
  MountBody,
  MountHost,
  MountInput,
  MountLanding,
  MountOperation,
  MountPort,
  MountRelease,
} from '../../../../spec/gameplay/mount';
import type { SpatialPoint, SpatialQuery } from '../../../../spec/spatial';
import type { SpatialWorld } from '../../spatial/world';

const mountV = (p: SpatialPoint) => new THREE.Vector3(...p);
const mountAxes = (f: EntityFrame) => new THREE.Matrix3().fromArray(f.basis.flat());
const mountPoint = (f: EntityFrame, p: SpatialPoint) =>
  mountV(p).applyMatrix3(mountAxes(f)).add(mountV(f.pos));
const mountSame = (a: InstanceId, b: InstanceId) => a.id === b.id && a.generation === b.generation;
const mountSolid = ['model', 'terrain', 'bridge', 'structure', 'door'] as const;
const mountUp = new THREE.Vector3(0, 1, 0);

function mountSocket({ bone, space }: MountPort): EntityFrame {
  const [x, y, z] = space.rotation.map(THREE.MathUtils.degToRad);
  const local = new THREE.Matrix4().makeRotationFromEuler(new THREE.Euler(x, y, z));
  if (space.mirror) local.scale(new THREE.Vector3(-1, 1, 1));
  const m = mountAxes(bone).multiply(new THREE.Matrix3().setFromMatrix4(local));
  const axis = (i: number) => new THREE.Vector3().setFromMatrix3Column(m, i).toArray();
  return {
    pos: mountPoint(bone, space.origin).toArray(),
    basis: [axis(0), axis(1), axis(2)],
  };
}
function mountRoot(socket: EntityFrame, body: MountBody): EntityFrame {
  return { ...socket, pos: mountPoint(socket, body.offset).toArray() };
}
function mountRoute(port: MountPort, body: MountBody, side: 'entry' | 'exit') {
  const f = mountSocket(port),
    { lift } = port.space;
  const at = (p: THREE.Vector3): EntityFrame => ({
    ...f,
    pos: mountPoint(f, p.toArray()).toArray(),
  });
  const load = mountV(body.offset);
  return [
    at(load),
    at(load.addScaledVector(mountUp, lift)),
    at(load.add(mountV(port.space[side]))),
  ];
}
function mountContact(
  world: SpatialWorld,
  body: MountBody,
  origin: SpatialPoint,
  drop: number,
  water = false,
) {
  const result = world.query({
    origin,
    exclude: body.instance.id,
    limit: 16,
    layers: water ? [...mountSolid, 'water'] : mountSolid,
    probe: { kind: 'point' },
    path: { kind: 'cast', direction: [0, -1, 0], travel: drop },
  });
  if (result.status !== 'hit') return;
  const h = result.hits[0]!;
  if (h.normal[1] < 0.7 || h.startOverlap) return;
  return {
    support: h.id,
    velocity: [...h.velocity] as SpatialPoint,
    entity: h.entity,
    water: h.layer === 'water',
    pos: [...h.point] as SpatialPoint,
  };
}
function mountSupport(
  world: SpatialWorld,
  body: MountBody,
  port: MountPort,
  f = mountSocket(port),
) {
  const h = mountContact(
    world,
    body,
    mountV(f.pos).addScaledVector(mountUp, 0.002).toArray(),
    0.004,
  );
  if (h?.entity === port.carrier.id && Math.abs(h.pos[1] - f.pos[1]) < 0.0001) return h;
}
function mountUpright(frame: EntityFrame, pos: SpatialPoint): EntityFrame {
  const z = mountV(frame.basis[2]).setY(0).normalize();
  return { pos, basis: [mountUp.clone().cross(z).toArray(), [0, 1, 0], z.toArray()] };
}

function mountWalking(
  world: SpatialWorld,
  body: MountBody,
  start: SpatialPoint,
  end: SpatialPoint,
) {
  if (body.role === 'cargo') return true;
  if (!body.capsule) return false;
  const { radius, height } = body.capsule;
  if (!(radius > 0 && height >= 2 * radius)) return false;
  return mountFree(
    world,
    body,
    mountV(start).addScaledVector(mountUp, height / 2),
    mountV(end).sub(mountV(start)),
    { kind: 'capsule', axis: [0, height / 2 - radius, 0], radius: radius - 1e-7 },
  );
}

// Closed casts report coplanar sliding. Inset probes by 0.1 micrometre
// while checking support separately on the unmodified contact plane.
function mountFree(
  world: SpatialWorld,
  body: MountBody,
  start: THREE.Vector3,
  delta: THREE.Vector3,
  probe: SpatialQuery['probe'],
  support?: string,
) {
  const travel = delta.length();
  const result = world.query({
    origin: start.toArray(),
    probe,
    path: travel
      ? { kind: 'cast', direction: delta.normalize().toArray(), travel }
      : { kind: 'overlap' },
    exclude: body.instance.id,
    layers: mountSolid,
    limit: 16,
  });
  return (
    result.status === 'miss' ||
    (result.status === 'hit' && result.hits.every((h) => h.id === support))
  );
}
function mountSweep(
  world: SpatialWorld,
  body: MountBody,
  from: EntityFrame,
  to: EntityFrame,
  support?: string,
) {
  for (const p of body.probes) {
    const start = mountPoint(from, p.center),
      end = mountPoint(to, p.center);
    const delta = end.sub(start);
    const a = mountAxes(from),
      b = mountAxes(to);
    const span = (v: SpatialPoint) =>
      mountV(v).applyMatrix3(a).distanceTo(mountV(v).applyMatrix3(b));
    let probe: SpatialQuery['probe'];
    if ('half' in p) {
      const half = new THREE.Vector3();
      for (const m of [a, b]) {
        m.elements = m.elements.map(Math.abs) as typeof m.elements;
        half.max(mountV(p.half).applyMatrix3(m));
      }
      probe = { kind: 'box', half: half.addScalar(-1e-7).toArray() };
    } else {
      probe = {
        kind: 'capsule',
        axis: mountV(p.axis).applyMatrix3(a).toArray(),
        radius: p.radius + span(p.axis) - 1e-7,
      };
    }
    if (!mountFree(world, body, start, delta, probe, support)) return false;
  }
  return true;
}
function mountClear(world: SpatialWorld, body: MountBody, route: EntityFrame[]) {
  return route.slice(1).every((next, i) => mountSweep(world, body, route[i]!, next));
}

interface MountClaim {
  readonly body: MountBody;
  readonly carrier: InstanceId;
  readonly id: string;
  readonly token: number;
}
interface MountRide extends MountClaim {
  driver: boolean;
  last: MountRelease;
  tick: number;
}

/** Call maintain once after lifecycle commands. Resolve operations against one
 * frozen world, then call follow from the occupant's sole movement writer.
 * On blocked motion reject the carrier proposal as well. */
export class Mounts {
  private serial = 0;
  private readonly pending = new Map<number, MountClaim>();
  private readonly rides = new Map<string, MountRide>();
  constructor(private readonly host: MountHost) {}
  /** Committed occupancy only. A pending claim makes the cut busy. */
  settled() {
    if (this.pending.size) return;
    const links = new Map<string, DeltaLink>();
    for (const [id, r] of this.rides) {
      if (!this.live(r)) return;
      links.set(id, {
        parent: r.carrier.id,
        socket: r.id,
        role: r.body.role,
        velocity: r.last.velocity,
      });
    }
    return links;
  }
  /** Recheck the final pose without replaying the approach or entrance. */
  restoreRide(
    world: SpatialWorld,
    body: MountBody,
    carrier: InstanceId,
    link: DeltaLink,
    tick: number,
  ) {
    const claim = { body, carrier, id: link.socket, token: 0 },
      port = this.live(claim);
    if (
      !port ||
      body.role !== link.role ||
      this.ride(body.instance) ||
      !this.available(port, claim)
    )
      return;
    const support = mountSupport(world, body, port),
      frame = mountRoot(mountSocket(port), body);
    if (!support || !mountSweep(world, body, frame, frame, support.support)) return;
    this.attach(claim, undefined, port, { frame, velocity: link.velocity, water: false }, tick);
    return frame;
  }
  private live(r: MountClaim) {
    if (!this.host.active(r.body.instance) || !this.host.active(r.carrier)) return;
    const port = this.host.port(r.carrier, r.id);
    if (port && mountSame(port.carrier, r.carrier) && port.space.id === r.id) return port;
  }
  query(carrier: InstanceId, id: string) {
    for (const r of this.rides.values())
      if (mountSame(r.carrier, carrier) && r.id === id)
        return { status: 'occupied', instance: r.body.instance } as const;
    for (const r of this.pending.values())
      if (mountSame(r.carrier, carrier) && r.id === id)
        return { status: 'reserved', instance: r.body.instance } as const;
    return this.host.active(carrier) && this.host.port(carrier, id)
      ? ({ status: 'free' } as const)
      : undefined;
  }
  reserve(body: MountBody, carrier: InstanceId, id: string) {
    if (body.instance.id === carrier.id || this.query(carrier, id)?.status !== 'free') return;
    for (const r of this.pending.values()) if (r.body.instance.id === body.instance.id) return;
    if (this.rides.has(body.instance.id) && !this.ride(body.instance)) return;
    const claim = { body, carrier, id, token: ++this.serial };
    if (!this.live(claim)) return;
    this.pending.set(claim.token, claim);
    return claim.token;
  }
  cancel(token: number) {
    return this.pending.delete(token);
  }
  private ride(instance: InstanceId) {
    const r = this.rides.get(instance.id);
    if (r && mountSame(r.body.instance, instance)) return r;
  }
  /** Route a sample only while this generation still owns the driver seat. */
  drive(
    instance: InstanceId,
    input: MountInput,
    apply: (carrier: InstanceId, input: MountInput) => void,
  ) {
    const r = this.ride(instance);
    if (!r?.driver || !this.live(r)?.driver) return false;
    if (!Number.isFinite(input.steering + input.brake + input.propulsion)) return false;
    apply(r.carrier, input);
    return true;
  }
  maintain() {
    for (const r of this.pending.values()) if (!this.live(r)) this.cancel(r.token);
    for (const r of this.rides.values()) {
      if (this.live(r)) continue;
      this.remove(r);
      if (this.host.active(r.body.instance)) this.host.recover(r.body.instance, r.last);
    }
  }
  private remove(r: MountRide) {
    this.rides.delete(r.body.instance.id);
    if (r.driver) this.host.control(r.body.instance);
  }
  private available(port: MountPort, claim: MountClaim) {
    const { body, carrier } = claim;
    if (
      !body.probes.length ||
      port.space.role !== body.role ||
      !body.size.every((v, i) => v > 0 && v <= port.space.capacity[i]!)
    )
      return false;
    for (const r of this.rides.values()) {
      if (mountSame(r.carrier, carrier) && r.id === claim.id) return false;
      if (
        r.driver &&
        port.driver &&
        mountSame(r.carrier, carrier) &&
        r.body.instance.id !== body.instance.id
      )
        return false;
    }
    let link = this.ride(carrier);
    while (link) {
      if (link.carrier.id === body.instance.id) return false;
      link = this.ride(link.carrier);
    }
    return true;
  }
  private commit(
    action: MountOperation,
    world: SpatialWorld,
    token: number,
    start: EntityFrame,
    reach: number,
    tick: number,
  ) {
    const claim = this.pending.get(token);
    if (!claim) return;
    this.cancel(token);
    const { body } = claim,
      port = this.live(claim),
      old = this.ride(body.instance);
    if (!Number.isSafeInteger(tick) || tick < 0 || (old && old.tick > tick)) return;
    if (!port || !this.available(port, claim) || !!old !== (action === 'transfer')) return;
    if (action !== 'transfer' && body.role !== (action === 'board' ? 'seat' : 'cargo')) return;
    const support = mountSupport(world, body, port);
    if (!support || !this.host.authorize(action, body.instance, port)) return;
    const entry = mountRoute(port, body, 'entry').reverse();
    const route = [start];
    if (!old && !mountWalking(world, body, start.pos, entry[0]!.pos)) return;
    if (old) {
      const source = this.live(old);
      if (
        !source ||
        old.body.role !== body.role ||
        !this.host.authorize(action, body.instance, source)
      )
        return;
      route.push(...mountRoute(source, old.body, 'exit'));
    }
    if (!(
      mountV(route.at(-1)!.pos).distanceTo(mountV(entry[0]!.pos)) <= reach && Number.isFinite(reach)
    ))
      return;
    if (!mountClear(world, body, route.concat(entry))) return;
    const frame = entry.at(-1)!;
    this.attach(claim, old, port, { frame, velocity: support.velocity, water: false }, tick);
    return frame;
  }
  private attach(
    claim: MountClaim,
    old: MountRide | undefined,
    port: MountPort,
    last: MountRelease,
    tick: number,
  ) {
    const { body, carrier } = claim;
    const driver = body.role === 'seat' && port.driver;
    this.rides.set(body.instance.id, { ...claim, driver, last, tick });
    if (driver && (!old?.driver || !mountSame(old.carrier, carrier)))
      this.host.control(body.instance, carrier);
    if (!driver && old?.driver) this.host.control(body.instance);
  }
  board(world: SpatialWorld, token: number, start: EntityFrame, reach: number, tick: number) {
    return this.commit('board', world, token, start, reach, tick);
  }
  load(world: SpatialWorld, token: number, start: EntityFrame, reach: number, tick: number) {
    return this.commit('load', world, token, start, reach, tick);
  }
  transfer(world: SpatialWorld, token: number, reach: number, tick: number) {
    const claim = this.pending.get(token);
    const old = claim && this.ride(claim.body.instance);
    if (old) return this.commit('transfer', world, token, old.last.frame, reach, tick);
    this.cancel(token);
  }
  /** Resolve a presentation copy from the interpolated parent bone. */
  view(instance: InstanceId, bone: EntityFrame) {
    const r = this.ride(instance);
    const port = r && this.live(r);
    if (r && port) return mountRoot(mountSocket({ ...port, bone }), r.body);
  }
  follow(world: SpatialWorld, instance: InstanceId, tick: number, dt: number) {
    const r = this.ride(instance),
      port = r && this.live(r);
    if (
      !r ||
      !port ||
      !Number.isSafeInteger(tick) ||
      tick < r.tick ||
      !(dt > 0 && Number.isFinite(dt))
    )
      return;
    if (tick === r.tick) return r.last.frame;
    const socket = mountSocket(port);
    const support = mountSupport(world, r.body, port, socket);
    const frame = mountRoot(socket, r.body);
    // A rising deck can overlap the old pose. Ignore only its current floor feature.
    if (!support || !mountSweep(world, r.body, r.last.frame, frame, support.support)) return;
    const velocity = mountV(frame.pos).sub(mountV(r.last.frame.pos)).divideScalar(dt).toArray();
    r.last = { frame, velocity, water: false };
    r.tick = tick;
    return frame;
  }
  private leave(
    action: MountOperation,
    world: SpatialWorld,
    instance: InstanceId,
    choices: readonly MountLanding[],
  ) {
    const r = this.ride(instance),
      port = r && this.live(r);
    if (
      !r ||
      !port ||
      r.body.role !== (action === 'unload' ? 'cargo' : 'seat') ||
      !this.host.authorize(action, instance, port)
    )
      return;
    const route = [r.last.frame, ...mountRoute(port, r.body, 'exit')];
    if (!mountClear(world, r.body, route)) return;
    for (const choice of choices) {
      const h = mountContact(world, r.body, choice.above, choice.drop, choice.water);
      if (!h || h.entity === r.carrier.id) continue;
      const frame =
        r.body.role === 'seat' ? mountUpright(route[0]!, h.pos) : { ...route[0]!, pos: h.pos };
      if (
        !mountWalking(world, r.body, route.at(-1)!.pos, choice.above) ||
        !mountWalking(world, r.body, choice.above, h.pos)
      )
        continue;
      if (!mountClear(world, r.body, [route.at(-1)!, { ...frame, pos: choice.above }, frame]))
        continue;
      this.remove(r);
      return {
        frame,
        velocity: r.last.velocity,
        support: h.support,
        water: h.water,
      };
    }
  }
  dismount(world: SpatialWorld, instance: InstanceId, choices: readonly MountLanding[]) {
    return this.leave('dismount', world, instance, choices);
  }
  unload(world: SpatialWorld, instance: InstanceId, choices: readonly MountLanding[]) {
    return this.leave('unload', world, instance, choices);
  }
}
