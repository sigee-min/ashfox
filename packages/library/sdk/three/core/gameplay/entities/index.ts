import type { CapsuleMotor } from '../control';
import type { DeltaAction, DeltaEntity } from '../../../../spec/gameplay/delta';
import * as THREE from 'three';
import type {
  EntityAction,
  EntityCommand,
  EntityCue,
  EntityFrame,
  EntityMovement,
  EntityOutcome,
  EntityState,
  InstanceId,
} from '../../../../spec/gameplay/entities';
import type { CapsuleState } from '../../../../spec/gameplay/control';
import type { SpatialInstance } from '../../../../spec/spatial';
import {
  actorEngines,
  retireActorCues,
  suspendActor,
  validateChild,
  commitEquippedChild,
} from '../../actor';
import type { AshfoxActor, AshfoxCueEvent } from '../../types';
import type { SpatialWorld } from '../../spatial/world';

export interface EntityBinding {
  readonly actor?: AshfoxActor;
  readonly body?: SpatialInstance['body'];
  readonly velocityAt?: SpatialInstance['velocityAt'];
  readonly move?: ((input: EntityMovement<SpatialWorld | undefined>) => EntityFrame | void) & {
    /** Drop per-generation motion on removal or cancellation. */
    reset?: () => void;
    /** Optional resolved motor state for checking ground contact at a crossing. */
    motion?: () => CapsuleState | undefined;
  };
}
type Reservation = { kind: 'spawn'; instance: InstanceId; release?: () => void };
type SimulationCommand = Reservation | (EntityCommand & EntityBinding & { completed?: boolean });
const entityColumns = [0, 1, 2] as const;
function entityFrame() {
  const pos: [number, number, number] = [0, 0, 0];
  const basis: [[number, number, number], [number, number, number], [number, number, number]] = [
    [1, 0, 0],
    [0, 1, 0],
    [0, 0, 1],
  ];
  return { pos, basis };
}
type FrameBuffer = ReturnType<typeof entityFrame>;
function differsEntityFrame(out: FrameBuffer, m: THREE.Matrix4) {
  for (const i of entityColumns) {
    if (out.pos[i] !== m.elements[12 + i]) return true;
    for (const j of entityColumns) if (out.basis[i][j] !== m.elements[4 * i + j]) return true;
  }
  return false;
}
function readEntityMatrix(out: FrameBuffer, m: THREE.Matrix4) {
  const e = m.elements;
  for (const i of entityColumns) {
    out.pos[i] = e[12 + i]!;
    for (const j of entityColumns) out.basis[i][j] = e[i * 4 + j]!;
  }
  return out;
}
function writeEntityMatrix(out: THREE.Matrix4, f: EntityFrame) {
  for (const i of entityColumns) {
    out.elements[12 + i] = f.pos[i];
    for (const j of entityColumns) out.elements[i * 4 + j] = f.basis[i][j];
  }
  return out;
}
class EntitySlot implements EntityState {
  status: 'active' | 'loading' = 'loading';
  local = true;
  resident = true;
  parent?: EntitySlot;
  socket?: string;
  home: THREE.Object3D | null = null;
  actor?: AshfoxActor;
  update?: () => void;
  root: THREE.Object3D = new THREE.Group();
  action?: EntityAction;
  unsubscribe?: () => void;
  unbind?: () => boolean;
  collider?: SpatialInstance;
  move?: EntityBinding['move'];
  readonly poses = new Map<string, FrameBuffer>();
  readonly previous = entityFrame();
  readonly current = entityFrame();
  readonly events: AshfoxCueEvent[] = [];
  readonly targets: { node: THREE.Object3D; out: FrameBuffer }[] = [];
  readonly input;
  moved = false;
  constructor(
    readonly instance: InstanceId,
    readonly release: Reservation['release'],
    dt: number,
    world?: SpatialWorld,
  ) {
    this.input = {
      instance,
      previous: this.previous,
      world,
      dt,
      epoch: 0,
      travel: undefined as EntityMovement<SpatialWorld>['travel'],
    };
  }
  place(frame: EntityFrame) {
    const r = this.root;
    writeEntityMatrix(r.matrix, frame);
    if (r.parent) {
      r.parent.updateWorldMatrix(true, false);
      r.matrixWorld.copy(r.parent.matrixWorld).invert();
      r.matrix.premultiply(r.matrixWorld);
    }
    r.matrix.decompose(r.position, r.quaternion, r.scale);
  }
  sample(out: FrameBuffer) {
    this.root.updateWorldMatrix(true, false);
    readEntityMatrix(out, this.root.matrixWorld);
  }
  resolve = (travel?: EntityMovement<SpatialWorld>['travel']) => {
    if (this.parent || this.moved) return;
    this.moved = true;
    this.input.travel = travel;
    const next = this.move?.(this.input);
    if (next) this.place(next);
  };
  play(action: EntityAction) {
    if (
      !this.actor ||
      this.action?.interruptible === false ||
      action.priority !== (action.priority | 0)
    )
      return;
    try {
      if (
        this.actor.play(action.clip, {
          layer: 'full',
          phaseMatch: false,
          loop: action.loop,
          owner: { priority: action.priority, allow: ['grip'] },
          travel: action.extractTravel ? { mode: 'extract', consume: this.resolve } : undefined,
        })
      )
        this.action = action;
    } catch {
      /* Rejected bindings leave the existing owner in place. */
    }
  }
  /** Only a fresh fixed actor can enter silently. Suppress entry cues and
   * seek reconciliation until the actor owns the saved open windows. */
  resume(action: DeltaAction) {
    const actor = this.actor,
      eng = actor && actorEngines.get(actor);
    if (!actor || !eng || this.action) return;
    const listeners = new Map(eng.listeners);
    eng.listeners.clear();
    try {
      this.play(action);
      const layer = eng.layers.full;
      if (
        !this.action ||
        !layer.action ||
        !(action.time >= 0 && action.time <= layer.duration) ||
        (action.loop && action.time === layer.duration) ||
        layer.cues.filter((c) => c.phase <= action.time / layer.duration).length !== action.consumed
      )
        return;
      actor.seekLayer('full', action.time);
      layer.cycle = layer.openCycle = action.cycle;
      return layer.generation;
    } finally {
      for (const [name, callbacks] of listeners) eng.listeners.set(name, callbacks);
    }
  }
  advance(epoch: number) {
    this.input.epoch = epoch;
    this.moved = false;
    if (this.move && !this.action?.extractTravel) this.resolve();
    this.update?.();
    if (this.move && !this.moved) this.resolve();
  }
  publish() {
    this.root.updateWorldMatrix(true, false);
    const world = this.input.world;
    if (this.collider && differsEntityFrame(this.current, this.root.matrixWorld))
      world?.invalidateMotion();
    readEntityMatrix(this.current, this.root.matrixWorld);
    const eng = this.actor && actorEngines.get(this.actor);
    if (!eng) return;
    for (let i = 0; i < this.targets.length; i++) {
      const target = this.targets[i]!;
      target.node.updateWorldMatrix(true, false);
      if (differsEntityFrame(target.out, target.node.matrixWorld)) world?.invalidateMotion();
      readEntityMatrix(target.out, target.node.matrixWorld);
    }
    const slot = eng.layers.full;
    return (
      this.action &&
      !slot.loop &&
      slot.time >= slot.duration &&
      (this.action.loop === false || slot.sourceClip?.userData.ashfoxLoop !== 'hold_on_last_frame')
    );
  }
  receive = (event: AshfoxCueEvent) => {
    if (!event.cue) return;
    this.events.push(event);
  };
  suspend(removed = false) {
    if (this.actor) suspendActor(this.actor, removed);
    this.unbind?.();
    this.unbind = undefined;
  }
  detach() {
    if (!this.parent) return;
    const host = this.parent.actor!;
    actorEngines.get(host)?.equipped.delete(this.socket!);
    this.parent = undefined;
    this.socket = undefined;
    if (this.home) this.home.attach(this.root);
    else {
      this.root.removeFromParent();
      this.place(this.current);
    }
  }
  equip(parent: EntitySlot, socket: string) {
    const host = parent.actor;
    const mount = host?.getAnchor(socket);
    if (!mount || !host || !this.actor) return;
    for (let p: EntitySlot | undefined = parent; p; p = p.parent) if (p === this) return;
    const eng = actorEngines.get(host)!;
    if (eng.equipped.has(socket)) return;
    try {
      validateChild(eng, host.rig, socket, this.actor);
    } catch {
      return;
    }
    this.detach();
    this.parent = parent;
    this.socket = socket;
    commitEquippedChild(eng, socket, mount, this.actor);
  }
}

/** The simulation owns delivered actors until removal. Commands from callbacks wait one tick. */
export class EntitySimulation {
  private generation = 0;
  private elapsed = 0;
  private stepping = false;
  private closed = false;
  private steps = 0;
  private readonly slots = new Map<string, EntitySlot>();
  private readonly order: EntitySlot[] = [];
  private pending: SimulationCommand[] = [];
  private batch: SimulationCommand[] = [];
  private readonly outcomes: EntityOutcome[] = [];
  private readonly cues: { cue: EntityCue; target: THREE.Object3D }[] = [];
  private readonly listeners = new Set<(outcome: EntityOutcome) => void>();
  private readonly handlers = new Set<(cue: EntityCue) => void>();
  constructor(
    readonly period: number,
    readonly world?: SpatialWorld,
  ) {
    if (!Number.isFinite(period) || period <= 0) throw new RangeError('Invalid fixed period');
  }
  /** Capture after dispatch. Keep asset lookup with the game that supplied the binding. */
  settled(asset: (actor: InstanceId) => string, motors?: ReadonlyMap<string, CapsuleMotor>) {
    if (this.stepping || this.closed || this.pending.length) return;
    const rows: DeltaEntity[] = [];
    for (const slot of this.order) {
      if (slot.status !== 'active' || slot.events.length) return;
      const row: DeltaEntity = {
        id: slot.instance.id,
        asset: asset(slot.instance),
        frame: structuredClone(slot.current),
      };
      const motor = motors?.get(row.id);
      if (motor?.jump || motor?.impulse || motor?.support) return;
      if (motor?.motion)
        row.motion = { velocity: [...motor.motion.velocity], yaw: motor.motion.yawRadians };
      if (slot.parent)
        row.link = {
          parent: slot.parent.instance.id,
          socket: slot.socket!,
          role: 'equipment',
          velocity: [0, 0, 0],
        };
      if (slot.action) {
        const layer = slot.actor && actorEngines.get(slot.actor)?.layers.full;
        if (!layer?.action || layer.queued || !layer.ownsCues) return;
        row.action = {
          clip: slot.action.clip,
          priority: slot.action.priority,
          loop: layer.loop,
          extractTravel: !!slot.action.extractTravel,
          interruptible: slot.action.interruptible !== false,
          time: layer.time,
          cycle: layer.cycle,
          consumed: layer.cues.filter((c) => c.phase <= layer.time / layer.duration).length,
        };
      }
      rows.push(row);
    }
    return rows;
  }
  /** Only for an unpublished, freshly bound simulation, before registering callbacks. */
  hydrate(rows: readonly DeltaEntity[], tick: number, motors?: ReadonlyMap<string, CapsuleMotor>) {
    if (this.steps || this.stepping || this.closed || this.slots.size) return;
    for (const command of this.pending) {
      if (command.kind !== 'spawn' && command.kind !== 'ready') return;
      this.apply(command);
    }
    this.pending.length = this.outcomes.length = 0;
    if (this.slots.size !== rows.length) return;
    const handles = new Map<string, InstanceId>(),
      plays = new Map<string, number>();
    for (const row of rows) {
      const slot = this.slots.get(row.id);
      if (slot?.status !== 'active') return;
      handles.set(row.id, slot.instance);
      slot.place(row.frame);
      if (row.motion) {
        const motor = motors?.get(row.id);
        if (!motor) return;
        motor.resumeMotion(row.frame.pos, row.motion.velocity, row.motion.yaw);
      }
      if (row.action) {
        const generation = slot.resume(row.action);
        if (generation === undefined) return;
        plays.set(row.id, generation);
      }
    }
    if (!this.restoreEquipment(rows)) return;
    for (const slot of this.order) {
      this.sync(slot);
      slot.sample(slot.previous);
    }
    this.world?.refit();
    this.steps = tick;
    return { handles, plays };
  }
  private restoreEquipment(rows: readonly DeltaEntity[]) {
    for (const { id, link } of rows) {
      if (link?.role !== 'equipment') continue;
      const slot = this.slots.get(id)!,
        parent = this.slots.get(link.parent);
      if (!parent) return false;
      slot.equip(parent, link.socket);
      if (slot.parent !== parent) return false;
    }
    return true;
  }
  get tick() {
    return this.steps;
  }
  get alpha() {
    return this.elapsed / this.period;
  }
  spawn(id: string, release?: () => void): InstanceId {
    if (this.closed || !id.trim() || /\p{Cc}/u.test(id))
      throw new Error('Invalid entity reservation');
    const instance = { id, generation: ++this.generation };
    this.pending.push({ kind: 'spawn', instance, release });
    return instance;
  }
  command(command: EntityCommand) {
    if (!this.closed) this.pending.push(command);
  }
  /** Transfer a completed load. A late delivery is disposed even after shutdown. */
  ready(instance: InstanceId, binding: EntityBinding) {
    const actor = binding.actor;
    if (actor) {
      const eng = actorEngines.get(actor);
      if (!eng || eng.fixed) throw new Error('Actor unavailable');
      if (this.closed) return actor.dispose();
      actor.root.visible = false;
      eng.fixed = () => this.command({ kind: 'remove', instance });
    }
    if (!this.closed) this.pending.push({ kind: 'ready', instance, ...binding });
  }
  private find(instance: InstanceId) {
    const slot = this.slots.get(instance.id);
    return slot?.instance.generation === instance.generation ? slot : undefined;
  }
  state(instance: InstanceId): EntityState | undefined {
    return this.find(instance);
  }
  status(instance: InstanceId) {
    return this.find(instance)?.status ?? 'removed';
  }
  resident(instance: InstanceId) {
    return this.find(instance)?.resident ?? false;
  }
  /** Write an independent world-space presentation transform. */
  view(instance: InstanceId, out: THREE.Object3D) {
    const slot = this.find(instance);
    if (!slot?.resident || slot.status !== 'active' || slot.root === out) return false;
    writeEntityMatrix(out.matrix, slot.previous).decompose(out.position, out.quaternion, out.scale);
    writeEntityMatrix(out.matrix, slot.current).decompose(this.position, this.rotation, this.scale);
    out.position.lerp(this.position, this.alpha);
    out.quaternion.slerp(this.rotation, this.alpha);
    out.scale.lerp(this.scale, this.alpha);
    out.updateMatrix();
    return true;
  }
  private readonly position = new THREE.Vector3();
  private readonly rotation = new THREE.Quaternion();
  private readonly scale = new THREE.Vector3();
  onOutcome(listener: (outcome: EntityOutcome) => void) {
    if (this.closed) throw new Error('Disposed simulation');
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }
  onCue(listener: (cue: EntityCue) => void) {
    if (this.closed) throw new Error('Disposed simulation');
    this.handlers.add(listener);
    return () => this.handlers.delete(listener);
  }
  private report(slot: EntitySlot, removed = false) {
    this.outcomes.push({
      tick: this.tick,
      instance: slot.instance,
      status: removed ? 'removed' : slot.status,
      resident: !removed && slot.resident,
    });
  }
  private collect(slot: EntitySlot) {
    if (!slot.events.length) return;
    const eng = slot.actor && actorEngines.get(slot.actor);
    for (const event of slot.events) {
      const { cue, anchor, data, ...fields } = event;
      const target =
        anchor === undefined
          ? slot.root
          : (eng?.skeletonMasks.all.get(anchor) ?? eng?.anchors[anchor]);
      if (!target) continue;
      target.updateWorldMatrix(true, false);
      const occurrence: EntityCue = {
        ...fields,
        ...cue!,
        anchor,
        payload: data,
        instance: slot.instance,
        tick: this.tick,
        startSeconds: (this.tick - 1) * this.period,
        endSeconds: this.tick * this.period,
        transform: readEntityMatrix(entityFrame(), target.matrixWorld),
      };
      this.cues.push({ cue: occurrence, target });
    }
    slot.events.length = 0;
  }
  private remove(slot: EntitySlot) {
    for (const child of this.order) if (child.parent === slot) child.detach();
    slot.detach();
    slot.suspend(!this.closed);
    this.collect(slot);
    this.slots.delete(slot.instance.id);
    this.order.splice(this.order.indexOf(slot), 1);
    this.report(slot, true);
    slot.unsubscribe?.();
    if (slot.actor) {
      const engine = actorEngines.get(slot.actor)!;
      engine.services.feedback?.impacts.release(slot.instance.id, slot.instance.generation);
      engine.fixed = undefined;
      slot.actor.dispose();
    }
    slot.move?.reset?.();
    slot.release?.();
  }
  private activate(slot: EntitySlot, binding: EntityBinding) {
    const { actor, body, move, velocityAt } = binding;
    if (actor) {
      slot.actor = actor;
      slot.update = actor.update.bind(actor, this.period);
      slot.root = actor.root;
      slot.home = actor.root.parent;
      slot.unsubscribe = actor.onCue('*', slot.receive);
    }
    slot.move = move;
    slot.status = 'active';
    slot.sample(slot.current);
    if (body) {
      const eng = actor && actorEngines.get(actor);
      for (const key in body.frames) {
        const node = eng?.skeletonMasks.all.get(key) ?? eng?.anchors[key];
        if (node) {
          const out = entityFrame();
          slot.poses.set(key, out);
          slot.targets.push({ node, out });
        }
      }
      slot.collider = {
        id: slot.instance.id,
        body,
        root: slot.current,
        poses: slot.poses,
        velocityAt,
      };
    }
    this.report(slot);
  }
  private apply(command: SimulationCommand) {
    const { instance } = command;
    if (command.kind === 'spawn') {
      const old = this.slots.get(instance.id);
      if (old) this.remove(old);
      const slot = new EntitySlot(instance, command.release, this.period, this.world);
      this.slots.set(instance.id, slot);
      this.order.push(slot);
      this.report(slot);
      return;
    }
    const slot = this.find(instance);
    if (command.kind === 'ready') {
      if (slot?.status === 'loading') this.activate(slot, command);
      else if (command.actor) {
        actorEngines.get(command.actor)!.fixed = undefined;
        command.actor.dispose();
      }
      return;
    }
    if (!slot) return;
    if (command.kind === 'remove') return this.remove(slot);
    if (command.kind === 'resident') {
      if (slot.local !== command.value) {
        slot.local = command.value;
        this.sync(slot);
      }
      return;
    }
    if (slot.status !== 'active') return;
    switch (command.kind) {
      case 'play':
        if (slot.resident) slot.play(command.action);
        break;
      case 'cancel':
        if (slot.actor && !command.completed) retireActorCues(actorEngines.get(slot.actor)!, true);
        slot.move?.reset?.();
        slot.actor?.stopLayer('full');
        slot.action = undefined;
        break;
      case 'place':
        if (!slot.parent) slot.place(command.frame);
        break;
      case 'detach':
        slot.detach();
        break;
      case 'equip': {
        const parent = this.find(command.parent);
        if (parent?.status === 'active') slot.equip(parent, command.socket);
      }
    }
  }
  private sync(slot: EntitySlot) {
    let active = slot.local;
    for (let p = slot.parent; p && active; p = p.parent) active = p.local;
    if (active !== slot.resident) {
      slot.resident = active;
      if (!active) slot.suspend();
      this.report(slot);
    }
    slot.root.visible = active;
    if (!active || slot.status !== 'active') return;
    slot.publish();
    if (slot.collider && !slot.unbind) slot.unbind = this.world?.bind(slot.collider);
  }
  private readonly simulate = () => {
    for (let i = 0; i < this.order.length; i++) {
      const slot = this.order[i]!;
      if (slot.resident && slot.status === 'active') slot.advance(this.world?.epoch ?? this.tick);
    }
  };
  private step() {
    this.steps++;
    const batch = this.pending;
    this.pending = this.batch;
    this.batch = batch;
    if (batch.length) {
      for (const command of batch) this.apply(command);
      batch.length = 0;
      for (const slot of this.order) this.sync(slot);
    }
    for (let i = 0; i < this.order.length; i++) {
      const slot = this.order[i]!;
      if (!slot.resident || slot.status !== 'active') continue;
      if (slot.actor)
        actorEngines.get(slot.actor)!.services.feedback?.impacts.follow(this.tick, this.period);
      slot.sample(slot.previous);
      if (!slot.parent && differsEntityFrame(slot.current, slot.root.matrixWorld)) {
        readEntityMatrix(slot.current, slot.root.matrixWorld);
        this.world?.invalidateMotion();
      }
    }
    if (this.world) {
      this.world.frame();
      this.world.batch(this.simulate);
    } else this.simulate();
    for (let i = 0; i < this.order.length; i++) {
      const slot = this.order[i]!;
      if (slot.resident && slot.status === 'active' && slot.publish()) {
        // Keep the endpoint sample intact for children, collision and this tick's cues.
        slot.action = undefined;
        this.pending.push({ kind: 'cancel', instance: slot.instance, completed: true });
      }
      if (slot.events.length) this.collect(slot);
    }
    this.world?.refit();
    if (this.cues.length || this.outcomes.length) this.dispatch();
  }
  private dispatch() {
    if (this.cues.length) {
      this.cues.sort((a, b) => a.cue.instance.generation - b.cue.instance.generation);
      const revision = this.world?.revision;
      for (const { cue, target } of this.cues) {
        const slot = this.find(cue.instance);
        if (slot?.resident && slot.actor && cue.kind !== 'event') {
          actorEngines
            .get(slot.actor)!
            .services.feedback.dispatch(
              cue,
              target,
              slot.actor,
              this.period,
              slot,
              slot.move?.motion?.(),
              revision === this.world?.revision ? this.world : undefined,
            );
        }
        for (const handler of this.handlers) handler(cue);
      }
    }
    for (const outcome of this.outcomes) for (const listener of this.listeners) listener(outcome);
    this.cues.length = this.outcomes.length = 0;
  }
  advance(seconds: number, input?: (tick: number) => void) {
    if (this.closed || this.stepping) throw new Error('Simulation unavailable');
    const elapsed = this.elapsed + seconds;
    const count = Math.floor(elapsed / this.period + Number.EPSILON * 16);
    if (seconds < 0 || !Number.isSafeInteger(count + this.steps))
      throw new RangeError('Invalid frame interval');
    this.stepping = true;
    this.elapsed = Math.max(0, elapsed - count * this.period);
    try {
      for (let i = 0; i < count; i++) {
        input?.(this.steps + 1);
        this.step();
      }
    } finally {
      if (this.cues.length) this.cues.length = 0;
      if (this.outcomes.length) this.outcomes.length = 0;
      this.stepping = false;
    }
  }
  dispose() {
    if (this.stepping) throw new Error('Dispose between frames');
    this.closed = true;
    this.listeners.clear();
    this.handlers.clear();
    while (this.order.length) this.remove(this.order[this.order.length - 1]!);
    for (const command of this.pending) {
      if (command.kind === 'spawn') command.release?.();
      if (command.kind === 'ready') command.actor?.dispose();
    }
    this.pending.length = this.cues.length = this.outcomes.length = 0;
  }
}
