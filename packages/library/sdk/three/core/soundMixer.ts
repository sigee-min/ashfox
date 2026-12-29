import * as THREE from 'three';
import type { liveRoom } from './roomReturn';
import {
  IMPACT_VOICE_LIMITS,
  impactAdmission,
  impactVariant,
  type ImpactBag,
  type ImpactSound,
  type ImpactVoice,
} from '../../spec/impact';
import { LOOK_QUALITY_TIERS } from '../../spec/look';
import { WORLD_AMBIENCE_TUNING } from '../../spec/ambience';
import type { AshfoxSoundVariant } from './types';

const soundLimit = LOOK_QUALITY_TIERS.ultra.ambientVoicesMax;
type SoundCategory = ImpactSound['category'];
interface SoundHistory {
  tick: number;
  bag: ImpactBag;
  ids: ReadonlySet<string>;
}
type SoundRoom = { direct(position: THREE.Vector3): AudioNode; room?: ReturnType<typeof liveRoom> };
interface SoundTicket extends ImpactVoice {
  distance: number;
  owner: object;
  room?: SoundRoom;
  loop: boolean;
  slot?: SoundSlot;
  started?: number;
  cleanup?: () => void;
  fade?: (end: number) => void;
  stream?: boolean;
}

class SoundSlot extends THREE.Object3D {
  readonly gain: GainNode;
  readonly filter: BiquadFilterNode;
  readonly panner: PannerNode;
  private readonly direct: GainNode;
  private readonly send: GainNode;
  private detachSend?: () => void;
  private readonly point = new THREE.Vector3();
  private readonly ear = new THREE.Vector3();
  private destination?: AudioNode;
  private category: SoundCategory = 'SFX';
  private ticket?: SoundTicket;
  private detach?: () => void;
  constructor(
    private listener: THREE.AudioListener,
    private route: (category: SoundCategory, target: AudioNode, from: AudioNode) => () => void,
    private blocked?: (from: THREE.Vector3, to: THREE.Vector3) => boolean,
  ) {
    super();
    const ctx = listener.context;
    this.gain = ctx.createGain();
    this.direct = ctx.createGain();
    this.send = ctx.createGain();
    this.filter = ctx.createBiquadFilter();
    this.filter.Q.value = -3;
    this.panner = ctx.createPanner();
  }
  bindSource(voice: SoundTicket, source: AudioNode, anchor?: THREE.Object3D, bus?: AudioNode) {
    this.category = voice.layer.category;
    this.ticket = voice;
    const ui = this.category === 'UI';
    this.gain.gain.value = bus ? 0 : voice.layer.gain;
    source.connect(this.gain);
    if (ui) {
      this.connectBus(this.listener.getInput(), this.gain);
      return;
    }
    this.panner.rolloffFactor = bus ? 0 : 1;
    this.panner.panningModel = bus ? 'equalpower' : 'HRTF';
    this.gain.connect(this.filter);
    this.filter.connect(this.direct);
    this.direct.connect(this.panner);
    if (!bus && voice.room?.room) {
      this.gain.connect(this.send);
      this.detachSend = this.route(this.category, voice.room.room.input, this.send);
    }
    if (bus) this.connectBus(bus, this.panner);
    anchor?.add(this);
    this.updateWorldMatrix(true, false);
    this.positionSound();
  }
  private connectBus(target: AudioNode, from: AudioNode) {
    if (this.destination === target) return;
    this.detach?.();
    this.destination = target;
    this.detach = this.route(this.category, target, from);
  }
  override updateMatrixWorld(force?: boolean) {
    super.updateMatrixWorld(force);
    this.positionSound();
  }
  private positionSound() {
    const p = this.point.setFromMatrixPosition(this.matrixWorld);
    const ear = this.ear.setFromMatrixPosition(this.listener.matrixWorld);
    const now = this.listener.context.currentTime;
    const end = now + this.listener.timeDelta;
    this.panner.positionX.linearRampToValueAtTime(p.x, end);
    this.panner.positionY.linearRampToValueAtTime(p.y, end);
    this.panner.positionZ.linearRampToValueAtTime(p.z, end);
    const distance = p.distanceTo(ear);
    if (this.ticket) this.ticket.distance = distance;
    const tuning = WORLD_AMBIENCE_TUNING;
    const room = this.panner.rolloffFactor ? this.ticket?.room?.room : undefined;
    const blocked = room ? room.obstruction(p, now) : this.blocked?.(ear, p);
    const level = blocked ? 0.25 : 1;
    const send = 1 / Math.max(1, distance);
    if (this.destination) {
      this.direct.gain.setTargetAtTime(level, now, 0.03);
      this.send.gain.setTargetAtTime(send, now, 0.03);
    } else {
      this.direct.gain.value = level;
      this.send.gain.value = send;
    }
    const cutoff = blocked
      ? tuning.crossEnclosureLpfHz
      : tuning.unoccludedLpfHz / (1 + distance / 24);
    if (this.destination) this.filter.frequency.setTargetAtTime(cutoff, now, 0.01);
    else this.filter.frequency.value = cutoff;
    if (this.panner.rolloffFactor)
      this.connectBus(this.ticket?.room?.direct(p) ?? this.listener.getInput(), this.panner);
  }
  reset() {
    this.detach?.();
    this.detach = undefined;
    this.ticket?.room?.room?.release(this.point);
    this.detachSend?.();
    this.detachSend = undefined;
    this.direct.disconnect();
    this.direct.gain.cancelScheduledValues(0);
    this.send.gain.cancelScheduledValues(0);
    this.ticket = undefined;
    this.destination = undefined;
    this.gain.disconnect();
    this.filter.disconnect();
    this.gain.gain.cancelScheduledValues(0);
    this.filter.frequency.cancelScheduledValues(0);
    this.removeFromParent();
    this.position.set(0, 0, 0);
  }
}

type SoundBusGroup = Map<SoundCategory, { node: GainNode; count: number }>;
function impactDucking(listener: THREE.AudioListener, groups: Map<AudioNode, SoundBusGroup>) {
  let impacts = 0;
  const update = (delta: number) => {
    const wasDucked = impacts > 0;
    impacts += delta;
    if (wasDucked === impacts > 0) return;
    for (const buses of groups.values()) {
      const param = buses.get('Ambience')?.node.gain;
      param?.setTargetAtTime(
        impacts ? 0.48 : 1,
        listener.context.currentTime,
        impacts ? 0.006 : 0.12,
      );
    }
  };
  return { update, level: () => (impacts ? 0.48 : 1) };
}
function soundBuses(listener: THREE.AudioListener) {
  const groups = new Map<AudioNode, SoundBusGroup>();
  const duck = impactDucking(listener, groups);
  const connect = (category: SoundCategory, target: AudioNode, from: AudioNode) => {
    const buses = groups.get(target) ?? new Map<SoundCategory, { node: GainNode; count: number }>();
    let bus = buses.get(category);
    if (!bus) {
      const node = listener.context.createGain();
      if (category === 'Ambience') node.gain.value = duck.level();
      node.connect(target);
      bus = { node, count: 0 };
      buses.set(category, bus);
      groups.set(target, buses);
    }
    from.connect(bus.node);
    bus.count++;
    if (category === 'Impact') duck.update(1);
    return () => {
      from.disconnect(bus.node);
      if (category === 'Impact') duck.update(-1);
      if (--bus.count) return;
      bus.node.disconnect();
      buses.delete(category);
      if (!buses.size) groups.delete(target);
    };
  };
  return Object.assign(connect, {
    connected: (target: AudioNode) => groups.has(target),
  });
}

export class SoundMixer {
  private readonly route;
  private readonly free: SoundSlot[] = [];
  private readonly active = new Map<string, SoundTicket>();
  private readonly tails = new Set<SoundTicket>();
  private readonly emitters = new WeakMap<
    object,
    { id: string; sounds: Map<string, SoundHistory> }
  >();
  readonly counts = { refused: 0, cooldown: 0, stolen: 0, failed: 0 };
  private serial = 0;
  private created = 0;
  generation = 0;
  room?: SoundRoom;
  constructor(
    private listener?: THREE.AudioListener,
    private blocked?: (from: THREE.Vector3, to: THREE.Vector3) => boolean,
  ) {
    this.route = listener && soundBuses(listener);
  }
  release(v: SoundTicket) {
    this.active.delete(v.id);
    this.tails.delete(v);
    v.cleanup?.();
    v.cleanup = undefined;
    v.fade = undefined;
    if (!v.slot) return;
    v.slot.reset();
    this.free.push(v.slot);
    v.slot = undefined;
  }
  private steal(v: SoundTicket) {
    this.counts.stolen++;
    const now = this.listener!.context.currentTime;
    if (!v.slot || v.started === now) return this.release(v);
    this.active.delete(v.id);
    // Keep at most one short overlap per admitted voice, even while suspended.
    if (this.tails.size >= soundLimit) this.release(this.tails.values().next().value!);
    this.tails.add(v);
    const param = v.slot.gain.gain;
    param.cancelAndHoldAtTime(now);
    param.linearRampToValueAtTime(0, now + 0.005);
    if (v.fade) return v.fade(now + 0.005);
    const timer = setTimeout(() => this.release(v), 8);
    const cleanup = v.cleanup;
    v.cleanup = () => {
      clearTimeout(timer);
      cleanup?.();
    };
  }
  admit(
    owner: object,
    layer: ImpactSound,
    variants: readonly AshfoxSoundVariant[],
    tick: number,
    seed: number | undefined,
    distance: number,
    loop?: boolean,
    scope?: { emitter: object; limit: number },
  ) {
    const source = scope?.emitter ?? owner;
    const id = String(++this.serial);
    const emitter = this.emitters.get(source) ?? {
      id,
      sounds: new Map<string, SoundHistory>(),
    };
    this.emitters.set(source, emitter);
    const ids = variants.map((x) => x.id);
    const previous = emitter.sounds.get(layer.sound);
    const history =
      previous?.ids.size === ids.length && ids.every((id) => previous.ids.has(id))
        ? previous
        : undefined;
    const v: SoundTicket = {
      id,
      owner,
      emitter: emitter.id,
      layer,
      tick,
      distance,
      loop: false,
      room: layer.category === 'UI' ? undefined : this.room,
    };
    const voices = [...this.active.values()];
    const decision = impactAdmission(
      v,
      voices,
      history?.tick,
      soundLimit,
      Math.min(IMPACT_VOICE_LIMITS[layer.category], scope?.limit ?? Infinity),
    );
    if (decision === 'refused' || decision === 'cooldown') {
      this.counts[decision]++;
      return;
    }
    const bag = impactVariant(ids, seed ?? this.serial, history?.bag, layer.variant);
    const variant = variants.find((x) => x.id === bag.last)!;
    v.loop = loop ?? variant.playback.kind === 'loop';
    emitter.sounds.set(layer.sound, {
      tick,
      bag,
      ids: history?.ids ?? new Set(ids),
    });
    if (typeof decision === 'object') this.steal(this.active.get(decision.steal)!);
    if (v.loop) this.replaceLoop(v);
    if (this.listener) this.active.set(id, v);
    return { v, variant };
  }
  private replaceLoop(v: SoundTicket) {
    for (const old of this.active.values())
      if (old.loop && old.owner === v.owner && old.layer.sound === v.layer.sound) this.steal(old);
  }
  start(
    v: SoundTicket,
    source: AudioNode,
    cleanup: () => void,
    anchor?: THREE.Object3D,
    bus?: AudioNode,
    position?: THREE.Vector3,
  ) {
    v.cleanup = cleanup;
    let slot = this.free.pop();
    if (!slot) {
      slot = new SoundSlot(this.listener!, this.route!, this.blocked);
      this.created++;
    }
    v.slot = slot;
    v.started = this.listener!.context.currentTime;
    if (position) slot.position.copy(position);
    slot.bindSource(v, source, anchor, bus);
    return slot;
  }
  connected = (target: AudioNode) => !!this.route?.connected(target);
  alive(v: SoundTicket) {
    return this.active.has(v.id);
  }
  enter = (next: SoundRoom) => {
    this.room = next;
    return () => {
      if (this.room === next) this.room = undefined;
      for (const v of [...this.active.values(), ...this.tails])
        if (v.room === next) this.release(v);
    };
  };
  invalidate() {
    this.generation++;
    for (const v of this.active.values()) if (!v.slot) this.release(v);
  }
  retire(owner: object) {
    let ringing = false;
    for (const v of [...this.active.values(), ...this.tails]) {
      if (v.owner !== owner) continue;
      if (v.loop || v.stream || !v.slot) this.release(v);
      else ringing = true;
    }
    this.emitters.delete(owner);
    return ringing;
  }
  dispose() {
    for (const v of [...this.active.values(), ...this.tails]) this.release(v);
    this.free.length = 0;
  }
  stats = () => ({
    created: this.created,
    active: this.active.size,
    pooled: this.free.length,
    ...this.counts,
  });
}
