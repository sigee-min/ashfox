import * as THREE from 'three';
import { resolveRelUrl } from './helpers';
import type { AshfoxManifest, AshfoxRuntimeOptions, AshfoxSoundVariant } from './types';

interface AshfoxSoundSlot {
  readonly audio: THREE.PositionalAudio;
  readonly media: boolean;
  routed: boolean;
  element: HTMLMediaElement | null;
  owner: object | null;
}

function createSoundSlots(listener: THREE.AudioListener) {
  const free: AshfoxSoundSlot[] = [];
  const freeMedia: AshfoxSoundSlot[] = [];
  const active = new Set<AshfoxSoundSlot>();
  const owned = new Map<object, Set<AshfoxSoundSlot>>();
  let created = 0;
  const release = (slot: AshfoxSoundSlot): void => {
    if (!active.delete(slot)) return;
    if (slot.media) {
      const el = slot.element;
      slot.element = null;
      if (el) {
        el.pause();
        el.removeAttribute('src');
        el.load();
      }
      slot.audio.disconnect();
    } else if (slot.audio.isPlaying) {
      slot.audio.stop();
    }
    if (slot.routed) {
      const { audio } = slot;
      slot.routed = false;
      audio.position.set(0, 0, 0);
      audio.gain.disconnect();
      audio.gain.gain.cancelScheduledValues(0);
      audio.gain.gain.value = 1;
      audio.gain.connect(listener.getInput());
      audio.panner.panningModel = 'HRTF';
      audio.setRolloffFactor(1);
    }
    if (slot.owner) owned.get(slot.owner)?.delete(slot);
    slot.owner = null;
    slot.audio.removeFromParent();
    (slot.media ? freeMedia : free).push(slot);
  };
  const acquire = (media: boolean, owner: object | null): AshfoxSoundSlot => {
    let slot = (media ? freeMedia : free).pop();
    if (!slot) {
      const audio = new THREE.PositionalAudio(listener);
      created += 1;
      const fresh: AshfoxSoundSlot = { audio, media, routed: false, element: null, owner: null };
      audio.onEnded = (): void => {
        THREE.Audio.prototype.onEnded.call(audio);
        release(fresh);
      };
      slot = fresh;
    }
    active.add(slot);
    slot.owner = owner;
    if (owner) {
      const set = owned.get(owner) ?? new Set<AshfoxSoundSlot>();
      set.add(slot);
      owned.set(owner, set);
    }
    return slot;
  };
  const releaseOwner = (owner: object): void => {
    const set = owned.get(owner);
    owned.delete(owner);
    for (const slot of set ?? []) release(slot);
  };
  const dispose = (): void => {
    for (const slot of [...active]) release(slot);
    for (const slot of [...free, ...freeMedia]) slot.audio.gain.disconnect();
    free.length = 0;
    freeMedia.length = 0;
    owned.clear();
  };
  return {
    acquire,
    release,
    discardAmbience(slot: AshfoxSoundSlot) {
      // A failed route may not be safe to reconnect to the listener for reuse.
      if (!active.delete(slot)) return;
      const { audio } = slot;
      if (audio.isPlaying) audio.stop();
      audio.source?.disconnect();
      audio.panner.disconnect();
      audio.gain.disconnect();
    },
    releaseOwner,
    dispose,
    stats: () => ({ created, active: active.size, pooled: free.length + freeMedia.length }),
  };
}

type AshfoxSoundSlots = ReturnType<typeof createSoundSlots>;

interface AmbienceClip {
  readonly buffer: AudioBuffer;
  readonly variant: AshfoxSoundVariant;
}

function createAmbiencePool(
  listener: THREE.AudioListener,
  slots: AshfoxSoundSlots,
  getManifest: () => Promise<AshfoxManifest>,
  loadBuffer: (url: string, cache: boolean) => Promise<AudioBuffer | undefined>,
  manifestUrl: string | undefined,
  live: (owner: object | null) => boolean,
) {
  const prepare = async (ids: Set<string>) => {
    const manifest = await getManifest();
    const clips = new Map<string, AmbienceClip>();
    await Promise.all(
      manifest.assets
        .filter((a) => ids.has(a.id))
        .map(async (asset) => {
          const variant = asset.variants?.[0];
          if (!variant || !live(null)) return;
          const buffer = await loadBuffer(
            resolveRelUrl(variant.file, manifest.baseUrl ?? manifestUrl),
            true,
          );
          if (buffer) clips.set(asset.id, { buffer, variant });
        }),
    );
    return clips;
  };
  function start(clip: AmbienceClip, bus: AudioNode, loop: boolean) {
    const slot = slots.acquire(false, null);
    const { audio } = slot;
    try {
      slot.routed = true;
      const { playback, sampleRate } = clip.variant;
      const region = loop && playback.kind === 'loop';
      audio.setBuffer(clip.buffer);
      audio.setLoop(loop);
      audio.setLoopStart(region ? playback.startFrame / sampleRate : 0);
      audio.setLoopEnd(region ? playback.endFrame / sampleRate : 0);
      audio.setRolloffFactor(0);
      audio.panner.panningModel = 'equalpower';
      audio.gain.disconnect();
      audio.gain.gain.value = 0;
      audio.gain.connect(bus);
      audio.play();
    } catch (error) {
      slots.discardAmbience(slot);
      throw error;
    }
    const source = audio.source;
    const playing = () => audio.source === source && audio.isPlaying;
    return {
      audio,
      playing,
      release: () => {
        if (playing()) slots.release(slot);
      },
    };
  }
  return { listener, prepare, start };
}
export type AmbiencePool = ReturnType<typeof createAmbiencePool>;

export function createSoundService(
  opts: AshfoxRuntimeOptions,
  getManifest: () => Promise<AshfoxManifest>,
  fetchFn: typeof fetch | undefined,
) {
  const listener = opts.audioListener;
  const slots = listener ? createSoundSlots(listener) : null;
  const decoded = new Map<string, Promise<AudioBuffer | undefined>>();
  const retired = new WeakSet<object>();
  let disposed = false;
  const createMedia =
    opts.createMediaElement ??
    (typeof document === 'undefined'
      ? undefined
      : (url: string): HTMLMediaElement => {
          const el = document.createElement('audio');
          el.crossOrigin = 'anonymous';
          el.preload = 'auto';
          el.src = url;
          return el;
        });
  const fetchBuffer = async (url: string): Promise<AudioBuffer | undefined> => {
    if (!fetchFn || !listener) return undefined;
    const res = await fetchFn(url);
    if (!res.ok) return undefined;
    const raw = await res.arrayBuffer();
    return opts.decodeAudio ? opts.decodeAudio(raw) : listener.context.decodeAudioData(raw);
  };
  const loadBuffer = (url: string, cache: boolean): Promise<AudioBuffer | undefined> => {
    if (!cache) return fetchBuffer(url);
    const hit = decoded.get(url);
    if (hit) return hit;
    const pending = fetchBuffer(url);
    decoded.set(url, pending);
    pending.then(
      (buf) => {
        if (!buf) decoded.delete(url);
      },
      () => decoded.delete(url),
    );
    return pending;
  };
  const live = (owner: object | null): boolean => !disposed && !(owner && retired.has(owner));
  const startStream = (
    pool: AshfoxSoundSlots,
    el: HTMLMediaElement,
    anchor: THREE.Object3D,
    owner: object | null,
    loop: boolean,
    loopStart: number,
  ): void => {
    const slot = pool.acquire(true, loop ? owner : null);
    slot.element = el;
    slot.audio.setMediaElementSource(el);
    const release = (): void => {
      if (slot.element === el) pool.release(slot);
    };
    if (!loop) el.addEventListener('ended', release, { once: true });
    else if (loopStart > 0) {
      el.addEventListener('ended', () => {
        el.currentTime = loopStart;
        void el.play();
      });
    }
    el.loop = loop && loopStart <= 0;
    anchor.add(slot.audio);
    el.play().catch(release);
  };
  const startBuffer = (
    pool: AshfoxSoundSlots,
    buf: AudioBuffer,
    anchor: THREE.Object3D,
    owner: object | null,
    loop: boolean,
    loopStart: number,
    loopEnd: number,
  ): void => {
    const slot = pool.acquire(false, loop ? owner : null);
    const region = loop && loopEnd > loopStart;
    slot.audio.setBuffer(buf);
    slot.audio.setLoop(loop);
    slot.audio.setLoopStart(region ? loopStart : 0);
    slot.audio.setLoopEnd(region ? loopEnd : 0);
    anchor.add(slot.audio);
    slot.audio.play();
  };
  const play = async (
    id: string,
    anchor: THREE.Object3D,
    owner: object | null = null,
  ): Promise<void> => {
    const manifest = await getManifest();
    const asset = manifest.assets.find((a) => a.id === id || a.id === `sfx.${id}`);
    const variant = asset?.variants?.[0];
    if (!variant) return;
    const sr = variant.sampleRate;
    const loop = variant.playback.kind === 'loop';
    const loopStart = (loop ? variant.playback.startFrame : 0) / sr;
    const loopEnd = (loop ? variant.playback.endFrame : 0) / sr;
    opts.onSoundPlay?.({ id, variant, loopStart, loopEnd, loop, object: anchor });
    if (!slots || !live(owner)) return;
    const url = resolveRelUrl(variant.file, manifest.baseUrl ?? opts.manifestUrl);
    const el = variant.stream ? createMedia?.(url) : undefined;
    if (el) {
      startStream(slots, el, anchor, owner, loop, loopStart);
      return;
    }
    const buf = await loadBuffer(url, !variant.stream);
    if (buf && live(owner)) startBuffer(slots, buf, anchor, owner, loop, loopStart, loopEnd);
  };
  return {
    ambience:
      listener && slots
        ? createAmbiencePool(listener, slots, getManifest, loadBuffer, opts.manifestUrl, live)
        : undefined,
    play,
    live,
    retire: (owner: object): void => {
      retired.add(owner);
      slots?.releaseOwner(owner);
    },
    invalidate: (url?: string): void => {
      if (url !== undefined) {
        decoded.delete(url);
        return;
      }
      decoded.clear();
    },
    dispose: (): void => {
      disposed = true;
      slots?.dispose();
      decoded.clear();
    },
    stats: () => slots?.stats() ?? { created: 0, active: 0, pooled: 0 },
  };
}
