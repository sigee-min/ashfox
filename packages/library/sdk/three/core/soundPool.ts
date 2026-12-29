import * as THREE from 'three';
import { impactVariant, type ImpactSound } from '../../spec/impact';
import { resolveRelUrl } from './assetUrl';
import { SoundMixer } from './soundMixer';
import type { AshfoxManifest, AshfoxRuntimeOptions, AshfoxSoundVariant } from './types';

type SoundPick = NonNullable<ReturnType<SoundMixer['admit']>>;
type SoundOptions = Partial<Omit<ImpactSound, 'sound'>> & {
  readonly scope?: { emitter: object; limit: number; ready(): Promise<boolean> };
  readonly tick?: number;
  readonly seed?: number;
};
type SoundClip = { variant: AshfoxSoundVariant; buffer: AudioBuffer };

function soundLayer(sound: string, options: SoundOptions): ImpactSound {
  return {
    sound,
    category: 'SFX',
    gain: 1,
    cents: 0,
    concurrency: 24,
    priority: 0,
    cooldownTicks: 0,
    ...options,
  };
}

function soundCache(opts: AshfoxRuntimeOptions, fetchFn: typeof fetch | undefined) {
  const decoded = new Map<string, Promise<AudioBuffer | undefined>>();
  const fetchBuffer = async (url: string) => {
    const res = await fetchFn?.(url);
    if (!res?.ok) return;
    const raw = await res.arrayBuffer();
    return opts.decodeAudio
      ? opts.decodeAudio(raw)
      : opts.audioListener!.context.decodeAudioData(raw);
  };
  function load(url: string, stream: boolean) {
    if (stream) return fetchBuffer(url);
    const hit = decoded.get(url);
    if (hit) return hit;
    const pending = fetchBuffer(url);
    decoded.set(url, pending);
    const forget = () => {
      if (decoded.get(url) === pending) decoded.delete(url);
    };
    pending.then((buf) => {
      if (!buf) forget();
    }, forget);
    return pending;
  }
  return {
    load,
    invalidate: () => decoded.clear(),
  };
}

function playBuffer(
  mixer: SoundMixer,
  listener: THREE.AudioListener,
  { v, variant }: SoundPick,
  buffer: AudioBuffer,
  anchor?: THREE.Object3D,
  bus?: AudioNode,
  position?: THREE.Vector3,
): THREE.Object3D & { readonly gain: GainNode } {
  const source = listener.context.createBufferSource();
  source.buffer = buffer;
  source.loop = v.loop;
  const { playback, sampleRate } = variant;
  if (v.loop && playback.kind === 'loop') {
    source.loopStart = playback.startFrame / sampleRate;
    source.loopEnd = playback.endFrame / sampleRate;
  }
  source.playbackRate.value = 2 ** (v.layer.cents / 1200);
  source.onended = () => mixer.release(v);
  let started = false;
  const audio = mixer.start(
    v,
    source,
    () => {
      source.onended = null;
      if (started) source.stop();
      source.disconnect();
    },
    anchor,
    bus,
    position,
  );
  source.start();
  started = true;
  v.fade = (end) => source.stop(end);
  return audio;
}

function playStream(
  mixer: SoundMixer,
  listener: THREE.AudioListener,
  { v }: SoundPick,
  el: HTMLMediaElement,
  anchor: THREE.Object3D,
  position?: THREE.Vector3,
) {
  v.stream = true;
  const release = () => mixer.release(v);
  // The wire crops streamed loops to [0, frames), so native looping retains the baked bounds.
  el.loop = v.loop;
  el.preservesPitch = false;
  el.playbackRate = 2 ** (v.layer.cents / 1200);
  const source = listener.context.createMediaElementSource(el);
  const fail = () => {
    if (mixer.alive(v)) mixer.counts.failed++;
    release();
  };
  el.addEventListener('error', fail);
  el.addEventListener('ended', release);
  mixer.start(
    v,
    source,
    () => {
      el.removeEventListener('error', fail);
      el.removeEventListener('ended', release);
      source.disconnect();
      el.pause();
      el.removeAttribute('src');
      el.load();
    },
    anchor,
    undefined,
    position,
  );
  void el.play().catch(fail);
}

function createAmbiencePool(
  opts: AshfoxRuntimeOptions,
  mixer: SoundMixer,
  getManifest: () => Promise<AshfoxManifest>,
  cache: ReturnType<typeof soundCache>,
  live: () => boolean,
) {
  if (!opts.audioListener || !(opts.manifest || opts.manifestUrl)) return;
  const { audioListener: listener, manifestUrl } = opts;
  async function prepare(ids: Set<string>, transient = false) {
    const requested = mixer.generation;
    const manifest = await getManifest();
    const clips = new Map<string, SoundClip[]>();
    if (!live() || requested !== mixer.generation) return clips;
    await Promise.all(
      manifest.assets
        .filter((a) => ids.has(a.id))
        .map(async (asset) => {
          const loaded = await Promise.all(
            (asset.variants ?? []).map(async (variant) => {
              const url = resolveRelUrl(variant.file, manifest.baseUrl ?? manifestUrl);
              const buffer = await cache.load(url, transient || variant.stream);
              return buffer && { buffer, variant };
            }),
          );
          const available = loaded.filter((clip): clip is SoundClip => !!clip);
          if (available.length) clips.set(asset.id, available);
        }),
    );
    if (!live() || requested !== mixer.generation) clips.clear();
    return clips;
  }
  function start(
    owner: object,
    sound: string,
    clips: SoundClip[],
    bus: AudioNode,
    loop: boolean,
    priority: number,
  ) {
    if (!live()) return;
    const layer = soundLayer(sound, { category: 'Ambience', priority });
    const pick = mixer.admit(
      owner,
      layer,
      clips.map((c) => c.variant),
      listener.context.currentTime,
      undefined,
      0,
      loop,
    );
    if (!pick) return;
    const { v, variant } = pick;
    const { buffer } = clips.find((c) => c.variant === variant)!;
    try {
      const audio = playBuffer(mixer, listener, pick, buffer, undefined, bus);
      return {
        audio,
        duration: buffer.duration,
        playing: () => mixer.alive(v),
        release: () => mixer.release(v),
      };
    } catch (error) {
      mixer.release(v);
      throw error;
    }
  }
  return {
    listener,
    prepare,
    start,
    enter(next: Parameters<SoundMixer['enter']>[0]) {
      const leave = mixer.enter(next);
      return () => {
        // Drop pending and resident decodes when their world leaves the listener.
        if (mixer.room === next) cache.invalidate();
        leave();
      };
    },
    counts: mixer.counts,
    connected: mixer.connected,
    live,
  };
}
export type AmbiencePool = NonNullable<ReturnType<typeof createAmbiencePool>>;

function soundMedia(url: string) {
  if (typeof document === 'undefined') return;
  const el = document.createElement('audio');
  el.crossOrigin = 'anonymous';
  el.preload = 'auto';
  el.src = url;
  return el;
}

function resolveSoundAsset(manifest: AshfoxManifest, id: string) {
  let candidate: AshfoxManifest['assets'][number] | undefined;
  let ambiguous = false;
  const bare = !id.includes('.');
  for (const asset of manifest.assets) {
    if (asset.kind !== 'sound') continue;
    if (asset.id === id) return asset;
    if (bare && (asset.id === `sfx.${id}` || asset.id === `sound.${id}`)) {
      ambiguous = !!candidate;
      candidate = asset;
    }
  }
  return ambiguous ? undefined : candidate;
}

function notifySound(
  opts: AshfoxRuntimeOptions,
  id: string,
  assetId: string,
  variant: AshfoxSoundVariant,
  object: THREE.Object3D,
) {
  const { playback, sampleRate } = variant;
  const loop = playback.kind === 'loop';
  const loopStart = loop ? playback.startFrame / sampleRate : 0;
  const loopEnd = loop ? playback.endFrame / sampleRate : 0;
  opts.onSoundPlay?.({ id, assetId, variant, loopStart, loopEnd, loop, object });
}

async function deliverSound(
  opts: AshfoxRuntimeOptions,
  listener: THREE.AudioListener,
  mixer: SoundMixer,
  cache: ReturnType<typeof soundCache>,
  pick: SoundPick,
  anchor: THREE.Object3D,
  url: string,
  scope?: SoundOptions['scope'],
  position?: THREE.Vector3,
) {
  const { variant, v } = pick;
  try {
    const el = variant.stream ? (opts.createMediaElement ?? soundMedia)(url) : undefined;
    if (!mixer.alive(v)) return;
    if (el) return playStream(mixer, listener, pick, el, anchor, position);
    const buffer = await cache.load(url, variant.stream);
    if (!mixer.alive(v)) return;
    if (scope && !(await scope.ready())) return mixer.release(v);
    if (!mixer.alive(v)) return;
    if (buffer) {
      playBuffer(mixer, listener, pick, buffer, anchor, undefined, position);
      return;
    }
  } catch {
    // Device and fetch failures must release the reservation just like a missing response.
    if (!mixer.alive(v)) return;
  }
  mixer.counts.failed++;
  mixer.release(v);
}

function soundDistance(
  listener: THREE.AudioListener | undefined,
  anchor: THREE.Object3D,
  point: THREE.Vector3,
  ear: THREE.Vector3,
  at?: THREE.Vector3,
) {
  if (!listener) return 0;
  const source = at ? anchor.localToWorld(point.copy(at)) : anchor.getWorldPosition(point);
  return listener.getWorldPosition(ear).distanceTo(source);
}
export function createSoundService(
  opts: AshfoxRuntimeOptions,
  getManifest: () => Promise<AshfoxManifest>,
  fetchFn: typeof fetch | undefined,
) {
  const listener = opts.audioListener;
  const mixer = new SoundMixer(listener, opts.soundOccluded);
  const cache = soundCache(opts, fetchFn);
  const retired = new WeakSet<object>();
  let disposed = false;
  const live = (owner: object | null = null) => !disposed && !(owner && retired.has(owner));
  const point = new THREE.Vector3(),
    ear = new THREE.Vector3();
  async function play(
    id: string,
    anchor: THREE.Object3D,
    owner: object | null = null,
    options: SoundOptions = {},
    at?: { position: THREE.Vector3; pack?: AshfoxManifest },
  ): Promise<(() => void) | undefined> {
    const room = mixer.room;
    const requested = mixer.generation;
    const manifest = at?.pack ?? (await getManifest());
    if (
      (options.scope && !(await options.scope.ready())) ||
      disposed ||
      requested !== mixer.generation ||
      room !== mixer.room
    )
      return;
    const asset = resolveSoundAsset(manifest, id);
    if (!asset?.variants?.length) {
      mixer.counts.failed++;
      return;
    }
    const { scope, ...policy } = options;
    const layer = soundLayer(asset.id, policy);
    // A cue already sent to the host still reports its metadata after owner retirement.
    // It cannot reserve or steal a voice in a new generation.
    if (!live(owner)) {
      const { seed = 0, variant } = options;
      const selected = impactVariant(
        asset.variants.map((v) => v.id),
        seed,
        undefined,
        variant,
      );
      notifySound(
        opts,
        id,
        asset.id,
        asset.variants.find((v) => v.id === selected.last)!,
        anchor,
      );
      return;
    }
    const distance =
      layer.category === 'UI' ? 0 : soundDistance(listener, anchor, point, ear, at?.position);
    const pick = mixer.admit(
      owner ?? anchor,
      layer,
      asset.variants,
      options.tick ?? (listener?.context.currentTime ?? 0) * 1000,
      options.seed,
      distance,
      undefined,
      scope,
    );
    if (!pick) return;
    const { variant, v } = pick;
    try {
      notifySound(opts, id, asset.id, variant, anchor);
    } catch (error) {
      mixer.release(v);
      throw error;
    }
    if (!listener || !mixer.alive(v)) {
      mixer.release(v);
      return;
    }
    await deliverSound(
      opts,
      listener,
      mixer,
      cache,
      pick,
      anchor,
      resolveRelUrl(variant.file, manifest.baseUrl ?? opts.manifestUrl),
      scope,
      at?.position,
    );
    return () => mixer.release(v);
  }
  return {
    ambience: createAmbiencePool(opts, mixer, getManifest, cache, live),
    play,
    live,
    retire: (owner: object) => {
      retired.add(owner);
      return mixer.retire(owner);
    },
    invalidate: () => {
      mixer.invalidate();
      cache.invalidate();
    },
    dispose: () => {
      disposed = true;
      mixer.dispose();
      cache.invalidate();
    },
    stats: mixer.stats,
  };
}
