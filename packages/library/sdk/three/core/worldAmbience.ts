import * as THREE from 'three';
import {
  WORLD_AMBIENCE_TUNING,
  type WorldAmbienceWire,
  type AmbienceVec3,
} from '../../spec/ambience';
import { LOOK_QUALITY_TIERS, type LookQualityTier } from '../../spec/look';
import type { AmbiencePool } from './soundPool';
import {
  ambienceBusOcclusion,
  createAmbienceMixer,
  ambiencePosition,
  type AmbienceChoice,
} from './worldAmbienceMix';

type AmbienceClips = Awaited<ReturnType<AmbiencePool['prepare']>>;
type AmbienceVoice = ReturnType<AmbiencePool['start']> & { choice: AmbienceChoice; end: number };
const ambienceFade = WORLD_AMBIENCE_TUNING.crossfadeSeconds;

function fadeAmbience(param: AudioParam, value: number, now: number, end = now + ambienceFade) {
  param.cancelAndHoldAtTime(now);
  param.linearRampToValueAtTime(value, Math.max(now, end));
}

function ambienceReverb(
  listener: THREE.AudioListener,
  wire: WorldAmbienceWire,
  clips: AmbienceClips,
  reverbs: Map<string, ConvolverNode>,
) {
  return function connectRoom(bus: number, gain: GainNode) {
    const space = wire.enclosures[bus]?.space;
    if (!space || space === 'outdoor') return;
    const ir = wire.reverb?.[space];
    const clip = ir && clips.get(ir);
    if (!ir || !clip) return;
    let node = reverbs.get(ir);
    if (!node) {
      node = listener.context.createConvolver();
      node.buffer = clip.buffer;
      node.connect(listener.getInput());
      reverbs.set(ir, node);
    }
    gain.connect(node);
    return ir;
  };
}

type AmbienceBus = { filter: BiquadFilterNode; gain: GainNode; cutoff: number; ir?: string };

function ambienceBuses(
  listener: THREE.AudioListener,
  wire: WorldAmbienceWire,
  clips: AmbienceClips,
) {
  const context = listener.context;
  const buses = new Map<number, AmbienceBus>();
  const reverbs = new Map<string, ConvolverNode>();
  const connectRoom = ambienceReverb(listener, wire, clips, reverbs);
  let room = -1;
  function input(bus: number) {
    let entry = buses.get(bus);
    if (!entry) {
      const occlusion = ambienceBusOcclusion(wire, room, bus);
      const { lowPassHz } = occlusion;
      const filter = context.createBiquadFilter();
      filter.type = 'lowpass';
      filter.frequency.value = lowPassHz;
      filter.Q.value = -3;
      const gain = context.createGain();
      gain.gain.value = occlusion.gain;
      filter.connect(gain);
      gain.connect(listener.getInput());
      entry = { filter, gain, cutoff: lowPassHz, ir: connectRoom(bus, gain) };
      buses.set(bus, entry);
    }
    return entry.filter;
  }
  function prune(active: Iterable<AmbienceVoice>) {
    const used = new Set(Array.from(active, (v) => v.choice.bus));
    const spaces = new Set<string>();
    for (const [id, b] of buses) {
      if (used.has(id)) {
        if (b.ir) spaces.add(b.ir);
        continue;
      }
      b.filter.disconnect();
      b.gain.disconnect();
      buses.delete(id);
    }
    for (const [id, node] of reverbs) {
      if (spaces.has(id)) continue;
      node.disconnect();
      reverbs.delete(id);
    }
  }
  function transition(current: number) {
    if (current === room) return;
    room = current;
    for (const [bus, entry] of buses) {
      const { gain, lowPassHz } = ambienceBusOcclusion(wire, room, bus);
      if (entry.cutoff === lowPassHz) continue;
      entry.cutoff = lowPassHz;
      fadeAmbience(entry.filter.frequency, lowPassHz, context.currentTime);
      fadeAmbience(entry.gain.gain, gain, context.currentTime);
    }
  }
  return { input, prune, transition };
}

function releaseFinished(voices: Map<number, AmbienceVoice>, now: number) {
  for (const [key, v] of voices) {
    if (!v.playing() || now >= v.end) {
      v.release();
      voices.delete(key);
    }
  }
}

function moveAmbience(voices: Map<number, AmbienceVoice>, point: AmbienceVec3) {
  for (const v of voices.values()) {
    const p = ambiencePosition(v.choice.track.source, point);
    v.audio.position.set(...p);
    v.audio.updateMatrixWorld();
  }
}
function chooseAmbience(
  choices: AmbienceChoice[],
  voices: Map<number, AmbienceVoice>,
  clips: AmbienceClips,
  nextShot: Map<number, number>,
  now: number,
  limit: number,
) {
  const selected = new Map<number, AmbienceChoice>();
  for (const choice of choices) {
    const { key, layer } = choice.track;
    if (!clips.has(layer.sound)) continue;
    if (!voices.has(key) && now < (nextShot.get(key) ?? 0)) continue;
    selected.set(key, choice);
    if (selected.size === limit) break;
  }
  return selected;
}
function ambienceVoices(
  pool: AmbiencePool,
  wire: WorldAmbienceWire,
  clips: AmbienceClips,
  limit: number,
) {
  const buses = ambienceBuses(pool.listener, wire, clips);
  const voices = new Map<number, AmbienceVoice>();
  const nextShot = new Map<number, number>();
  const pending: AmbienceChoice[] = [];
  let deadline = 0;
  function select(choices: AmbienceChoice[], now: number) {
    const selected = chooseAmbience(choices, voices, clips, nextShot, now, limit);
    pending.length = 0;
    deadline = now + ambienceFade;
    for (const choice of selected.values()) {
      if (!voices.has(choice.track.key) && voices.size >= limit) pending.push(choice);
      else play(choice, now);
    }
    // Stagger slot swaps through the first half of the fade so the whole mix
    // never dips to silence. Incoming voices share the original deadline.
    let swaps = 0;
    for (const [key, v] of voices) {
      if (selected.has(key)) continue;
      const end =
        swaps < pending.length ? now + (ambienceFade * ++swaps) / (2 * pending.length) : deadline;
      if (v.end <= end) continue;
      fadeAmbience(v.audio.gain.gain, 0, now, end);
      v.end = end;
    }
    buses.prune(voices.values());
  }
  function play(choice: AmbienceChoice, now: number) {
    const { key, layer } = choice.track;
    let v = voices.get(key);
    if (!v) {
      const input = buses.input(choice.bus);
      const clip = clips.get(layer.sound)!;
      v = { ...pool.start(clip, input, !layer.intervalS), choice, end: Infinity };
      voices.set(key, v);
      if (layer.intervalS) {
        const [min, max] = layer.intervalS;
        nextShot.set(key, now + clip.buffer.duration + min + Math.random() * (max - min));
      }
    } else if (v.end === Infinity && v.choice.gain === choice.gain) {
      v.choice = choice;
      return;
    }
    v.choice = choice;
    v.end = Infinity;
    fadeAmbience(v.audio.gain.gain, choice.gain, now, deadline);
  }
  function dispose() {
    for (const v of voices.values()) v.release();
    pending.length = 0;
    voices.clear();
    buses.prune([]);
  }
  return {
    setQuality(quality: LookQualityTier) {
      limit = LOOK_QUALITY_TIERS[quality].ambientVoicesMax;
      pending.length = 0;
    },
    advance(now: number) {
      releaseFinished(voices, now);
      while (pending.length && voices.size < limit) play(pending.shift()!, now);
    },
    move: (point: AmbienceVec3) => moveAmbience(voices, point),
    transition: buses.transition,
    select,
    dispose,
  };
}

export async function createWorldAmbience(
  pool: AmbiencePool | undefined,
  wire: WorldAmbienceWire | undefined,
  tier: LookQualityTier,
  holds?: Parameters<typeof createAmbienceMixer>[1],
) {
  if (!pool || !wire) return;
  const ids = new Set<string>(Object.values(wire.reverb ?? {}));
  for (const preset of Object.values(wire.presets)) {
    for (const layer of preset.layers) ids.add(layer.sound);
  }
  if (!ids.size) return;
  const clips = await pool.prepare(ids);
  const rank = createAmbienceMixer(wire, holds);
  const voices = ambienceVoices(pool, wire, clips, LOOK_QUALITY_TIERS[tier].ambientVoicesMax);
  const { listener } = pool;
  const position = new THREE.Vector3();
  let attached: THREE.Camera | undefined;
  let next = 0;
  function update(camera: THREE.Camera | undefined, stage: string, rain: number, wind: number) {
    if (
      camera &&
      listener.parent !== camera &&
      (!listener.parent || listener.parent === attached)
    ) {
      camera.add(listener);
      attached = camera;
    }
    listener.getWorldPosition(position);
    const point: AmbienceVec3 = [position.x, position.y, position.z];
    const now = listener.context.currentTime;
    voices.transition(rank.roomAt(point));
    voices.advance(now);
    if (now >= next) {
      next = (now - next >= 1 / 4 ? now : next) + 1 / 4;
      voices.select(rank(point, stage, rain, wind), now);
    }
    voices.move(point);
  }
  function dispose() {
    voices.dispose();
    if (listener.parent === attached) listener.removeFromParent();
  }
  return {
    update,
    dispose,
    setQuality(quality: LookQualityTier) {
      voices.setQuality(quality);
      next = 0;
    },
  };
}
