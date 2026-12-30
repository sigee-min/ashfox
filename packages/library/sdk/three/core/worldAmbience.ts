import * as THREE from 'three';
import { worldTimeJump } from '../../spec/timeStages';
import { liveRoom } from './roomReturn';
import type { RegionalEnvironment } from './spatial/regional';
import {
  WORLD_AMBIENCE_TUNING,
  type WorldAmbienceWire,
  type AmbienceVec3,
} from '../../spec/ambience';
import { STOCK_QUALITY, type LookQualityTier } from '../../spec/look';
import type { AmbiencePool } from './soundPool';
import {
  ambienceBusOcclusion,
  createAmbienceMixer,
  ambiencePosition,
  type AmbienceChoice,
  type AmbienceSource,
} from './worldAmbienceMix';

type AmbienceClips = Awaited<ReturnType<AmbiencePool['prepare']>>;
type AmbienceVoice = NonNullable<ReturnType<AmbiencePool['start']>> & {
  choice: AmbienceChoice;
  end: number;
};
const ambienceFade = WORLD_AMBIENCE_TUNING.crossfadeSeconds;

function fadeAmbience(param: AudioParam, value: number, now: number, end = now + ambienceFade) {
  param.cancelAndHoldAtTime(now);
  param.linearRampToValueAtTime(value, Math.max(now, end));
}

type AmbienceBus = {
  filter: BiquadFilterNode;
  gain: GainNode;
  cutoff: number;
};

function ambienceBuses(listener: THREE.AudioListener, wire: WorldAmbienceWire) {
  const context = listener.context;
  const buses = new Map<number, AmbienceBus>();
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
      entry = { filter, gain, cutoff: lowPassHz };
      buses.set(bus, entry);
    }
    return entry.filter;
  }
  function prune(connected: (target: AudioNode) => boolean) {
    for (const [id, b] of buses) {
      if (connected(b.filter)) continue;
      b.filter.disconnect();
      b.gain.disconnect();
      buses.delete(id);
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
const shotAt = ([lo, hi]: readonly [number, number], seconds: number) =>
  Math.floor(seconds / ((lo + hi) * 0.5));
function chooseAmbience(
  choices: AmbienceChoice[],
  voices: Map<number, AmbienceVoice>,
  clips: AmbienceClips,
  shot: Map<number, number>,
  seconds: number,
  limit: number,
  counts: AmbiencePool['counts'],
) {
  const selected = new Map<number, AmbienceChoice>();
  for (const choice of choices) {
    const { key, layer } = choice.track;
    if (!clips.has(layer.sound)) continue;
    if (layer.intervalS && !voices.has(key) && shot.get(key) === shotAt(layer.intervalS, seconds))
      continue;
    if (selected.size === limit) counts.refused++;
    else selected.set(key, choice);
  }
  return selected;
}
function fadeUnselected(
  voices: Map<number, AmbienceVoice>,
  selected: Map<number, AmbienceChoice>,
  pending: number,
  now: number,
  deadline: number,
) {
  // Stagger slot swaps through the first half of the fade so the whole mix
  // never dips to silence. Incoming voices share the original deadline.
  let swaps = 0;
  for (const [key, v] of voices) {
    if (selected.has(key)) continue;
    const end = swaps < pending ? now + (ambienceFade * ++swaps) / (2 * pending) : deadline;
    if (v.end <= end) continue;
    fadeAmbience(v.audio.gain.gain, 0, now, end);
    v.end = end;
  }
}
function ambienceVoices(
  pool: AmbiencePool,
  wire: WorldAmbienceWire,
  clips: AmbienceClips,
  limit: number,
  roomAt: (p: AmbienceVec3) => number,
  room?: ReturnType<typeof liveRoom>,
) {
  const buses = ambienceBuses(pool.listener, wire);
  const leave = pool.enter({
    direct: (p) => (room ? pool.listener.getInput() : buses.input(roomAt([p.x, p.y, p.z]))),
    room,
  });
  const voices = new Map<number, AmbienceVoice>();
  const shot = new Map<number, number>();
  let seconds = 0;
  const pending: AmbienceChoice[] = [];
  let deadline = 0;
  function select(choices: AmbienceChoice[], now: number, time: number) {
    seconds = time;
    releaseFinished(voices, now);
    const selected = chooseAmbience(choices, voices, clips, shot, seconds, limit, pool.counts);
    pending.length = 0;
    deadline = now + ambienceFade;
    for (const choice of selected.values()) {
      if (!voices.has(choice.track.key) && voices.size >= limit) pending.push(choice);
      else play(choice, now);
    }
    fadeUnselected(voices, selected, pending.length, now, deadline);
    buses.prune(pool.connected);
  }
  function play(choice: AmbienceChoice, now: number) {
    const { key, layer } = choice.track;
    let v = voices.get(key);
    if (!v) {
      const input = buses.input(choice.bus);
      const clip = clips.get(layer.sound)!;
      const started = pool.start(
        choice.track,
        layer.sound,
        clip,
        input,
        !layer.intervalS,
        choice.priority,
      );
      if (!started) return;
      v = { ...started, choice, end: Infinity };
      voices.set(key, v);
      if (layer.intervalS) {
        shot.set(key, shotAt(layer.intervalS, seconds));
      }
    } else if (v.end === Infinity && v.choice.gain === choice.gain) {
      v.choice = choice;
      return;
    }
    v.choice = choice;
    v.end = Infinity;
    fadeAmbience(v.audio.gain.gain, choice.gain, now, deadline);
  }
  function reset() {
    shot.clear();
    for (const v of voices.values()) v.release();
    pending.length = 0;
    voices.clear();
  }
  function dispose() {
    reset();
    leave();
    buses.prune(pool.connected);
  }
  return {
    setQuality(quality: LookQualityTier) {
      limit = STOCK_QUALITY[quality].ambientVoicesMax;
      pending.length = 0;
    },
    advance(now: number) {
      releaseFinished(voices, now);
      while (pending.length && voices.size < limit) play(pending.shift()!, now);
    },
    move: (point: AmbienceVec3) => moveAmbience(voices, point),
    transition: buses.transition,
    reset,
    select,
    dispose,
  };
}

function attachAmbienceListener(
  listener: THREE.AudioListener,
  camera: THREE.Camera | undefined,
  attached: THREE.Camera | undefined,
) {
  if (!camera || listener.parent === camera || (listener.parent && listener.parent !== attached))
    return attached;
  camera.add(listener);
  return camera;
}

export async function createWorldAmbience(
  pool: AmbiencePool | undefined,
  wire: WorldAmbienceWire | undefined,
  tier: LookQualityTier,
  environment?: RegionalEnvironment,
  holds?: (
    source: AmbienceSource,
    point: AmbienceVec3,
    stage: string,
    sample: ReturnType<RegionalEnvironment['listen']>,
  ) => boolean,
) {
  if (!pool || !wire) return;
  const ids = new Set(Object.values(wire.presets).flatMap((p) => p.layers.map((l) => l.sound)));
  const clips = await pool.prepare(ids);
  if (!pool.live()) return;
  let sample: ReturnType<RegionalEnvironment['listen']> | undefined;
  const rank = createAmbienceMixer(
    wire,
    (source, point, stage) => !holds || (!!sample && holds(source, point, stage, sample)),
  );
  const room = environment
    ? liveRoom(
        pool.listener,
        environment,
        async (id) => (await pool.prepare(new Set([id]), true)).get(id)?.[0]?.buffer,
      )
    : undefined;
  const voices = ambienceVoices(
    pool,
    wire,
    clips,
    STOCK_QUALITY[tier].ambientVoicesMax,
    rank.roomAt,
    room,
  );
  const { listener, live } = pool;
  const position = new THREE.Vector3();
  let attached: THREE.Camera | undefined;
  let next = 0;
  let disposed = false;
  let prior = 0,
    active = '';
  function update(
    camera: THREE.Camera | undefined,
    stage: string,
    rain: number,
    wind: number,
    seconds: number,
  ) {
    if (disposed || !live()) return;
    attached = attachAmbienceListener(listener, camera, attached);
    listener.getWorldPosition(position);
    const point: AmbienceVec3 = environment?.local(position) ?? position.toArray();
    const now = listener.context.currentTime;
    const previous = sample;
    sample = environment?.listen(point, now);
    const reset = sample !== previous && !!sample?.reset;
    if (sample) {
      room?.update(point, now, sample, reset);
      rain *= sample.rain;
      wind *= sample.openness;
    } else voices.transition(rank.roomAt(point));
    if (reset || worldTimeJump(prior, seconds)) {
      voices.reset();
      next = 0;
    }
    prior = seconds;
    if (active !== stage || now >= next) {
      active = stage;
      next = now + 0.25;
      voices.select(rank(point, stage, rain, wind), now, seconds);
    }
    voices.advance(now);
    voices.move(position.toArray());
  }
  function dispose() {
    disposed = true;
    voices.dispose();
    room?.dispose();
    clips.clear();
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
