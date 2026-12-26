import { SpriteInputError, type Plane, type SpriteDocument } from '../../project/sprite/contract';
import { keySourceSpan } from '../../project/source/spans';
import { relativeLuminance } from '../../textures/oklch';
import { sealCanonicalRgba } from '../../textures/textureRecipe/raster';
import { visitCells } from './rasterCells';
const bayer = [0, 8, 2, 10, 12, 4, 14, 6, 3, 11, 1, 9, 15, 7, 13, 5] as const;

const compilePalette = (ramps: SpriteDocument['materials']) => {
  const colors: number[] = [-1]; // Index zero alone is transparent, including for black ink.
  const offsets = new Map<string, number>();
  let separation = Infinity;
  for (const { id: name, ramp, opacity } of ramps) {
    const alpha = Math.round(opacity * 255);
    offsets.set(name, colors.length);
    let prior = -Infinity;
    for (const hex of ramp) {
      const value = relativeLuminance(hex);
      separation = Math.min(separation, value - prior);
      colors.push(parseInt(hex.slice(1), 16) * 256 + alpha);
      prior = value;
    }
  }
  return { colors, offsets, separation };
};

const gridFor = (w: number, h: number, tile: boolean) => {
  const cell = (x: number, y: number) => {
    if (tile) return (((y % h) + h) % h) * w + (((x % w) + w) % w);
    return x < 0 || y < 0 || x >= w || y >= h ? -1 : y * w + x;
  };
  const neighbors = (i: number, visit: (n: number) => void) => {
    const x = i % w;
    const y = (i - x) / w;
    visit(cell(x, y - 1));
    visit(cell(x - 1, y));
    visit(cell(x + 1, y));
    visit(cell(x, y + 1));
  };
  return { cell, neighbors };
};
type Grid = ReturnType<typeof gridFor>;

// Flood from every boundary (including counters) in four-connected rings.
// A fully occupied torus has no boundary.
const erode = (mask: Uint8Array, inset: number, grid: Grid) => {
  if (!Number.isSafeInteger(inset) || inset < 0) throw new RangeError('Invalid clip inset');
  if (!inset) return mask;
  const kept = mask.slice();
  const queue = new Uint32Array(mask.length);
  let tail = 0;
  const remove = (i: number) => {
    if (!kept[i]) return;
    kept[i] = 0;
    queue[tail++] = i;
  };
  mask.forEach((v, i) => {
    if (v)
      grid.neighbors(i, (n) => {
        if (!mask[n]) remove(i);
      });
  });
  let head = 0;
  for (let depth = 1; depth < inset && head < tail; depth++) {
    const end = tail;
    while (head < end) grid.neighbors(queue[head++]!, remove);
  }
  return kept;
};

const planeMask = (plane: Plane, grid: Grid, total: number, clip?: Uint8Array) => {
  const mask = new Uint8Array(total);
  const [ox, oy] = plane.at;

  let inside = false;
  for (const op of plane.mask) {
    visitCells(op, (x, y) => {
      const axes = plane.axes;
      const i = axes
        ? grid.cell(ox + axes[0][0] * x + axes[1][0] * y, oy + axes[0][1] * x + axes[1][1] * y)
        : grid.cell(x + ox, y + oy);
      if (i >= 0 && !op.subtract) inside = true;
      if (i >= 0 && (!clip || clip[i])) mask[i] = op.subtract ? 0 : (op.tone ?? plane.stop) + 1;
    });
  }
  return { mask, inside };
};

const paint = (
  width: number,
  p: Plane,
  offset: number,
  mask: Uint8Array,
  grid: Grid,
  indices: Uint32Array,
  deliberate: Uint8Array,
  clip?: Uint8Array,
) => {
  const role = Number(p.intent !== undefined);
  // Resolve local one-based stops before touching the canvas.

  mask.forEach((v, i) => {
    if (!v) return;
    const x = i % width;
    const y = (i - x) / width;
    let tone = v - 1;
    deliberate[i] = role;
    if (p.top !== undefined && (!mask[grid.cell(x, y - 1)] || !mask[grid.cell(x - 1, y)]))
      tone = p.top;
    else if (p.shadow !== undefined && (!mask[grid.cell(x, y + 1)] || !mask[grid.cell(x + 1, y)]))
      tone = p.shadow;
    else if (p.dither !== undefined && tone === p.stop) {
      if (bayer[(y & 3) * 4 + (x & 3)]! < p.dither) tone++;
      deliberate[i] = 1;
    }
    mask[i] = tone + 1;
  });

  composite(p, offset, mask, grid, indices, deliberate, clip);
};
const composite = (
  p: Plane,
  offset: number,
  mask: Uint8Array,
  grid: Grid,
  indices: Uint32Array,
  deliberate: Uint8Array,
  clip?: Uint8Array,
) => {
  // Outside the named union only, holes included. A tie takes the darkest
  // adjacent tone, one stop down. The ring shares the plane's clip and z order.
  mask.forEach((v, i) => {
    if (v) {
      indices[i] = offset + v - 1;
      return;
    }
    if (p.outline === 'off' || (clip && !clip[i])) return;
    let neighbor = Infinity;
    grid.neighbors(i, (n) => {
      if (mask[n]) neighbor = Math.min(neighbor, mask[n]! - 1);
    });
    if (neighbor === Infinity) return;
    indices[i] = offset + (p.outline === 'sel_out' ? Math.max(0, neighbor - 1) : p.outline);
    deliberate[i] = Number(p.intent !== undefined);
  });
};

export const rasterizeIndexed = (doc: SpriteDocument, file: string) => {
  const {
    canvas: [width, height],
    layers: planes,
    profile,
  } = doc.item;
  const tile = profile === 'tile';
  const used = new Set(planes.map((p) => p.ramp));
  const { colors, offsets, separation } = compilePalette(
    doc.materials.filter((m) => used.has(m.id)),
  );
  const total = width * height;
  const indices = new Uint32Array(total);
  const deliberate = new Uint8Array(total);
  const grid = gridFor(width, height, tile);
  const masks = new Map<string, Uint8Array>();
  const last = new Map<string, number>();

  planes.forEach((p, i) => {
    if (p.clip) last.set(p.clip.target, i);
  });
  planes.forEach((p, i) => {
    const offset = offsets.get(p.ramp)!;
    let clip: Uint8Array | undefined;
    if (p.clip) {
      const source = masks.get(p.clip.target);
      if (!source) throw new RangeError('Unknown clip target ' + p.clip.target);
      clip = erode(source, p.clip.inset, grid);
      if (last.get(p.clip.target) === i) masks.delete(p.clip.target);
    }
    const { mask, inside } = planeMask(p, grid, total, clip);
    if (!inside)
      throw new SpriteInputError({
        code: 'sprite.contract',
        file,
        ...keySourceSpan(p, ''),
        pointer: '/item/layers/' + i,
        expected: 'plane intersects canvas',
        actual: p.id,
      });
    if (last.has(p.id)) masks.set(p.id, mask);
    paint(width, p, offset, mask, grid, indices, deliberate, clip);
  });
  const rgba = new Uint8Array(total * 4);
  const samples = new DataView(rgba.buffer);
  indices.forEach((index, i) => {
    if (index) samples.setUint32(i * 4, colors[index]!);
  });
  const raster = { width, height, rgba: sealCanonicalRgba(rgba) };
  return {
    raster,
    palette: Object.freeze([...new Set(colors.slice(1))]),
    separation,
    deliberate: (i: number) => !!deliberate[i],
  };
};
