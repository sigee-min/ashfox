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
  const importPath = (id: TreeSpeciesId): string =>
    id === 'urban_street_tree' ? 'std/asset/street/urban_street_tree' : `std/asset/tree/${id}`;
  fs.writeFileSync(
    file,
    `ashfox 1
 world ${name} {
 ${species.map((id) => `import "${importPath(id)}" as ${id};`).join('\n')}
 terrain { size = 128u; chunk_size = 64u; seed = 26; edge = landlocked; sea_level = 0; hydrology { rivers = 0; lakes = false; } }
 look { preset = sunlit_voxel; sun_elevation = 42deg; sun_azimuth = 220deg; }
 region hill { landform = continent; at = (0,0); radius = 92; elevation = 14; climate = temperate; blend = 12; ruggedness = 0.04; }
 ${alpine ? 'region ridge { landform = ridged_spire; at = (-12,-20); radius = 46; elevation = 46; climate = tundra; blend = 20; ruggedness = 0.15; }' : ''}
 ${species.map((id) => `scatter stand_${id} { asset = ${id}; biome = any; density = ${alpine ? 1 : 0.32}; min_spacing = 8; avoid = [settlements, roads, water]; }`).join('\n')}
 preview canopy { camera = perspective; at = ${alpine ? '(-16, 40, -36)' : '(-7, 29, 15)'}; target = ${alpine ? '(0, 35, 0)' : '(-24, 35, 35)'}; size = (960, 600); }
 }`,
  );
  return file;
};

const cli = path.join(__dirname, '../../../dist/ashfox.cjs');
const RENDER_TIMEOUT_MS = 120_000;

/** Runs `ashfox check --json --no-cache <file>` and returns the parsed JSON result. */
export const checkTreeJson = (
  cwd: string,
  file: string,
): Promise<{
  readonly audit?: {
    readonly passed: boolean;
    readonly hardGates: readonly { readonly id: string; readonly passed: boolean }[];
  };
}> =>
  new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [cli, 'check', '--json', '--no-cache', file], {
      cwd,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    const out: Buffer[] = [];
    const err: Buffer[] = [];
    child.stdout.on('data', (chunk: Buffer) => out.push(chunk));
    child.stderr.on('data', (chunk: Buffer) => err.push(chunk));
    child.on('error', reject);
    child.on('close', () => {
      try {
        const parsed = JSON.parse(Buffer.concat(out).toString());
        resolve(parsed.result ?? parsed);
      } catch (e) {
        reject(
          new Error(
            `check ${file} failed to parse JSON: ${Buffer.concat(err).toString()} (${String(e)})`,
          ),
        );
      }
    });
  });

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
  readonly foliageTopRow: number;
  readonly foliageBottomRow: number;
  readonly skyTopThird: number;
  /** Non-backdrop, non-foliage woody silhouette pixels (trunks, roots, branches, snags). */
  readonly woodPixels: number;
  readonly woodTopRow: number;
  readonly woodBottomRow: number;
  /** Full non-backdrop silhouette vertical & horizontal metrics for taper / attachment checks. */
  readonly silhouetteRows: number;
  readonly silhouetteCols: number;
  readonly lowerTrunkMedianWidth: number;
  readonly upperCrownMaxWidth: number;
  /** Row gap (>0 means floating gap) between lowest foliage row and highest trunk/wood row. */
  readonly trunkToCrownGapRows: number;
}

const spanBounds = (hist: readonly number[], minCount = 6): readonly [number, number] => {
  let lo = -1;
  let hi = -1;
  for (let i = 0; i < hist.length; i += 1) {
    if (hist[i]! >= minCount) {
      if (lo < 0) lo = i;
      hi = i;
    }
  }
  return [lo, hi];
};

const span = (hist: readonly number[], minCount = 6): number => {
  const [lo, hi] = spanBounds(hist, minCount);
  return lo >= 0 ? hi - lo + 1 : 0;
};

/** Hue class counts, foliage/wood geometry and silhouette structure of a rendered frame. */
export const frameStats = (bytes: Buffer): FrameStats => {
  const image = decodePngBytesRgba(bytes);
  assert.ok(image, 'rendered PNG must decode to RGBA');
  const { rgba, width, height } = image;
  // Sample top-left & top-right studio backdrop RGB for foreground separation.
  const bgR = (rgba[0]! + rgba[(width - 1) * 4]!) * 0.5;
  const bgG = (rgba[1]! + rgba[(width - 1) * 4 + 1]!) * 0.5;
  const bgB = (rgba[2]! + rgba[(width - 1) * 4 + 2]!) * 0.5;
  const counts: Record<PixelClass, number> = { sky: 0, green: 0, teal: 0, blossom: 0, autumn: 0 };
  const fRows = new Array<number>(height).fill(0);
  const fCols = new Array<number>(width).fill(0);
  const wRows = new Array<number>(height).fill(0);
  const fgRows = new Array<number>(height).fill(0);
  const fgCols = new Array<number>(width).fill(0);
  const fgRowMinX = new Array<number>(height).fill(width);
  const fgRowMaxX = new Array<number>(height).fill(-1);
  const woodRowMinX = new Array<number>(height).fill(width);
  const woodRowMaxX = new Array<number>(height).fill(-1);
  let skyTopThird = 0;
  let woodPixels = 0;
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const i = (y * width + x) * 4;
      const [r, g, b] = [rgba[i]!, rgba[i + 1]!, rgba[i + 2]!];
      const c = classify(r, g, b);
      if (c) {
        counts[c] += 1;
        if (c === 'sky' && y < height / 3) skyTopThird += 1;
        if (c === 'green' || c === 'teal') {
          fRows[y] += 1;
          fCols[x] += 1;
        }
      }
      const bgDist = Math.abs(r - bgR) + Math.abs(g - bgG) + Math.abs(b - bgB);
      // Exclude neutral light studio floor grey (r≈g≈b > 130) from woody trunk silhouette.
      const chroma = Math.max(r, g, b) - Math.min(r, g, b);
      const isStudioFloor = chroma < 14 && r > 125 && g > 125 && b > 125;
      if (bgDist > 38 && c !== 'sky' && !isStudioFloor) {
        fgRows[y] += 1;
        fgCols[x] += 1;
        if (x < fgRowMinX[y]!) fgRowMinX[y] = x;
        if (x > fgRowMaxX[y]!) fgRowMaxX[y] = x;
        const isFoliage = c === 'green' || c === 'teal' || c === 'blossom' || c === 'autumn';
        if (!isFoliage && r + g + b < 480) {
          woodPixels += 1;
          wRows[y] += 1;
          if (x < woodRowMinX[y]!) woodRowMinX[y] = x;
          if (x > woodRowMaxX[y]!) woodRowMaxX[y] = x;
        }
      }
    }
  }
  const [fTop, fBot] = spanBounds(fRows, 6);
  const [wTop, wBot] = spanBounds(wRows, 3);
  const [sTop, sBot] = spanBounds(fgRows, 4);
  const sHeight = sTop >= 0 ? sBot - sTop + 1 : 0;
  const lowerWidths: number[] = [];
  let upperCrownMaxWidth = 0;
  if (sHeight > 10) {
    const upperEnd = sTop + Math.floor(sHeight * 0.65);
    const lowerStart = sTop + Math.floor(sHeight * 0.72);
    const lowerEnd = sTop + Math.floor(sHeight * 0.92);
    for (let y = sTop; y <= upperEnd; y += 1) {
      if (fgRowMaxX[y]! >= fgRowMinX[y]!) {
        upperCrownMaxWidth = Math.max(upperCrownMaxWidth, fgRowMaxX[y]! - fgRowMinX[y]! + 1);
      }
    }
    for (let y = lowerStart; y <= lowerEnd; y += 1) {
      if (woodRowMaxX[y]! >= woodRowMinX[y]!) {
        lowerWidths.push(woodRowMaxX[y]! - woodRowMinX[y]! + 1);
      }
    }
  }
  lowerWidths.sort((a, b) => a - b);
  const lowerTrunkMedianWidth =
    lowerWidths.length > 0 ? lowerWidths[Math.floor(lowerWidths.length / 2)]! : 0;
  // Positive gap means crown bottom sits above the highest wood row with empty air between them.
  const trunkToCrownGapRows = fBot >= 0 && wTop >= 0 ? Math.max(0, wTop - fBot - 1) : 0;
  return {
    counts,
    foliageRows: span(fRows),
    foliageCols: span(fCols),
    foliageTopRow: fTop,
    foliageBottomRow: fBot,
    skyTopThird,
    woodPixels,
    woodTopRow: wTop,
    woodBottomRow: wBot,
    silhouetteRows: sHeight,
    silhouetteCols: span(fgCols, 4),
    lowerTrunkMedianWidth,
    upperCrownMaxWidth,
    trunkToCrownGapRows,
  };
};

export const foliage = (s: FrameStats): number => s.counts.green + s.counts.teal;
