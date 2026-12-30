import type { RegionalEnvironment } from './spatial/regional';
import * as THREE from 'three';
import { roomObstruction, type AcousticState } from '../../spec/acoustics';
import type { AmbienceVec3 } from '../../spec/ambience';
type LoadRoomImpulse = (id: string) => Promise<AudioBuffer | undefined>;

/** Construct a wet-only kernel. The packaged stereo response provides the
 * diffuser. Its time envelope follows the measured decay, and its attack
 * follows the first boundary. Unlabelled geometry uses diffuse noise. */
function roomKernel(ctx: BaseAudioContext, state: AcousticState, ir?: AudioBuffer) {
  const rate = ctx.sampleRate;
  const first = Math.min(...state.reflections);
  const length = Math.ceil(rate * (first + 1.25 * state.rt60));
  const out = ctx.createBuffer(2, length, rate);
  const spread = Math.min(1, (state.size[0]! + state.size[2]!) / 32);
  let seed = 17;
  const noise = () => {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    return seed / 2147483648 - 1;
  };
  const start = Math.round(first * rate);
  for (let c = 0; c < 2; c++) {
    const samples = out.getChannelData(c);
    const source = ir?.getChannelData(c);
    let energy = 0;
    for (let i = start; i < length; i++) {
      const j = i - start;
      const t = j / (state.rt60 * rate);
      const input = source ? (source[Math.floor(t * 0.8 * source.length)] ?? 0) : 0;
      const value = source ? input : 0.018 * noise() * Math.exp(-6.91 * t);
      samples[i] = value;
      energy += value * value;
    }
    if (source && energy === 0) continue;
    const scale = 0.66 / Math.sqrt(Math.max(0.001, energy));
    for (let i = start; i < length; i++) samples[i]! *= scale;
    for (let k = 0; k < 6; k++) {
      const at = Math.round(state.reflections[k]! * rate);
      if (at < length) samples[at]! += 0.16 * (1 + (k % 2 === c ? spread : -spread));
    }
  }
  return out;
}

type RoomPath = {
  key: string;
  convolver: ConvolverNode;
  gain: GainNode;
  until: number;
};
function fadeRoomPaths(paths: RoomPath[], next: RoomPath, now: number) {
  for (const p of paths) {
    if (p !== next && p.until < Infinity) continue;
    p.until = p === next ? Infinity : now + 0.18;
    p.gain.gain.setTargetAtTime(p === next ? 1 : 0, now, 0.025);
  }
}

function roomPaths(listener: THREE.AudioListener) {
  const ctx = listener.context;
  const input = ctx.createGain();
  const filter = ctx.createBiquadFilter();
  filter.Q.value = -3;
  input.gain.value = 0;
  input.connect(filter);
  const paths: RoomPath[] = [];
  function remove(path: RoomPath) {
    filter.disconnect(path.convolver);
    path.convolver.disconnect();
    path.gain.disconnect();
    paths.splice(paths.indexOf(path), 1);
  }
  function update(state: AcousticState, key: string, now: number, ir?: AudioBuffer) {
    for (const p of [...paths]) if (p.until <= now) remove(p);
    input.gain.setTargetAtTime(state.send, now, 0.03);
    filter.frequency.setTargetAtTime(state.damping, now, 0.03);
    if (state.send < 0.001) {
      for (const p of paths) p.until = Math.min(p.until, now + 3);
      return;
    }
    let next = paths.find((p) => p.key === key);
    if (!next) {
      if (paths.length === 2) return;
      const convolver = ctx.createConvolver(),
        gain = ctx.createGain();
      convolver.normalize = false;
      convolver.buffer = roomKernel(ctx, state, ir);
      gain.gain.value = 0;
      filter.connect(convolver).connect(gain).connect(listener.getInput());
      next = { convolver, gain, key, until: Infinity };
      paths.push(next);
    }
    fadeRoomPaths(paths, next, now);
  }
  return {
    input,
    update,
    clear() {
      for (const p of [...paths]) remove(p);
      input.gain.cancelScheduledValues(0);
      input.gain.value = 0;
    },
    dispose() {
      for (const p of [...paths]) remove(p);
      input.disconnect();
      filter.disconnect();
    },
  };
}

function roomImpulse(load: LoadRoomImpulse) {
  let current = '',
    pending = false,
    disposed = false;
  let loaded: AudioBuffer | undefined;
  async function prepare(id: string) {
    pending = true;
    try {
      const b = await load(id);
      if (!disposed && id === current && b && b.duration <= 3 && b.numberOfChannels === 2)
        loaded = b;
    } catch {
      // Retain the measured kernel when the asset is unavailable.
    } finally {
      pending = false;
    }
  }
  return {
    get(state: AcousticState) {
      if (current !== state.impulse) {
        current = state.impulse;
        loaded = undefined;
      }
      if (current && !pending && !loaded && state.send > 0) void prepare(current);
      return loaded;
    },
    dispose() {
      disposed = true;
      loaded = undefined;
    },
  };
}

/** One listener, one bounded set of sends. Decoding is serialized so that
 * stale completions cannot grow the impulse cache across rapid crossings. */
export function liveRoom(
  listener: THREE.AudioListener,
  environment: RegionalEnvironment,
  load: LoadRoomImpulse,
) {
  const paths = roomPaths(listener);
  const sources = new Map<THREE.Vector3, { value: number; at: number }>();
  const impulse = roomImpulse(load);
  let last = -Infinity;
  let cursor = 0,
    credit = 0;
  let ear: AmbienceVec3 = [0, 0, 0];
  function sample(p: THREE.Vector3, now: number) {
    credit--;
    const blocked = roomObstruction(environment.spatial, ear, environment.local(p));
    if (blocked !== undefined) sources.set(p, { value: blocked, at: now });
  }
  function update(point: AmbienceVec3, now: number, state: AcousticState, reset: boolean) {
    if (!reset && now - last < 0.1) return;
    if (reset) {
      sources.clear();
      paths.clear();
    }
    last = now;
    ear = point;
    credit = 8;
    const positions = [...sources.keys()];
    for (let i = 0; i < Math.min(8, positions.length); i++)
      sample(positions[cursor++ % positions.length]!, now);
    const loaded = impulse.get(state);
    const key = [
      loaded ? state.impulse : '',
      Math.round(state.rt60 * 5),
      Math.round((state.size[0]! + state.size[2]!) / 4),
      Math.round(Math.min(...state.reflections) * 100),
    ].join('/');
    paths.update(state, key, now, loaded);
  }
  return {
    input: paths.input,
    update,
    obstruction(p: THREE.Vector3, now: number) {
      if (!sources.has(p)) {
        sources.set(p, { value: 0, at: now });
        if (credit > 0) sample(p, now);
      }
      const result = sources.get(p)!;
      return now - result.at > 0.25 ? 0 : result.value;
    },
    release(p: THREE.Vector3) {
      sources.delete(p);
    },
    dispose() {
      impulse.dispose();
      sources.clear();
      paths.dispose();
    },
  };
}
