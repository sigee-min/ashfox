import { parseSpriteSource, SPRITE_CANVAS_MAX } from '@ashfox/engine-core/exports/nonWorld';
import { BuildFailure } from '../../bundle/contract';

type Designs = NonNullable<ReturnType<typeof parseSpriteSource>['designs']>;
export const fontError = (at: string, message: string): never => {
  throw new BuildFailure('pack.source', at + ': ' + message);
};

function mask(value: unknown, at: string): string[] {
  if (
    !Array.isArray(value) ||
    !value.length ||
    value.length > SPRITE_CANVAS_MAX ||
    !value.every(
      (row) =>
        typeof row === 'string' &&
        row.length > 0 &&
        row.length <= SPRITE_CANVAS_MAX &&
        row.length === value[0].length &&
        /^[.0-9]+$/.test(row),
    )
  )
    return fontError(at, 'invalid bitmap');
  return value;
}

const compoundVowels = new Map([
  [9, [8, 0]],
  [10, [8, 1]],
  [11, [8, 20]],
  [14, [13, 4]],
  [15, [13, 5]],
  [16, [13, 20]],
  [19, [18, 20]],
]);

function paintComponent(designs: Designs, grid: string[][], at: string) {
  return function put(part: string, key: string, x: number, y: number) {
    const rows = mask(designs[part]?.[key], at + '/' + part + '/' + key);
    if (rows.length + y > grid.length || rows[0]!.length + x > grid[0]!.length)
      fontError(at, 'component outside Hangul grid');
    rows.forEach((row, i) => {
      for (const [j, c] of [...row].entries()) if (c !== '.') grid[i + y]![x + j] = c;
    });
  };
}

// Unicode modern syllables have 19 leading, 21 medial and 28 trailing choices (including none).
function hangul(designs: Designs, offset: number, at: string) {
  const initial = Math.floor(offset / 588),
    medial = Math.floor(offset / 28) % 21,
    final = offset % 28;
  const suffix = final ? '_final' : '';
  const compound = compoundVowels.get(medial);
  const horizontal = [8, 12, 13, 17, 18].includes(medial);
  const layout = horizontal ? 'above' : compound ? 'corner' : 'side';
  const grid = Array.from({ length: 12 }, () => Array<string>(12).fill('.'));
  const put = paintComponent(designs, grid, at);
  put(layout + suffix, 'i' + initial, horizontal ? 1 : 0, final || compound || horizontal ? 0 : 1);
  if (!horizontal) put('vowel' + suffix, 'v' + (compound?.[1] ?? medial), 8, 0);
  if (horizontal || compound) {
    put(horizontal ? 'bar' : 'short', 'v' + (compound?.[0] ?? medial), 0, final ? 5 : 8);
  }
  // Stacked forms share the medial rule with the densest trailing strokes.
  if (final) {
    if (horizontal || compound) put('stack', 'f' + final, 0, 6);
    else put('bottom', 'f' + final, 0, 7);
  }
  return {
    rows: grid.map((row) => row.join('')),
    advance: designs.face!.advance,
    top: 0,
  };
}

function count(v: unknown, at: string, min = 0) {
  if (typeof v !== 'number' || !Number.isInteger(v) || v < min || v > SPRITE_CANVAS_MAX)
    return fontError(at, 'invalid pixel count');
  return v;
}

export function readFace(source: string, path: string) {
  const designs = parseSpriteSource(source, path).designs;
  if (!designs?.face) return fontError(path, 'missing face');
  const { colors, kern = [] } = designs.face;
  if (
    !Array.isArray(colors) ||
    !colors.every((c) => typeof c === 'string' && /^#[0-9a-f]{6}$/i.test(c))
  )
    return fontError(path, 'invalid colors');
  if (
    !Array.isArray(kern) ||
    !kern.every((pair) => typeof pair === 'string' && [...pair].length === 2)
  )
    return fontError(path, 'invalid pairs');
  const palette = colors.map((c) =>
    [1, 3, 5].map((i) => parseInt(c.slice(i, i + 2), 16)).concat(255),
  );
  const baseline = count(designs.face.baseline, path, 1),
    descent = count(designs.face.descent, path),
    lineAdvance = count(designs.face.line, path, 1);
  if (lineAdvance < baseline + descent) fontError(path, 'line shorter than face');
  const masks = designs;
  function glyph(scalar: number) {
    const at = path + '/u' + scalar;
    const data =
      masks['u' + scalar] ??
      (masks.side && scalar >= 0xac00 && scalar <= 0xd7a3
        ? hangul(masks, scalar - 0xac00, at)
        : undefined);
    if (!data) return;
    const advance = count(data.advance, at, 1),
      top = count(data.top, at);
    const rows = mask(data.rows, at);
    const width = rows[0]!.length,
      height = rows.length;
    if (height + top > baseline + descent) fontError(at, 'ink outside line');
    const rgba = new Uint8Array(width * height * 4);
    for (const [i, pixel] of [...rows.join('')].entries()) {
      if (pixel === '.') continue;
      const color = palette[Number(pixel)] ?? fontError(at, 'missing palette index ' + pixel);
      rgba.set(color, i * 4);
    }
    return { scalar, advance, bearing: baseline - top, width, height, rgba };
  }
  return { baseline, descent, lineAdvance, kern: kern as string[], glyph };
}
