import * as fs from 'node:fs';
import * as path from 'node:path';
import {
  createCanonicalRaster,
  encodeCanonicalPng,
  readSpriteRamp,
  relativeLuminance,
  weightedSrgbLuminance,
  SPRITE_CANVAS_MAX,
  type SpriteProduct,
} from '@ashfox/engine-core/exports/nonWorld';
import { BuildFailure } from '../bundle/contract';
import { assertSpriteQuality } from '../bundle/delivery/sprite';
import { compileGamePack } from '../packs/game/compile';
import { SPRITE_ATLAS_EDGE } from '../packs/game/spriteAtlas';
import { digest, json } from '../shared/digest';
import { contained } from './paths';

interface Job {
  id: string;
  clip: string;
  durationSeconds: number;
  revision: string;
  closure: string;
  width: number;
  height: number;
  pivot: { x: number; y: number };
  scale: number;
  azimuth: number;
  elevation: number;
  ticks: number[];
  ticksPerSecond: number;
  directions: number;
  outline: boolean;
  ramp: string[];
}
type Frame = SpriteProduct['frames'][number];
interface Samples {
  frames: (Pick<Frame, 'sockets' | 'hitboxes'> & { rgba: string })[];
  cues: readonly { name: string; phase: number; edge: string }[];
  loop: boolean;
}
function invalid(detail: string): never {
  throw new BuildFailure('bake.arguments', detail, 2);
}
function exactTicks(value: number) {
  const ticks = Math.round(value);
  if (!Number.isSafeInteger(ticks) || Math.abs(value - ticks) > 1e-6)
    invalid('Choose a tick rate that represents all clip and event times');
  return ticks;
}
function validate(job: Job) {
  const {
    width,
    height,
    directions,
    ticks,
    ticksPerSecond,
    ramp,
    scale,
    azimuth,
    elevation,
    pivot,
  } = job;
  if (
    ![4, 8].includes(directions) ||
    ![width, height, ticksPerSecond].every((n) => Number.isSafeInteger(n) && n > 0)
  )
    invalid('Expected four or eight directions and positive integer canvas and tick rate');
  if (
    ![azimuth, elevation, scale, pivot.x, pivot.y].every(Number.isFinite) ||
    scale <= 0 ||
    Math.abs(elevation) >= 90 ||
    pivot.x < 0 ||
    pivot.y < 0 ||
    pivot.x > width ||
    pivot.y > height
  )
    invalid('Invalid camera, scale or ground anchor');
  const count = ticks.length * directions;
  if (
    Math.max(width, height) > SPRITE_CANVAS_MAX ||
    count > 1024 ||
    width * height * count > SPRITE_ATLAS_EDGE ** 2
  )
    invalid('Sprite sample or pixel budget exceeded');
  const duration = exactTicks(job.durationSeconds * ticksPerSecond);
  if (
    ticks[0] !== 0 ||
    ticks.some((v, i) => !Number.isSafeInteger(v) || v <= (ticks[i - 1] ?? -1) || v >= duration)
  )
    invalid('Ticks must increase from zero and precede the clip end');
  readSpriteRamp(job.id, ramp, '/palette');
  return duration;
}

// WebGL gives bottom-up rows. Index only surviving fragments, then outline their four neighbours.
function paint(source: string, job: Job, palette: number[]) {
  const { width, height, outline } = job;
  const bytes = Buffer.from(source, 'base64');
  const pixels = new Uint8Array(width * height * 4);
  if (bytes.length !== pixels.length) invalid('Incomplete capture');
  const view = new DataView(pixels.buffer);
  for (let i = 0; i < width * height; i++) {
    const j = 4 * ((height - 1 - Math.floor(i / width)) * width + (i % width));
    if (bytes[j + 3]! < 128) continue;
    const light = weightedSrgbLuminance(bytes[j]! / 256, bytes[j + 1]! / 256, bytes[j + 2]! / 256);
    const first = outline ? 1 : 0;
    view.setUint32(i * 4, palette[first + Math.floor(light * (palette.length - first))]!);
  }
  if (outline)
    for (let i = 0; i < width * height; i++) {
      if (view.getUint32(i * 4) === 0 || view.getUint32(i * 4) === palette[0]) continue;
      if (i % width === 0 || i % width === width - 1 || i < width || i >= width * (height - 1))
        invalid('Clipped outline');
      for (const j of [i - 1, i + 1, i - width, i + width])
        if (!view.getUint32(j * 4)) view.setUint32(j * 4, palette[0]!);
    }
  const raster = createCanonicalRaster(width, height, pixels);
  assertSpriteQuality(job.id, {
    raster,
    palette,
    deliberate: () => false,
    profile: 'item',
    separation: Math.min(
      ...job.ramp.slice(1).map((c, i) => relativeLuminance(c) - relativeLuminance(job.ramp[i]!)),
    ),
  });
  return encodeCanonicalPng(raster);
}

function book(job: Job, samples: Samples, duration: number) {
  const { id, clip, width, height, pivot, directions, ticksPerSecond, ticks } = job;
  const palette = job.ramp.map((c) => Number.parseInt(c.slice(1) + 'ff', 16));
  const frames: Frame[] = [];
  const events = samples.cues.map(({ phase, name, edge }) => ({
    name: edge === 'point' ? name : name + '.' + edge,
    offset: exactTicks(phase * duration),
  }));
  if (samples.frames.length !== directions * ticks.length) invalid('Incomplete sample set');
  const clips = Object.fromEntries(
    Array.from({ length: directions }, (_, d) => {
      const key = clip + '.' + d;
      const holds = ticks.map((tick, i) => {
        const { rgba, ...geometry } = samples.frames[d * ticks.length + i]!;
        const frame = key + '.' + tick;
        frames.push({
          id: frame,
          sprite: id,
          width,
          height,
          pivot,
          ...geometry,
          png: paint(rgba, job, palette),
        });
        return { frame, duration: (ticks[i + 1] ?? duration) - tick };
      });
      return [
        key,
        {
          sprite: id,
          frames: holds,
          ticksPerSecond,
          events,
          loop: samples.loop ? ('loop' as const) : ('once' as const),
        },
      ];
    }),
  );
  return { id, receipt: { width, height }, frames, clips };
}

async function pack(baked: ReturnType<typeof book>, native: SpriteProduct[], scale: number) {
  return compileGamePack(
    {
      name: 'sprites',
      format: 'game_assets',
      directory: 'sprites',
      archive: false,
      audio: 'wav',
      unitsPerMeter: 1,
      pixelsPerUnit: scale * 16,
      spriteFilter: 'nearest',
      assets: [],
    },
    [],
    [],
    undefined,
    { sprites: [baked, ...native] },
  );
}

export async function bakeModelSprites(
  job: Job,
  native: SpriteProduct[],
  output: string,
  signal: AbortSignal,
  capture: () => Promise<Samples>,
) {
  const duration = validate(job);
  for (const sprite of native) assertSpriteQuality(sprite.id, sprite);

  const target = path.resolve(output);
  if (fs.lstatSync(target, { throwIfNoEntry: false })) invalid('Output must be a new directory');
  signal.throwIfAborted();
  const samples = await capture();
  signal.throwIfAborted();
  const files = await pack(book(job, samples, duration), native, job.scale);
  const buildKey = digest(
    json({
      job,
      native: native.map((s) => s.receipt.buildKey),
      artifacts: files.map((f) => digest(f.bytes)),
    }),
  );
  await new Promise((resolve) => setImmediate(resolve));
  signal.throwIfAborted();
  const stage = fs.mkdtempSync(target + '.');
  try {
    for (const file of files) {
      const dest = contained(stage, file.path);
      fs.mkdirSync(path.dirname(dest), { recursive: true });
      fs.writeFileSync(dest, file.bytes, { flag: 'wx' });
    }
    await new Promise((resolve) => setImmediate(resolve));
    signal.throwIfAborted();
    fs.renameSync(stage, target);
  } finally {
    fs.rmSync(stage, { recursive: true, force: true });
  }
  return buildKey;
}
