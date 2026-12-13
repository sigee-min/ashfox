import assert from 'node:assert/strict';
import { ambientBody, bindings, transpileClass } from './godot';
import { godotAmbience, vector } from './godotmix';
import { maskLiterals } from './source';

class AudioStreamWAV {
  static LOOP_DISABLED = 0;
  static LOOP_FORWARD = 1;
  loop_mode = 0;
  get looping() {
    return this.loop_mode !== AudioStreamWAV.LOOP_DISABLED;
  }
  duplicate() {
    return Object.assign(new AudioStreamWAV(), this);
  }
  get_length() {
    return 1;
  }
}

class AudioStreamOggVorbis {
  loop = false;
  get looping() {
    return this.loop;
  }
  duplicate() {
    return Object.assign(new AudioStreamOggVorbis(), this);
  }
  get_length() {
    return 1;
  }
  set_meta() {}
}

class Player {
  stream?: AudioStreamWAV | AudioStreamOggVorbis;
  playing = false;
  starts: boolean[] = [];
  play() {
    this.starts.push(this.stream!.looping);
    this.playing = true;
  }
  stop() {
    this.playing = false;
  }
  finishClip() {
    this.playing = this.stream!.looping;
  }
}

function audioSource(runtime: string) {
  const player = runtime.split('class AmbiencePlayer:')[1]!;
  const configure = ambientBody(runtime, 'configure_audio_player').replace(/\n/g, '\n\t');
  const methods = ['_eligible', '_release', '_start', '_select', 'update'].map((name) =>
    ambientBody(player, name),
  );
  const body = [configure, ...methods]
    .join('\n')
    .replace(/: (AudioStreamPlayer3D|AudioStream|AshfoxWorldHandle)\b/g, ': Variant')
    .replace('one_shot: bool = false', 'one_shot: bool')
    .replace(' as AudioStream', '')
    .replace(/stream is /g, 'stream instanceof ')
    .replace('free_players.pop_back()', 'free_players.pop()')
    .replace('for key in voices:', 'for key in voices.keys():')
    .replace('pending.clear()', 'pending = {}')
    .replace(/(voices|pending)\.erase\(key\)/g, 'erase($1, key)');
  const masked = maskLiterals(body);
  return masked.restore(transpileClass('Audio', masked.code.split('\n')));
}

function sharedMix(runtime: string) {
  const mix = godotAmbience(runtime);
  const layer = {
    sound: 'river',
    stageMask: 15,
    gain: 1,
    innerRadius: 1,
    outerRadius: 5,
    windCoupling: 0,
    rainCoupling: 0,
  };
  const layers = [{ ...layer, sound: 'missing' }, layer, { ...layer, intervalS: [2, 2] }];
  const emitter = {
    preset: 'river_flow',
    shape: 'point',
    position: [0, 0, 0],
    enclosure: -1,
    stageMask: 15,
    gainScale: 1,
  };
  mix._init(
    { emitters: [emitter], beds: [], enclosures: [], presets: { river_flow: { layers } } },
    [],
  );
  return mix;
}

function simulate(runtime: string, stream: AudioStreamWAV | AudioStreamOggVorbis) {
  const players: Player[] = [];
  const mix = sharedMix(runtime);
  const host = { _audio_streams: { river: stream } };
  const primitives = {
    ...bindings,
    host,
    ...host,
    AudioStreamWAV,
    AudioStreamOggVorbis,
    _primary_variant: () => ({ playback: { kind: 'loop', startFrame: 10, endFrame: 48000 } }),
    _new_player: () => {
      const player = new Player();
      players.push(player);
      return player;
    },
    _route: () => 'Master',
    _prune: () => {},
    _transition: () => {},
    erase: (items: Record<string, unknown>, key: string) => delete items[key],
    mix,
    voices: {},
    pending: {},
    free_players: [],
    next_shot: {},
    clock: 0,
    next_rank: 0,
    deadline: 0,
    fade: 0.1,
    limit: 2,
    max: Math.max,
    minf: Math.min,
    linear_to_db: Number,
    lerpf: (a: number, b: number, t: number) => a + (b - a) * t,
    randf_range: (lo: number) => lo,
  };
  const audio = new Function(...Object.keys(primitives), audioSource(runtime) + '\nreturn Audio;')(
    ...Object.values(primitives),
  );
  Object.assign(host, audio);
  return {
    players,
    advance: (dt: number) =>
      audio.update(
        { active_time_stage: 'noon', _wet_rain_intensity: 0, active_weather: 'clear' },
        vector(0, 0, 0),
        dt,
      ),
  };
}

export function sharedSound(runtime: string) {
  for (const stream of [new AudioStreamWAV(), new AudioStreamOggVorbis()]) {
    const { players, advance } = simulate(runtime, stream);
    advance(0);
    assert.equal(players.length, 2);
    const continuous = players[0]!,
      shot = players[1]!;
    assert.notEqual(continuous.stream, shot.stream);
    assert.deepEqual(continuous.starts, [true]);
    assert.deepEqual(shot.starts, [false]);
    continuous.finishClip();
    shot.finishClip();
    advance(1);
    advance(1.75);
    assert.ok(continuous.playing && continuous.stream!.looping);
    assert.equal(shot.playing, false);
    assert.deepEqual(shot.starts, [false]);
    advance(0.25);
    assert.deepEqual(shot.starts, [false, false]);
    assert.deepEqual(continuous.starts, [true]);
    assert.ok(continuous.stream!.looping);
  }
}
