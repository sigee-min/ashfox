import * as THREE from 'three';
import type {
  AshfoxSpriteAtlas,
  AshfoxSpriteBatch,
  AshfoxSpriteSample,
  AshfoxSpriteControl,
  AshfoxSpritePlacement,
  AshfoxSpriteScreen,
} from './spriteTypes';
import {
  resolveSpriteLayout,
  resolveSpriteInput,
  spriteBindings,
  spriteGauge,
  type SpriteAtlasClip,
  type SpriteAtlasWire,
  type SpriteAtlasFrame,
  type SpriteInput,
  type SpriteRect,
  type SpriteState,
} from '../../spec/spriteAtlas';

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

  let previous = -1,
    loops = 0;
  let frame = clip.frames[0]!.frame;
  function sample(target: number, seek: boolean) {
    if (!Number.isFinite(target) || target > Number.MAX_SAFE_INTEGER)
      throw new RangeError('Sprite tick overflow');
    previous = starting ? -1 : tick;
    starting = false;
    loops = loop ? Math.floor(target / duration) : 0;
    tick = loop ? target % duration : Math.min(target, duration);
    const stopped = tick === duration;
    const index = stopped ? ends.length - 1 : after(ends, tick);
    frame = clip.frames[index]!.frame;
    if (seek) {
      previous = tick;
      loops = 0;
    }
  }

  return {
    get starting() {
      return starting;
    },
    get frame() {
      return frame;
    },
    get stopped() {
      return tick === duration;
    },
    get remaining() {
      return (duration - tick) / clip.ticksPerSecond;
    },
    get hasEvents() {
      return offsets.length > 0 && (loops > 0 || after(offsets, previous) !== after(offsets, tick));
    },
    events() {
      return crossed(clip.events, offsets, previous, loops, tick);
    },
    snapshot() {
      return { tick, stopped: this.stopped, frame, events: this.events() };
    },
    seek(toTick: number) {
      sample(nonnegative(toTick), true);
      correction = 0;
    },
    advance(seconds: number, speed = 1) {
      const delta = nonnegative(seconds) * nonnegative(speed) * clip.ticksPerSecond;
      if (!delta || tick === duration) return sample(tick, false);
      // Carry addition error across steps, including a change of speed.
      const increment = delta - correction;
      const target = tick + increment;
      const error = target - tick - increment;
      sample(target, false);
      // A rounded seam already emitted tick zero. Never step back across it.
      correction = Math.min(tick, error);
    },
  };
}

function spriteClocks(doc: SpriteAtlasWire) {
  const timelines = new Map<string, ReturnType<typeof spriteTimeline>>();
  return (id: string) => {
    let timeline = timelines.get(id);
    if (!timeline) {
      timeline = spriteTimeline(doc, id);
      timelines.set(id, timeline);
    }
    return spriteClock(timeline);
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
  const clockFor = spriteClocks(atlas.doc);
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
      const clock = clockFor(id);
      slots.set(slot, clock);
      clock.advance(0);
      return show(slot, clock.snapshot());
    },
    advance(slot, seconds, speed) {
      const clock = player(slot);
      clock.advance(seconds, speed);
      return show(slot, clock.snapshot());
    },
    seek(slot, tick) {
      const clock = player(slot);
      clock.seek(tick);
      return show(slot, clock.snapshot());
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

      pending.clear();
      shown.length = 0;
    },
  };
}

// Base, value, selected, checked, focused and one transient action.
const spriteLayers = 6;
const spriteStride = 24;
function screenSurface(atlas: AshfoxSpriteAtlas, capacity: number) {
  const geometry = new THREE.InstancedBufferGeometry();
  const quad = new THREE.PlaneGeometry();
  geometry.setIndex(quad.index);
  geometry.setAttribute('position', quad.getAttribute('position'));
  geometry.setAttribute('uv', quad.getAttribute('uv'));
  const buffer = new THREE.InstancedInterleavedBuffer(
    new Float32Array(capacity * spriteLayers * spriteStride),
    spriteStride,
  ).setUsage(THREE.DynamicDrawUsage);
  for (const [i, name] of [
    'bounds',
    'origin',
    'middle',
    'sourceBand',
    'crop',
    'offsetTile',
  ].entries())
    geometry.setAttribute(name, new THREE.InterleavedBufferAttribute(buffer, 4, i * 4));
  const viewport = new THREE.Vector4();
  const material = new THREE.ShaderMaterial({
    uniforms: {
      atlasMap: { value: atlas.texture },
      viewport: { value: viewport },
    },
    transparent: true,
    premultipliedAlpha: true,
    depthTest: false,
    depthWrite: false,
    toneMapped: false,
    vertexShader: `
    uniform vec4 viewport;
    attribute vec4 bounds, origin, middle, sourceBand, crop, offsetTile;
    flat varying vec4 base, band, src, trimRect, tile;
    void main(){
      vec2 p=mix(bounds.xy,bounds.zw,vec2(uv.x,1.-uv.y));
      gl_Position=vec4((p/viewport.zw*2.-1.)*vec2(1.,-1.),0.,1.);
      base=origin;
      band=middle;
      src=sourceBand;
      trimRect=crop;
      tile=offsetTile;
    }`,
    fragmentShader: `
    uniform vec4 viewport;
    uniform sampler2D atlasMap;
    flat varying vec4 base, band, src, trimRect, tile;
    // The middle patch defines all nine spans. Sample the logical pixel
    // centre once across its entire device block, even on an odd stretch.
    float cell(float p,float start,float span,float at,float size,float period){
      if(p<start) return floor(p);
      if(p>=start+span) return at+size+floor(p-start-span);
      return at+floor(mod(p-start,period)*size/period);
    }
    void main(){
      vec2 p=gl_FragCoord.xy-viewport.xy;
      p.y=viewport.w-p.y;
      p=floor((p-base.xy)/base.z)+.5;
      vec2 q=vec2(cell(p.x,band.x,band.z,src.x,src.z,tile.z),
                  cell(p.y,band.y,band.w,src.y,src.w,tile.w))-trimRect.xy;
      if(any(lessThan(q,vec2(0.)))||any(greaterThanEqual(q,trimRect.zw))) discard;
      ivec2 texel=ivec2(tile.xy+q);
      texel.y=textureSize(atlasMap,0).y-1-texel.y;
      gl_FragColor=texelFetch(atlasMap,texel,0);
      #include <colorspace_fragment>
      #include <premultiplied_alpha_fragment>
    }`,
  });
  const mesh = new THREE.Mesh(geometry, material);
  mesh.frustumCulled = false;
  mesh.onBeforeRender = (renderer) => {
    renderer.getCurrentViewport(viewport);
  };
  geometry.instanceCount = 0;
  const shown: (string | undefined)[] = [];
  const ranges = Array.from({ length: capacity * spriteLayers }, (_, i) => ({
    start: i * spriteStride,
    count: 0,
    epoch: -1,
  }));
  let epoch = 0;
  buffer.onUpload(() => {
    epoch++;
    buffer.clearUpdateRanges();
  });
  function write(i: number, id?: string, layout?: ReturnType<typeof screenLayout>, force = false) {
    const frame = id ? atlas.doc.sprites[id] : undefined;
    if (!frame?.packed) id = undefined;
    if (shown[i] === id && (!id || !force)) return;
    shown[i] = id;
    geometry.instanceCount = Math.max(geometry.instanceCount, i + 1);
    while (geometry.instanceCount && !shown[geometry.instanceCount - 1]) geometry.instanceCount--;
    const range = ranges[i]!,
      n = range.start;
    const data = buffer.array;
    if (layout && frame?.packed && frame.trim) {
      data.set(layout.data, n);
      const { x, y, w, h } = frame.trim;
      data[n + 16] = x;
      data[n + 17] = y;
      data[n + 18] = w;
      data[n + 19] = h;
      data[n + 20] = frame.packed.x;
      data[n + 21] = frame.packed.y;
    } else data.fill(0, n, n + 4);
    if (range.epoch === epoch) return;
    range.epoch = epoch;
    range.count = spriteStride;
    buffer.updateRanges.push(range);
    buffer.needsUpdate = true;
  }
  return { mesh, write };
}

function screenLayout(frame: SpriteAtlasFrame, box: AshfoxSpritePlacement) {
  const { x, y, w, h, scale = 1, clip = box } = box;
  if (
    ![x, y, w, h, scale, clip.x, clip.y, clip.w, clip.h].every(Number.isSafeInteger) ||
    Math.min(w, h, scale) < 1 ||
    Math.min(clip.w, clip.h) < 0
  )
    throw new RangeError('Invalid screen rectangle');
  const s = frame.nineSlice;
  const layout = s ? resolveSpriteLayout(frame, w, h, scale) : undefined;
  const center = layout?.patches.find((p) => p.source.x === s!.left && p.source.y === s!.top);
  const source = center?.source ?? {
    x: 0,
    y: 0,
    w: frame.width,
    h: frame.height,
  };
  const target = center?.target ?? { x: 0, y: 0, w: w * scale, h: h * scale };
  const tile = center?.tile ?? target;
  const left = Math.max(x, clip.x) * scale,
    top = Math.max(y, clip.y) * scale;
  const right = Math.max(left, Math.min(x + w, clip.x + clip.w) * scale);
  const bottom = Math.max(top, Math.min(y + h, clip.y + clip.h) * scale);
  const data = new Float32Array([
    left,
    top,
    right,
    bottom,
    x * scale,
    y * scale,
    scale,
    0,
    target.x / scale,
    target.y / scale,
    target.w / scale,
    target.h / scale,
    source.x,
    source.y,
    source.w,
    source.h,
    0,
    0,
    0,
    0,
    0,
    0,
    tile.w / scale,
    tile.h / scale,
  ]);
  const absolute = (r: SpriteRect) => ({
    x: x * scale + r.x,
    y: y * scale + r.y,
    w: r.w,
    h: r.h,
  });
  const content = absolute(layout?.content ?? target);
  const hitBox = (layout ?? frame).hitboxes.find((b) => b.kind === 'hit');
  const horizontal = (v: number) => Math.round((v * w) / frame.width) * scale;
  const vertical = (v: number) => Math.round((v * h) / frame.height) * scale;
  let hit = { x: x * scale, y: y * scale, w: w * scale, h: h * scale };
  if (hitBox) {
    hit = absolute(
      layout
        ? hitBox
        : {
            x: horizontal(hitBox.x),
            y: vertical(hitBox.y),
            w: horizontal(hitBox.x + hitBox.w) - horizontal(hitBox.x),
            h: vertical(hitBox.y + hitBox.h) - vertical(hitBox.y),
          },
    );
  }
  return {
    data,
    content,
    hit: (px: number, py: number) =>
      px >= left &&
      px < right &&
      py >= top &&
      py < bottom &&
      px >= hit.x &&
      px < hit.x + hit.w &&
      py >= hit.y &&
      py < hit.y + hit.h,
  };
}

type ScreenTrack = {
  state: SpriteState;
  clock: ReturnType<typeof spriteClock>;
  next?: ReturnType<typeof spriteClock>;
  transient: boolean;
};
type SpriteScreenResources = {
  write: ReturnType<typeof screenSurface>['write'];
  active: Map<(seconds: number) => void, number>;
  frame: number;
  clock: ReturnType<typeof spriteClocks>;
};

class ScreenControl implements AshfoxSpriteControl {
  private revision = 0;
  private readonly tracks: ScreenTrack[] = [];
  private readonly bind: ReturnType<typeof spriteBindings>;
  private readonly source: SpriteAtlasFrame;
  private readonly still?: string;
  private layout: ReturnType<typeof screenLayout>;
  private visible = true;
  private last?: SpriteInput;
  private result?: ReturnType<typeof resolveSpriteInput>;
  onMarker?: AshfoxSpriteControl['onMarker'];
  constructor(
    atlas: AshfoxSpriteAtlas,
    private readonly slot: number,
    id: string,
    box: AshfoxSpritePlacement,
    private screen: SpriteScreenResources | undefined,
  ) {
    const frame = Object.hasOwn(atlas.doc.sprites, id)
      ? atlas.doc.sprites[id]
      : Object.values(atlas.doc.sprites).find((f) => f.sprite === id);
    if (!frame) throw new Error('Unknown screen sprite: ' + id);
    this.source = frame;
    this.layout = screenLayout(frame, box);
    this.bind = spriteBindings(atlas.doc, id);
    this.still = Object.hasOwn(atlas.doc.sprites, id) ? id : undefined;
    this.mount();
  }
  private mount() {
    // Paint the default pose without treating it as a host input.
    const revision = this.revision + 1;
    this.input({});
    if (this.revision === revision) this.last = undefined;
  }
  private paint(force = false) {
    let moving = false;
    for (let i = 0; i < spriteLayers; i++) {
      const t = this.tracks[i];
      if (t && t.state !== 'value' && !t.clock.stopped) moving = true;
      const pose = t?.clock.frame ?? (i === 0 && !this.tracks.length ? this.still : undefined);
      this.screen!.write(
        this.slot * spriteLayers + i,
        this.visible ? pose : undefined,
        this.layout,
        force,
      );
    }
    return moving;
  }
  private refreshPlayback() {
    if (!this.screen) return;
    const moving = this.paint();
    if (this.visible && moving && !this.last?.reducedMotion)
      this.screen.active.set(this.advance, this.screen.frame);
    else this.screen.active.delete(this.advance);
  }
  private step(t: ScreenTrack, seconds: number, revision: number): boolean {
    const remaining = t.clock.remaining;
    t.clock.advance(seconds);
    if (this.onMarker && t.clock.hasEvents)
      for (const e of t.clock.events()) {
        this.onMarker?.(t.state, e.name);
        if (this.revision !== revision) return false;
      }
    if (t.next && t.clock.stopped) {
      t.clock = t.next;
      t.next = undefined;
      return this.step(t, Math.max(0, seconds - remaining), revision);
    }
    return true;
  }
  private advance = (seconds: number) => {
    const revision = ++this.revision;
    let dirty = false;
    for (let i = this.tracks.length - 1; i >= 0; i--) {
      const t = this.tracks[i]!;
      if (t.state === 'value' || t.clock.stopped) continue;
      const before = t.clock.frame;
      if (!this.step(t, seconds, revision)) return;
      if (t.clock.stopped && t.transient) this.tracks.pop();
      if (t.clock.stopped || before !== t.clock.frame) dirty = true;
    }
    if (dirty) this.refreshPlayback();
  };
  private update(input: SpriteInput, edge?: Parameters<typeof resolveSpriteInput>[2]) {
    const resolved = resolveSpriteInput(input, this.result?.captured ?? false, edge);
    const bindings = this.bind(resolved, !this.last);
    const revision = ++this.revision;
    this.result = resolved;
    this.last = input;
    const previous = this.tracks.slice();
    this.tracks.length = 0;
    for (const b of bindings) {
      let t = b.start ? undefined : previous.find((p) => p.state === b.state);
      if (!t) {
        t = {
          state: b.state,
          clock: this.screen!.clock(b.enter ?? b.clip),
          next: b.enter ? this.screen!.clock(b.clip) : undefined,
          transient: b.state === resolved.action,
        };
      }
      if (b.seek !== undefined) {
        t.clock = t.next ?? t.clock;
        t.next = undefined;
        t.clock.seek(b.seek);
      }
      this.tracks.push(t);
    }
    const cue = previous.find((t) => t.transient);
    if (cue && input.enabled && !input.reducedMotion && !resolved.action && !resolved.cut)
      this.tracks.push(cue);
    this.refreshPlayback();
    for (const t of this.tracks) if (t.clock.starting && !this.step(t, 0, revision)) break;
    return resolved;
  }
  get content() {
    return this.layout.content;
  }
  hit(x: number, y: number) {
    return this.visible && this.layout.hit(x, y);
  }
  input(
    {
      enabled = true,
      reducedMotion = false,
      hover = false,
      inside = hover,
      selected = false,
      checked = false,
      focused = false,
      value = 0,
    }: Partial<SpriteInput>,
    edge?: Parameters<typeof resolveSpriteInput>[2],
  ) {
    if (!this.visible) throw new Error('Inactive sprite control');
    if (
      !edge &&
      !this.result?.action &&
      this.last &&
      this.last.enabled === enabled &&
      this.last.reducedMotion === reducedMotion &&
      this.last.hover === hover &&
      this.last.inside === inside &&
      this.last.selected === selected &&
      this.last.checked === checked &&
      this.last.focused === focused &&
      this.last.value === value
    )
      return this.result!;
    return this.update(
      { enabled, reducedMotion, hover, inside, selected, checked, focused, value },
      edge,
    );
  }
  place(next: AshfoxSpritePlacement) {
    if (!this.screen) throw new Error('Removed sprite control');
    this.layout = screenLayout(this.source, next);
    if (!this.visible) {
      this.visible = true;
      this.mount();
      return;
    }
    this.paint(true);
  }
  hide() {
    if (!this.visible) return;
    this.revision++;
    this.visible = false;
    this.tracks.length = 0;
    this.last = undefined;
    this.result = undefined;
    this.refreshPlayback();
  }
  frame(state: SpriteState) {
    return this.tracks.find((t) => t.state === state)?.clock.frame;
  }
  seek(state: SpriteState, tick: number) {
    const t = this.tracks.find((t) => t.state === state);
    if (!t) throw new Error('Inactive sprite state');
    t.clock.seek(tick);
    this.revision++;
    this.refreshPlayback();
  }

  remove() {
    this.hide();
    this.screen = undefined;
    delete this.onMarker;
  }
}

function gaugeWriter(
  atlas: SpriteAtlasWire,
  base: number,
  box: AshfoxSpritePlacement,
  rail: SpriteRect,
  screen: SpriteScreenResources,
) {
  const prior: { frame?: string; pixels?: number; offset?: number }[] = [];
  function prepare(index: number, frame?: string, pixels?: number, offset?: number) {
    const last = prior[index];
    if (last && frame === last.frame && pixels === last.pixels && offset === last.offset) return;
    if (!frame || pixels === 0) return { frame, pixels, offset, layout: undefined };
    const source = atlas.sprites[frame]!;
    const clip = box.clip ?? box;
    const left = box.x + rail.x,
      top = box.y + rail.y;
    const x = Math.max(left, clip.x),
      y = Math.max(top, clip.y);
    const layout = screenLayout(source, {
      x: offset !== undefined ? left + offset : box.x,
      y: offset !== undefined ? top : box.y,
      w: source.width,
      h: source.height,
      scale: box.scale,
      clip:
        pixels === undefined
          ? clip
          : {
              x,
              y,
              w: Math.max(0, Math.min(left + pixels, clip.x + clip.w) - x),
              h: Math.max(0, Math.min(top + rail.h, clip.y + clip.h) - y),
            },
    });
    return { frame, pixels, offset, layout };
  }
  function publish(layers: ReturnType<typeof prepare>[]) {
    layers.forEach((layer, index) => {
      if (!layer) return;
      screen.write(base + index, layer.layout ? layer.frame : undefined, layer.layout, true);
      prior[index] = layer;
    });
  }
  return { prepare, publish };
}

class ScreenGauge {
  private readonly gauge: ReturnType<typeof spriteGauge>;
  private readonly fill: ReturnType<typeof spriteClock>;
  private writer!: ReturnType<typeof gaugeWriter>;
  private motion?: ReturnType<typeof spriteClock>;
  private pulse?: ReturnType<typeof spriteClock>;
  private warningId?: string;
  private losing = false;
  private reduced = false;
  private removed = false;
  live = 0;
  trail = 0;

  constructor(
    private readonly atlas: SpriteAtlasWire,
    private readonly base: number,
    id: string,
    box: AshfoxSpritePlacement,
    private readonly screen: SpriteScreenResources,
  ) {
    this.gauge = spriteGauge(atlas, id);
    this.fill = screen.clock(this.gauge.value.clip);
    this.place(box);
  }

  private paint({ prepare, publish } = this.writer) {
    const { rail, empty, trail } = this.gauge;
    publish([
      prepare(0, empty),
      prepare(1, this.trail > this.live ? trail : undefined, this.trail),
      prepare(2, this.fill.frame, this.live),
      prepare(3, this.pulse?.frame),
      prepare(
        4,
        !this.losing && this.live < rail.w ? this.motion?.frame : undefined,
        rail.w,
        this.live,
      ),
    ]);
  }

  private refreshPlayback() {
    const { rail, value } = this.gauge;
    const counts = this.gauge.sample(this.losing ? this.motion?.frame : undefined);
    this.live = counts.live;
    this.trail = counts.trail;
    this.fill.seek((this.live / rail.w) * value.end);
    this.paint();
    if (!this.reduced && (this.motion || this.pulse))
      this.screen.active.set(this.advance, this.screen.frame);
    else this.screen.active.delete(this.advance);
  }

  private advance = (seconds: number) => {
    const before = this.motion?.frame,
      pulse = this.pulse?.frame;
    this.motion?.advance(seconds);
    this.pulse?.advance(seconds);
    if (this.motion?.stopped) this.motion = undefined;
    if (before !== this.motion?.frame || pulse !== this.pulse?.frame) this.refreshPlayback();
  };

  place(box: AshfoxSpritePlacement) {
    const f = this.atlas.sprites[this.gauge.empty]!;
    if (this.removed || box.w !== f.width || box.h !== f.height)
      throw new RangeError('Invalid gauge placement');
    const writer = gaugeWriter(this.atlas, this.base, box, this.gauge.rail, this.screen);
    this.paint(writer);
    this.writer = writer;
  }

  update(current: number, maximum: number, warning = false, reducedMotion = false) {
    if (this.removed) throw new Error('Removed sprite gauge');
    const cue = this.gauge.update(current, maximum, reducedMotion);
    this.reduced = reducedMotion;
    if (reducedMotion) this.motion = undefined;
    if (cue) {
      this.losing = cue === this.gauge.loss;
      this.motion = this.screen.clock(cue);
    }
    if (!warning) this.pulse = undefined;
    else {
      this.warningId ??= this.gauge.warning();
      this.pulse ??= this.screen.clock(this.warningId);
      if (reducedMotion) this.pulse.seek(0);
    }
    this.refreshPlayback();
  }
  remove() {
    this.removed = true;
    this.screen.active.delete(this.advance);
    for (let i = 0; i < spriteLayers; i++) this.screen.write(this.base + i);
  }
}

export function createSpriteScreen(atlas: AshfoxSpriteAtlas, capacity: number): AshfoxSpriteScreen {
  if (!Number.isSafeInteger(capacity) || capacity < 1)
    throw new RangeError('Invalid screen capacity');
  const { mesh, write } = screenSurface(atlas, capacity);
  const active = new Map<(seconds: number) => void, number>();
  const slots = new Map<number, { remove(): void }>();
  const resources = { write, active, clock: spriteClocks(atlas.doc), frame: 0 };
  let disposed = false;
  function remove(slot: number) {
    slots.get(slot)?.remove();
    slots.delete(slot);
  }
  function reserve(slot: number) {
    if (disposed || !Number.isInteger(slot) || slot < 0 || slot >= capacity)
      throw new RangeError('Unavailable screen slot');
    remove(slot);
  }
  return {
    mesh,
    gauge(slot, id, box) {
      reserve(slot);
      const entry = new ScreenGauge(atlas.doc, slot * spriteLayers, id, box, resources);
      slots.set(slot, entry);
      return entry;
    },
    put(slot, id, box) {
      reserve(slot);
      const entry = new ScreenControl(atlas, slot, id, box, resources);
      slots.set(slot, entry);
      return entry;
    },
    advance(seconds, speed = 1) {
      const delta = nonnegative(seconds) * nonnegative(speed);
      if (!delta || !active.size) return;
      // Map iteration can visit controls added by a marker during this very advance.
      const frame = ++resources.frame;
      active.forEach((scheduled, advance) => {
        if (scheduled < frame) advance(delta);
      });
    },
    remove,
    dispose() {
      disposed = true;
      for (const slot of slots.keys()) remove(slot);
      mesh.removeFromParent();
      mesh.geometry.dispose();
      mesh.material.dispose();
    },
  };
}
