import * as THREE from 'three';
import type { AshfoxSpriteAtlas, AshfoxSpriteBatch, AshfoxSpriteSample } from './spriteTypes';
import type { SpriteAtlasClip, SpriteAtlasWire } from '../../spec/spriteAtlas';

function after(offsets: readonly number[], tick: number) {
  let lo = 0;
  let hi = offsets.length;
  while (lo < hi) {
    const mid = Math.floor((lo + hi) / 2);
    if (offsets[mid]! <= tick) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

function* crossed(
  events: SpriteAtlasClip['events'],
  offsets: readonly number[],
  previous: number,
  loops: number,
  tick: number,
) {
  if (!events.length) return;
  let index = after(offsets, previous);
  for (let cycle = 0; cycle < loops; cycle++) {
    for (; index < events.length; index++) yield events[index]!;
    index = 0;
  }
  for (; index < events.length && offsets[index]! <= tick; index++) yield events[index]!;
}

function nonnegative(value: number) {
  if (!Number.isFinite(value) || value < 0)
    throw new RangeError('Expected finite nonnegative time or speed');
  return value;
}

function spriteTimeline(atlas: SpriteAtlasWire, id: string) {
  if (!Object.hasOwn(atlas.clips, id)) throw new Error('Unknown sprite clip: ' + id);
  const clip = atlas.clips[id]!;
  let duration = 0;
  const ends = clip.frames.map((step) => (duration += step.duration));
  const offsets = clip.events.map((event) => event.offset);
  const loop = clip.loop === 'loop';
  return { clip, duration, ends, offsets, loop };
}

/** Each advance owns the events in (previous, current], including every seam. */
function spriteClock({ clip, duration, ends, offsets, loop }: ReturnType<typeof spriteTimeline>) {
  let tick = 0;
  let correction = 0;
  let starting = true;

  function sample(target: number, seek: boolean) {
    if (!Number.isFinite(target) || target > Number.MAX_SAFE_INTEGER)
      throw new RangeError('Sprite tick overflow');
    const previous = starting ? -1 : tick;
    starting = false;
    const loops = loop ? Math.floor(target / duration) : 0;
    tick = loop ? target % duration : Math.min(target, duration);
    const stopped = tick === duration;
    const index = stopped ? ends.length - 1 : after(ends, tick);
    const frame = clip.frames[index]!.frame;
    return {
      tick,
      stopped,
      frame,
      events: crossed(clip.events, offsets, seek ? tick : previous, seek ? 0 : loops, tick),
    };
  }

  return {
    seek(toTick: number) {
      const result = sample(nonnegative(toTick), true);
      correction = 0;
      return result;
    },
    advance(seconds: number, speed = 1) {
      const delta = nonnegative(seconds) * nonnegative(speed) * clip.ticksPerSecond;
      if (!delta || tick === duration) return sample(tick, false);
      // Carry addition error across steps, including a change of speed.
      const increment = delta - correction;
      const target = tick + increment;
      const error = target - tick - increment;
      const result = sample(target, false);
      // A rounded seam already emitted tick zero. Never step back across it.
      correction = Math.min(tick, error);
      return result;
    },
  };
}

function spritePose(atlas: AshfoxSpriteAtlas, id: string) {
  const f = atlas.doc.sprites[id]!;
  const point = (x: number, y: number) => atlas.sourceToWorld(id, { x, y })!;
  const sockets = new Map(Object.entries(f.sockets).map(([key, p]) => [key, point(p.x, p.y)]));
  const hitboxes = f.hitboxes.map(({ kind, x, y, w, h }) => ({
    kind,
    bounds: new THREE.Box2(point(x, y + h), point(x + w, y)),
  }));
  const rect = f.trim;
  const data = new Float32Array(8);
  if (rect) {
    const { x, y, w, h } = rect;
    data.set(atlas.frameUv(id)!);
    point(x, y + h).toArray(data, 4);
    point(x + w, y).toArray(data, 6);
  }
  return { data, sockets, hitboxes };
}

export function createSpriteBatch(atlas: AshfoxSpriteAtlas, capacity: number): AshfoxSpriteBatch {
  if (!Number.isSafeInteger(capacity) || capacity < 1)
    throw new RangeError('Invalid sprite capacity');
  const geometry = new THREE.PlaneGeometry();
  const frames = new THREE.InstancedInterleavedBuffer(new Float32Array(capacity * 8), 8).setUsage(
    THREE.DynamicDrawUsage,
  );
  geometry.setAttribute('frameUv', new THREE.InterleavedBufferAttribute(frames, 4, 0));
  geometry.setAttribute('frameBounds', new THREE.InterleavedBufferAttribute(frames, 4, 4));
  const material = new THREE.ShaderMaterial({
    transparent: true,
    depthWrite: false,
    toneMapped: false,
    uniforms: { atlasMap: { value: atlas.texture } },
    vertexShader: `
 attribute vec4 frameUv;
 attribute vec4 frameBounds;
 varying vec2 spriteUv;
 void main(){
   spriteUv=mix(frameUv.xy,frameUv.zw,uv);
   vec2 p=mix(frameBounds.xy,frameBounds.zw,uv);
   gl_Position=projectionMatrix*modelViewMatrix*instanceMatrix*vec4(p,0.,1.);
 }`,
    fragmentShader: `
 uniform sampler2D atlasMap;
 varying vec2 spriteUv;
 void main(){
   gl_FragColor=texture2D(atlasMap,spriteUv);
   #include <colorspace_fragment>
 }`,
  });
  const mesh = new THREE.InstancedMesh(geometry, material, capacity);
  // The source pivot can lie outside the unit plane used by Three's bounds.
  mesh.frustumCulled = false;
  const timelines = new Map<string, ReturnType<typeof spriteTimeline>>();
  const poses = new Map<string, ReturnType<typeof spritePose>>();
  const slots = new Map<number, ReturnType<typeof spriteClock>>();
  const shown: (string | undefined)[] = [];
  mesh.count = 0;
  const pending = new Set<number>();
  frames.onUpload(() => {
    pending.clear();
    frames.clearUpdateRanges();
  });
  const blank = new Float32Array(8);
  function write(slot: number, id?: string, data = blank) {
    if (shown[slot] === id) return;
    shown[slot] = id;
    mesh.count = Math.max(mesh.count, slot + 1);
    while (mesh.count && shown[mesh.count - 1] === undefined) mesh.count--;

    frames.array.set(data, slot * 8);
    if (pending.has(slot)) return;
    pending.add(slot);
    frames.addUpdateRange(slot * 8, 8);
    frames.needsUpdate = true;
  }
  let disposed = false;
  function player(slot: number) {
    const clock = slots.get(slot);
    if (!clock) throw new Error('Inactive sprite slot');
    return clock;
  }
  function show(slot: number, sample: Omit<AshfoxSpriteSample, 'sockets' | 'hitboxes'>) {
    const id = sample.frame;
    let pose = poses.get(id);
    if (!pose) {
      pose = spritePose(atlas, id);
      poses.set(id, pose);
    }
    write(slot, atlas.doc.sprites[id]!.trim ? id : undefined, pose.data);
    return { ...sample, sockets: pose.sockets, hitboxes: pose.hitboxes };
  }
  return {
    mesh,
    play(slot, id) {
      if (disposed || !Number.isInteger(slot) || slot < 0 || slot >= capacity)
        throw new RangeError('Unavailable sprite slot');
      let timeline = timelines.get(id);
      if (!timeline) {
        timeline = spriteTimeline(atlas.doc, id);
        timelines.set(id, timeline);
      }
      const clock = spriteClock(timeline);
      slots.set(slot, clock);
      return show(slot, clock.advance(0));
    },
    advance(slot, seconds, speed) {
      return show(slot, player(slot).advance(seconds, speed));
    },
    seek(slot, tick) {
      return show(slot, player(slot).seek(tick));
    },
    stop(slot) {
      if (!slots.delete(slot)) return;
      write(slot);
    },
    dispose() {
      disposed = true;
      mesh.removeFromParent();
      mesh.dispose();
      geometry.dispose();
      material.dispose();
      slots.clear();
      poses.clear();
      timelines.clear();
      pending.clear();
      shown.length = 0;
    },
  };
}
