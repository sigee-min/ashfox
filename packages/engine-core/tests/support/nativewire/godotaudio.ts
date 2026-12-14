import assert from 'node:assert/strict';
import { ambientBody, bindings, transpileClass } from './godot';
import { godotAmbience, vector } from './godotmix';
import { maskLiterals } from './source';

class AudioStreamWAV {
  static LOOP_DISABLED = 0;
  static LOOP_FORWARD = 1;
  loop_mode = 0;
  loop_begin = 0;
  set_meta() {}
  get looping() {
    return this.loop_mode !== AudioStreamWAV.LOOP_DISABLED;
  }
  duplicate() {
    return Object.assign(new AudioStreamWAV(), this);
  }
  get_length() {
    return 0.02;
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
    return 0.02;
  }
  set_meta() {}
}

class Player {
  stream?: AudioStreamWAV | AudioStreamOggVorbis;
  playing = false;
  starts: boolean[] = [];
  volume_db = NaN;
  levels: number[] = [];
  play() {
    this.levels.push(this.volume_db);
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
  const loaders = [
    'load_manifest',
    'register_audio_stream',
    '_audio_stream',
    '_prepare_sound',
    '_primary_variant',
    'load_audio_stream',
    'configure_audio_player',
  ].map((name) => ambientBody(runtime, name).replace(/\n/g, '\n\t'));
  const methods = [
    '_reset_voices',
    'refresh_sounds',
    '_volume_db',
    '_eligible',
    '_release',
    '_start',
    '_select',
    'update',
  ].map((name) => ambientBody(player, name));
  const body = [...loaders, ...methods]
    .join('\n')
    .replace(/: (AudioStreamPlayer3D|AudioStream|AshfoxWorldHandle)\b/g, ': Variant')
    .replace(/-> AudioStream:/g, '-> Dictionary:')
    .replace(/(\w+)\.clear\(\)/g, '$1 = {}')
    .replace('_loaded_audio.erase(sound_id)', 'erase(_loaded_audio, sound_id)')
    .replace(
      'load_audio_stream(sound_id, _manifest_dir)',
      'var loaded = load_audio_stream(sound_id, _manifest_dir)',
    )
    .replace(
      /(\t+)(_reset_voices|world\._ambience\.refresh_sounds|host\._prepare_sound)\(/g,
      '$1var result = $2(',
    )
    .replace('mix.wire.presets.values()', 'Object.values(mix.wire.presets)')
    .replace('mix.wire.get("reverb", {}).values()', 'Object.values(mix.wire.get("reverb", {}))')
    .replace('entry["id"]', 'entry.id')
    .replace('AudioStreamWAV.load_from_file(', 'loadWav(')
    .replace('path.get_base_dir()', 'baseDir(path)')
    .replace('base_dir.path_join(file)', 'join(base_dir, file)')
    .replace('_assets_by_id.get(sound_id, {}).get(', 'gd_get(_assets_by_id.get(sound_id, {}), ')
    .replace('_primary_variant(sound_id).get(', 'gd_get(_primary_variant(sound_id), ')
    .replace('one_shot: bool = false', 'one_shot: bool')
    .replace(' as AudioStream', '')
    .replace(/stream is /g, 'stream instanceof ')
    .replace('free_players.pop_back()', 'free_players.pop()')
    .replace('for key in voices:', 'for key in voices.keys():')
    .replace(/(voices|pending)\.erase\(key\)/g, 'erase($1, key)');
  const masked = maskLiterals(body);
  return masked.restore(transpileClass('Audio', masked.code.split('\n')));
}

function sharedMix(runtime: string) {
  const mix = godotAmbience(runtime);
  const layer = {
    sound: 'river',
    stageMask: 15,
    gain: 0.5,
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
  const wire = {
    emitters: [emitter],
    beds: [],
    enclosures: [],
    presets: { river_flow: { layers } },
    reverb: { room: 'impulse' },
  };
  mix._init(wire, []);
  return { ...mix, wire };
}

function fileBindings(files: Map<string, AudioStreamWAV>, manifests: Map<string, object>) {
  return {
    _registered_audio: {},
    _loaded_audio: {},
    _assets_by_id: {},
    _vfx_blend_applied: {},
    manifest: {},
    _manifest_dir: '',
    FileAccess: { get_file_as_string: (path: string) => JSON.stringify(manifests.get(path) ?? {}) },
    JSON: { parse_string: JSON.parse },
    AshfoxGameWire: {
      manifest_error: (doc: { assets?: object[] }) => (doc.assets ? '' : 'invalid'),
    },
    push_error: () => {},
    baseDir: (path: string) => path.split('/')[0],
    join: (dir: string, file: string) => dir + '/' + file,
    str: String,
    variant_codec: () => 'wav',
    is_streamed: () => false,
    loadWav: (path: string) => files.get(path) ?? null,
  };
}

function playerBindings(runtime: string, players: Player[]) {
  return {
    ...bindings,
    AudioStreamWAV,
    AudioStreamOggVorbis,
    _new_player: () => {
      const player = new Player();
      players.push(player);
      return player;
    },
    _route: () => 'Master',
    _prune: () => {},
    _transition: () => {},
    erase: (items: Record<string, unknown>, key: string) => delete items[key],
    mix: sharedMix(runtime),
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
    linear_to_db: (gain: number) => 20 * Math.log10(gain),
    lerpf: (a: number, b: number, t: number) => a + (b - a) * t,
    randf_range: (lo: number) => lo,
  };
}

function audioRuntime(runtime: string) {
  const players: Player[] = [];
  const host = {};
  const worlds: object[] = [];
  const files = new Map<string, AudioStreamWAV>();
  const manifests = new Map<string, object>();
  const primitives = {
    ...playerBindings(runtime, players),
    ...fileBindings(files, manifests),
    host,
    _worlds: worlds,
  };
  const audio = new Function(...Object.keys(primitives), audioSource(runtime) + '\nreturn Audio;')(
    ...Object.values(primitives),
  ) as {
    update(world: object, point: object, dt: number): void;
    load_manifest(path: string): object;
    register_audio_stream(id: string, stream: AudioStreamWAV | AudioStreamOggVorbis): void;
    refresh_sounds(): void;
    _audio_stream(id: string): AudioStreamWAV | AudioStreamOggVorbis | null;
    _prepare_sound(id: string): void;
    configure_audio_player(id: string, player: Player, oneShot: boolean): boolean;
  };
  Object.assign(host, audio);
  return {
    players,
    worlds,
    audio,
    files,
    manifests,
    advance: (dt: number) =>
      audio.update(
        { active_time_stage: 'noon', _wet_rain_intensity: 0, active_weather: 'clear' },
        vector(0, 0, 0),
        dt,
      ),
  };
}

function manifest(startFrame: number) {
  const playback = { kind: 'loop', startFrame, endFrame: 960 };
  return { assets: [{ id: 'river', variants: [{ file: 'river.wav', playback }] }] };
}

function reload(runtime: string) {
  const { audio, files, manifests } = audioRuntime(runtime);
  const play = () => {
    audio._prepare_sound('river');
    const player = new Player();
    assert.ok(audio.configure_audio_player('river', player, false));
    return player.stream;
  };
  const first = new AudioStreamWAV();
  const second = new AudioStreamWAV();
  files.set('a/river.wav', first);
  files.set('b/river.wav', second);
  manifests.set('a/assets.json', manifest(10));
  manifests.set('b/assets.json', manifest(20));
  audio.load_manifest('a/assets.json');
  assert.equal(play(), first);
  assert.equal(first.loop_begin, 10);
  files.delete('a/river.wav');
  audio.load_manifest('invalid/assets.json');
  assert.equal(play(), first);
  assert.equal(first.loop_begin, 10);
  audio.load_manifest('b/assets.json');
  assert.equal(audio.configure_audio_player('river', new Player(), false), false);
  assert.equal(play(), second);
  assert.equal(second.loop_begin, 20);
  assert.equal(first.loop_begin, 10);
  files.delete('b/river.wav');
  audio.load_manifest('b/assets.json');
  audio._prepare_sound('river');
  assert.equal(audio.configure_audio_player('river', new Player(), false), false);
  files.set('b/river.wav', second);
  assert.equal(play(), second);
  const explicit = new AudioStreamWAV();
  audio.register_audio_stream('river', explicit);
  assert.equal(play(), explicit);
  files.set('a/river.wav', first);
  audio.load_manifest('a/assets.json');
  assert.equal(play(), explicit);
}

function liveReload(runtime: string) {
  const { audio, worlds, players, advance, manifests, files } = audioRuntime(runtime);
  const first = new AudioStreamWAV();
  const second = new AudioStreamWAV();
  const impulse = new AudioStreamWAV();
  manifests.set('a/assets.json', manifest(10));
  manifests.set('b/assets.json', {
    assets: [...manifest(20).assets, { id: 'impulse', variants: [{ file: 'room.wav' }] }],
  });
  files.set('a/river.wav', first);
  files.set('b/river.wav', second);
  files.set('b/room.wav', impulse);
  audio.load_manifest('a/assets.json');
  audio.refresh_sounds();
  worlds.push({ _ambience: null }, { _ambience: audio });
  const looping = () => players.find((player) => player.playing && player.stream?.looping);
  advance(0);
  assert.equal(looping()?.stream, first);
  audio.load_manifest('a/assets.json');
  advance(0.25);
  advance(0.25);
  assert.equal(looping()?.stream, first);
  audio.load_manifest('b/assets.json');
  advance(0.01);
  assert.equal(looping()?.stream, second);
  assert.equal(second.loop_begin, 20);
  assert.equal(audio._audio_stream('impulse'), impulse);
  const shot = () => players.find((player) => player.playing && !player.stream?.looping);
  assert.equal(shot(), undefined);
  advance(2);
  assert.ok(shot());
  audio.load_manifest('invalid/assets.json');
  assert.equal(looping()?.stream, second);
  audio.load_manifest('a/assets.json');
  assert.equal(audio._audio_stream('impulse'), null);
  files.delete('a/river.wav');
  audio.load_manifest('a/assets.json');
  advance(3);
  assert.ok(players.every((player) => !player.playing));
}

function shortShot(runtime: string, stream: AudioStreamWAV | AudioStreamOggVorbis, dt: number) {
  const { players, advance, audio, manifests } = audioRuntime(runtime);
  manifests.set('a/assets.json', manifest(10));
  audio.load_manifest('a/assets.json');
  audio.register_audio_stream('river', stream);
  advance(0);
  assert.equal(players.length, 2);
  const continuous = players[0]!,
    shot = players[1]!;
  assert.notEqual(continuous.stream, shot.stream);
  assert.deepEqual(continuous.starts, [true]);
  assert.deepEqual(shot.starts, [false]);
  const level = 20 * Math.log10(0.5);
  assert.deepEqual(continuous.levels, [-120]);
  assert.deepEqual(shot.levels, [level]);
  if (dt < 0.02) {
    advance(dt);
    assert.equal(shot.volume_db, level);
    assert.ok(continuous.volume_db > -120 && continuous.volume_db < level);
  }
  continuous.finishClip();
  shot.finishClip();
  advance(dt);
  assert.equal(shot.stream, null);
  advance(2 - (dt < 0.02 ? 2 * dt : dt));
  assert.equal(continuous.volume_db, level);
  assert.ok(continuous.playing && continuous.stream!.looping);
  assert.equal(shot.playing, false);
  assert.deepEqual(shot.starts, [false]);
  advance(0.25);
  assert.equal(players.length, 2);
  assert.deepEqual(shot.starts, [false, false]);
  assert.deepEqual(shot.levels, [level, level]);
  assert.deepEqual(continuous.starts, [true]);
  assert.ok(continuous.stream!.looping);
}

export function sharedSound(runtime: string) {
  const dispose = ambientBody(runtime, 'dispose');
  assert.match(dispose, /_registered_audio\.clear\(\)/);
  assert.match(dispose, /_loaded_audio\.clear\(\)/);
  reload(runtime);
  liveReload(runtime);
  for (const dt of [0.01, 0.1]) {
    shortShot(runtime, new AudioStreamWAV(), dt);
    shortShot(runtime, new AudioStreamOggVorbis(), dt);
  }
}
