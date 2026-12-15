import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { decodePngBytesRgba } from '@ashfox/engine-core';

/* Shared CLI render + frame metrics for the #345 catalog tree capture units. */

import type { TreeSpeciesId } from '../../../../../packages/engine-core/src/compiler/world/treeCatalog';
import { treeSource } from '../../../../../packages/engine-core/tests/support/stamps';

export const writeTree = (temp: string, id: TreeSpeciesId) => {
  const file = path.join(temp, id + '.ashfox');
  fs.writeFileSync(file, treeSource(id));
  return file;
};

export const writeGrove = (temp: string, alpine: boolean) => {
  const species: TreeSpeciesId[] = alpine
    ? ['norway_spruce']
    : ['blossom_maple', 'english_oak', 'norway_spruce'];
  const name = alpine ? 'ridgeline' : 'grove';
  const file = path.join(temp, name + '.ashfox');
  for (const id of species) writeTree(temp, id);
  fs.writeFileSync(
    file,
    `ashfox 1
 world ${name} {
 ${species.map((id) => `import "./${id}.ashfox" as ${id};`).join('\n')}
 terrain { size = 128u; chunk_size = 64u; seed = 26; edge = landlocked; sea_level = 0; hydrology { rivers = 0; lakes = false; } }
 look { preset = sunlit_voxel; sun_elevation = 42deg; sun_azimuth = 220deg; }
 region hill { landform = continent; at = (0,0); radius = 92; elevation = 14; climate = temperate; blend = 12; ruggedness = 0.04; }
 ${alpine ? 'region ridge { landform = ridged_spire; at = (-12,-20); radius = 46; elevation = 46; climate = tundra; blend = 20; ruggedness = 0.15; }' : ''}
 ${species.map((id) => `scatter stand_${id} { asset = ${id}; biome = any; density = ${alpine ? 1 : 0.32}; min_spacing = 8; avoid = [settlements, roads, water]; }`).join('\n')}
 preview canopy { camera = perspective; position = ${alpine ? '(-16, 40, -36)' : '(-12, 24, 19)'}; target = ${alpine ? '(0, 35, 0)' : '(-24, 36, 38)'}; width = 960; height = 600; }
 }`,
  );
  return file;
};

const cli = path.join(__dirname, '../../../dist/ashfox.cjs');
const RENDER_TIMEOUT_MS = 120_000;

/** Renders through the real CLI (`ashfox render ...`) from `cwd`, resolving the PNG bytes. */
export const renderPng = (cwd: string, args: readonly string[]): Promise<Buffer> =>
  new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [cli, 'render', ...args], {
      cwd,
      env: { ...process.env, ASHFOX_RENDER_TRACE: '1' },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    const out: Buffer[] = [];
    const err: Buffer[] = [];
    child.stdout.on('data', (chunk: Buffer) => out.push(chunk));
    child.stderr.on('data', (chunk: Buffer) => err.push(chunk));
    child.on('error', reject);
    const timer = setTimeout(() => child.kill('SIGKILL'), RENDER_TIMEOUT_MS);
    child.on('close', (status) => {
      clearTimeout(timer);
      const stderr = Buffer.concat(err).toString();
      if (status !== 0) reject(new Error(`render ${args.join(' ')} exited ${status}: ${stderr}`));
      else resolve(Buffer.concat(out));
    });
  });

type PixelClass = 'sky' | 'green' | 'teal' | 'blossom' | 'autumn';

/** Coarse hue classes: sky blue, broadleaf green, conifer teal, blossom pink, autumn red. */
const classify = (r: number, g: number, b: number): PixelClass | null => {
  if (Math.max(r, g, b) - Math.min(r, g, b) < 30) return null;
  if (b > r + 30 && b > g + 10 && b >= 150) return 'sky';
  if (g > r * 1.3 && g >= b * 1.25) return 'green';
  if (g > r * 1.3 && b > r * 1.2) return 'teal';
  if (r > 170 && b > 140 && g < r - 25) return 'blossom';
  if (r > 140 && r > g * 1.4 && r > b * 1.6) return 'autumn';
  return null;
};

export interface FrameStats {
  readonly counts: Readonly<Record<PixelClass, number>>;
  /** Rows and columns spanned by foliage (rows/columns holding at least 6 foliage pixels). */
  readonly foliageRows: number;
  readonly foliageCols: number;
  readonly skyTopThird: number;
}

const span = (hist: readonly number[]): number => {
  const hits = hist.flatMap((v, i) => (v >= 6 ? [i] : []));
  return hits.length > 0 ? hits[hits.length - 1]! - hits[0]! + 1 : 0;
};

/** Hue class counts, foliage extent and top-third sky of a rendered frame. */
export const frameStats = (bytes: Buffer): FrameStats => {
  const image = decodePngBytesRgba(bytes);
  assert.ok(image, 'rendered PNG must decode to RGBA');
  const { rgba, width, height } = image;
  const counts: Record<PixelClass, number> = { sky: 0, green: 0, teal: 0, blossom: 0, autumn: 0 };
  const rows = new Array<number>(height).fill(0);
  const cols = new Array<number>(width).fill(0);
  let skyTopThird = 0;
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const i = (y * width + x) * 4;
      const c = classify(rgba[i]!, rgba[i + 1]!, rgba[i + 2]!);
      if (!c) continue;
      counts[c] += 1;
      if (c === 'sky' && y < height / 3) skyTopThird += 1;
      if (c === 'green' || c === 'teal') {
        rows[y] += 1;
        cols[x] += 1;
      }
    }
  }
  return { counts, foliageRows: span(rows), foliageCols: span(cols), skyTopThird };
};

export const foliage = (s: FrameStats): number => s.counts.green + s.counts.teal;
