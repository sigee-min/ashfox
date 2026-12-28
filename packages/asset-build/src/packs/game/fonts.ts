import {
  SPRITE_CANVAS_MAX,
  type DirectoryFile,
  type GameAssetPack,
} from '@ashfox/engine-core/exports/nonWorld';
import { WORLD_DELIVERY_MAX_FILES } from '../../../../library/sdk/spec/worldDelivery';
import { BuildFailure, type Artifact } from '../../bundle/contract';
import { fontError, readFace } from './bitmap';
import { encodePackPng } from './raster';
import { packGameSpriteAtlas, SPRITE_ATLAS_EDGE, type SpriteAtlasInput } from './spriteAtlas';

type Fonts = NonNullable<GameAssetPack['ui']>['fonts'];
type Face = ReturnType<typeof readFace>;
type Glyph = NonNullable<ReturnType<Face['glyph']>>;
const padding = 2;
const pixels = SPRITE_ATLAS_EDGE ** 2;

function subset(font: Fonts[string], at: string, remaining: number) {
  const values = new Map<number, string>();
  function add(n: number, path: string) {
    if (!values.has(n)) values.set(n, path);
    if (values.size > remaining) fontError(path, 'font subset exceeds sprite pixel budget');
  }
  for (const [i, [lo, hi]] of (font.ranges ?? []).entries()) {
    for (let n = lo; n <= hi; n++) add(n, at + '/ranges/' + i);
  }
  function sample(text: string, path: string) {
    for (const c of text.normalize('NFC')) add(c.codePointAt(0)!, path);
  }
  for (const [i, text] of (font.samples ?? []).entries()) sample(text, at + '/samples/' + i);
  for (const [key, text] of Object.entries(font.labels ?? {})) sample(text, at + '/labels/' + key);
  return [...values].sort(([a], [b]) => a - b);
}

function order(id: string, fonts: Fonts, at: string) {
  const seen = new Set<string>(),
    active = new Set<string>();
  const stack = [{ name: id, exit: false }];
  while (stack.length) {
    const { name, exit } = stack.pop()!;
    if (exit) {
      active.delete(name);
      continue;
    }
    if (active.has(name)) fontError(at + '/fallbacks', 'cycle at ' + name);
    if (seen.has(name)) continue;
    if (!Object.hasOwn(fonts, name)) fontError(at + '/fallbacks', 'missing font ' + name);
    seen.add(name);
    active.add(name);
    stack.push({ name, exit: true });
    for (const child of [...(fonts[name]!.fallbacks ?? [])].reverse())
      stack.push({ name: child, exit: false });
  }
  return [...seen];
}

function frame(id: string, width: number, height: number, rgba: Uint8Array): SpriteAtlasInput {
  return {
    id,
    sprite: id,
    width,
    height,
    png: encodePackPng(width, height, rgba),
    pivot: { x: 0, y: 0 },
    sockets: {},
    hitboxes: [],
  };
}

function area(g: Glyph) {
  return (g.width + 2 * padding) * (g.height + 2 * padding);
}

function pageOf(rows: Glyph[], start: number, edge: number, path: string, at: string) {
  const frames: SpriteAtlasInput[] = [];
  let remaining = edge ** 2;
  for (let i = start; i < rows.length; i++) {
    const g = rows[i]!;
    remaining -= area(g);
    if (remaining < 0) break;
    frames.push(frame('u' + g.scalar, g.width, g.height, g.rgba));
  }
  // A page can fragment before it runs out of pixels. Keep a stable scalar prefix.
  while (frames.length) {
    try {
      const packed = packGameSpriteAtlas(frames, { maxSize: edge, padding, atlasImagePath: path });
      return { packed, end: start + frames.length };
    } catch (error) {
      if (!(error instanceof BuildFailure) || error.code !== 'pack.atlas_capacity') throw error;
      frames.length = Math.floor(frames.length * 0.75);
    }
  }
  return fontError(at + '/pageSize', 'glyph does not fit page');
}

function packFont(id: string, rows: Glyph[], edge: number, at: string, files: Artifact[]) {
  const pages: string[] = [];
  const glyphs = [];
  let start = 0;
  while (start < rows.length) {
    if (files.length >= WORLD_DELIVERY_MAX_FILES) fontError(at, 'font page budget exceeded');
    const page = pages.length,
      path = 'shared/fonts/' + id + '-' + page + '.png';
    const { packed, end } = pageOf(rows, start, edge, path, at);
    files.push(packed.imageArtifact!);
    pages.push(path);
    for (const { scalar, advance, bearing } of rows.slice(start, end)) {
      const { trim, packed: rect } = packed.manifest!.sprites['u' + scalar]!;
      glyphs.push({
        scalar,
        advance,
        ...(trim ? { page, rect, bearing: { x: trim.x, y: bearing - trim.y } } : {}),
      });
    }
    start = end;
  }
  return { pages, glyphs };
}

function labelFrame(
  id: string,
  text: string,
  rows: Map<number, Glyph>,
  pairs: Map<string, number>,
  at: string,
) {
  let width = 0,
    previous = '';
  const run = Array.from(text.normalize('NFC'), (c) => {
    const g = rows.get(c.codePointAt(0)!)!;
    width += pairs.get(previous + c) ?? 0;
    const x = width;
    width += g.advance;
    previous = c;
    return { g, x };
  });
  const baseline = Math.max(...run.map(({ g }) => g.bearing));
  const height = baseline + Math.max(...run.map(({ g }) => g.height - g.bearing));
  if (width < 1 || width > SPRITE_CANVAS_MAX || height > SPRITE_CANVAS_MAX)
    fontError(at, 'label exceeds sprite canvas');
  const rgba = new Uint8Array(width * height * 4);
  for (const { x, g } of run) {
    const top = baseline - g.bearing;
    if (x + g.width > width) fontError(at, 'label clips glyph');
    for (let y = 0; y < g.height; y++) {
      for (let col = 0; col < g.width; col++) {
        const offset = (y * g.width + col) * 4;
        if (g.rgba[offset + 3])
          rgba.set(g.rgba.subarray(offset, offset + 4), ((top + y) * width + x + col) * 4);
      }
    }
  }
  return frame(id, width, height, rgba);
}

function kerningPairs(chain: Face[], owners: Map<number, Face>) {
  return chain.flatMap((source) =>
    source.kern.flatMap((pair) => {
      const [left, right] = [...pair].map((c) => c.codePointAt(0)!);
      return owners.get(left!) === source && owners.get(right!) === source
        ? [{ left, right, adjust: -1 }]
        : [];
    }),
  );
}

export function bakeFonts(
  fonts: Fonts,
  sources: ReadonlyMap<string, DirectoryFile> | undefined,
  pack: string,
) {
  const files: Artifact[] = [];
  const labels: SpriteAtlasInput[] = [];
  const faces = new Map<string, Face>();
  let remaining = pixels;
  function face(id: string) {
    const spec = fonts[id]!.source;
    const { source, path } =
      sources?.get(spec) ?? fontError(pack + '/ui/fonts/' + id + '/source', 'missing ' + spec);
    if (!faces.has(path)) faces.set(path, readFace(source, path));
    return faces.get(path)!;
  }
  const metrics = Object.entries(fonts).map(([id, font]) => {
    const at = pack + '/ui/fonts/' + id;
    const chain = [...new Set(order(id, fonts, at).map(face))];
    let { baseline, descent, lineAdvance } = chain[0]!;
    const owners = new Map<number, Face>();
    const rows = subset(font, at, Math.floor(remaining / (2 * padding + 1) ** 2)).map(
      ([scalar, position]) => {
        for (const source of chain) {
          const glyph = source.glyph(scalar);
          if (!glyph) continue;
          remaining -= area(glyph);
          if (remaining < 0) fontError(position, 'font subset exceeds sprite pixel budget');
          baseline = Math.max(baseline, source.baseline);
          descent = Math.max(descent, source.descent);
          lineAdvance = Math.max(lineAdvance, baseline + descent, source.lineAdvance);
          owners.set(scalar, source);
          return glyph;
        }
        return fontError(position, 'missing glyph U+' + scalar.toString(16).toUpperCase());
      },
    );
    const kerning = kerningPairs(chain, owners);
    if (font.labels) {
      const index = new Map(rows.map((g) => [g.scalar, g]));
      const pairs = new Map(
        kerning.map((k) => [String.fromCodePoint(k.left!, k.right!), k.adjust]),
      );
      for (const [key, text] of Object.entries(font.labels)) {
        const label = labelFrame(key, text, index, pairs, at + '/labels/' + key);
        remaining -= label.width * label.height;
        if (remaining < 0) fontError(at + '/labels/' + key, 'sprite pixel budget exceeded');
        labels.push(label);
      }
    }
    return [
      id,
      {
        units: 'px',
        baseline,
        ascent: baseline,
        descent,
        lineAdvance,
        filter: 'nearest',
        padding,
        kerning,
        ...packFont(id, rows, font.pageSize ?? SPRITE_CANVAS_MAX, at, files),
      },
    ];
  });
  return { fonts: Object.fromEntries(metrics), files, labels };
}
