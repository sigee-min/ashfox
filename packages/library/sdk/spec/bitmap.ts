import {
  checkSpriteRect,
  type SpriteRect,
  type SpritePoint,
  type SpriteAtlasWire,
} from './spriteAtlas.ts';
import {
  wireRecordError,
  wireRequired,
  wireOptional,
  isWireWhole,
  type WireTable,
} from './wire.ts';

type UiTable<T> = Readonly<Record<string, T>>;
type UiQuad = readonly [number, number, number, number];
interface UiRole {
  font: string;
  color: string;
  padding: UiQuad;
  states: UiTable<string>;
}
interface UiTheme {
  roles: UiTable<UiRole>;
  colors: UiTable<UiQuad>;
  spacing?: UiTable<number>;
}
interface UiGlyph {
  scalar: number;
  advance: number;
  bearing?: SpritePoint;
  rect?: SpriteRect;
  page?: number;
}
interface UiFace {
  units: 'px';
  baseline: number;
  ascent: number;
  descent: number;
  lineAdvance: number;
  filter: 'nearest';
  padding: number;
  pages: string[];
  glyphs: UiGlyph[];
  kerning: { left: number; right: number; adjust: number }[];
}
export interface UiTokens {
  version: 1;
  defaultTheme: string;
  atlas: string;
  themes: UiTable<UiTheme>;
  fonts: UiTable<UiFace>;
}
function uiShape(value: unknown, table: WireTable) {
  const error = wireRecordError(value, table, 'UI', true);
  if (error) throw new Error(error);
}
function uiRequire(valid: unknown, what: string) {
  if (!valid) throw new Error('Invalid UI ' + what);
}
function uiTuple(value: UiQuad, max: number) {
  return (
    Array.isArray(value) && value.length === 4 && value.every((n) => isWireWhole(n, 0) && n <= max)
  );
}
function uiTheme(theme: UiTheme, fonts: UiTokens['fonts'], atlas: SpriteAtlasWire) {
  uiShape(theme, {
    roles: wireRequired('record'),
    colors: wireRequired('record'),
    spacing: wireOptional('record'),
  });
  for (const color of Object.values(theme.colors)) uiRequire(uiTuple(color, 255), 'color');
  for (const n of Object.values(theme.spacing ?? {})) uiRequire(isWireWhole(n, 0), 'spacing');
  for (const role of Object.values(theme.roles)) {
    uiShape(role, {
      font: wireRequired('text'),
      color: wireRequired('text'),
      padding: wireRequired('list'),
      states: wireRequired('record'),
    });
    uiRequire(
      Object.hasOwn(fonts, role.font) &&
        Object.hasOwn(theme.colors, role.color) &&
        uiTuple(role.padding, 0xffffffff),
      'role',
    );
    const state = wireOptional('text');
    uiShape(role.states, {
      normal: wireRequired('text'),
      hover: state,
      pressed: state,
      focused: state,
      disabled: state,
    });
    for (const id of Object.values(role.states))
      uiRequire(Object.hasOwn(atlas.sprites, id), 'state');
  }
}
function uiGlyph(g: UiGlyph, face: UiFace) {
  uiShape(g, {
    scalar: wireRequired('index'),
    advance: wireRequired('count'),
    bearing: wireOptional('record'),
    rect: wireOptional('record'),
    page: wireOptional('index'),
  });
  uiRequire(
    g.advance <= 0xffffffff && g.scalar <= 0x10ffff && (g.scalar < 0xd800 || g.scalar > 0xdfff),
    'scalar',
  );
  if (!g.rect) {
    uiRequire(g.page === undefined && !g.bearing, 'blank');
    return;
  }
  uiShape(g.bearing, { x: wireRequired('index'), y: wireRequired('finite') });
  uiRequire(
    Number.isInteger(g.bearing!.y) &&
      g.bearing!.x <= 0xffffffff &&
      g.page !== undefined &&
      g.page < face.pages.length,
    'glyph',
  );
}
function uiFace(face: UiFace) {
  uiShape(face, {
    units: wireRequired('const', 'px'),
    baseline: wireRequired('count'),
    ascent: wireRequired('count'),
    descent: wireRequired('index'),
    lineAdvance: wireRequired('count'),
    filter: wireRequired('const', 'nearest'),
    padding: wireRequired('const', 2),
    pages: wireRequired('texts'),
    glyphs: wireRequired('list'),
    kerning: wireRequired('list'),
  });
  uiRequire(
    face.lineAdvance <= 0xffffffff &&
      face.baseline === face.ascent &&
      face.lineAdvance >= face.ascent + face.descent,
    'metrics',
  );
  const glyphs = new Map<number, UiGlyph>(),
    pairs = new Map<number, number>();
  for (const g of face.glyphs) {
    uiGlyph(g, face);
    uiRequire(!glyphs.has(g.scalar), 'duplicate scalar');
    glyphs.set(g.scalar, g);
  }
  for (const k of face.kerning) {
    uiShape(k, {
      left: wireRequired('index'),
      right: wireRequired('index'),
      adjust: wireRequired('const', -1),
    });
    uiRequire(glyphs.has(k.left) && glyphs.has(k.right), 'kerning');
    pairs.set(k.left * 0x110000 + k.right, k.adjust);
  }
  return { face, glyphs, pairs };
}
export function readUiTokens(value: unknown, atlasPath: string, atlas: SpriteAtlasWire) {
  uiShape(value, {
    version: wireRequired('const', 1),
    atlas: wireRequired('const', atlasPath),
    defaultTheme: wireRequired('text'),
    themes: wireRequired('record'),
    fonts: wireRequired('record'),
  });
  const tokens = value as UiTokens;
  uiRequire(Object.hasOwn(tokens.themes, tokens.defaultTheme), 'default theme');
  for (const theme of Object.values(tokens.themes)) uiTheme(theme, tokens.fonts, atlas);
  const fonts = new Map(Object.entries(tokens.fonts).map(([id, font]) => [id, uiFace(font)]));
  return { tokens, fonts };
}
export function checkUiPages(
  face: UiFace,
  sizes: ReadonlyMap<string, { width: number; height: number }>,
) {
  for (const g of face.glyphs) {
    if (!g.rect) continue;
    const page = sizes.get(face.pages[g.page!]!);
    if (!page) throw new Error('Missing UI page');
    checkSpriteRect(g.rect, page, 'glyph', face.padding);
    const top = face.baseline - g.bearing!.y;
    uiRequire(top >= 0 && top + g.rect.h <= face.baseline + face.descent, 'bearing');
  }
}

export class MissingGlyph extends Error {
  constructor(readonly scalar: number) {
    super('MissingGlyph U+' + scalar.toString(16).toUpperCase().padStart(4, '0'));
    this.name = 'MissingGlyph';
  }
}

/** Top-left logical pixels. A newline starts a fresh pair context. Width includes blank advances. */
export function measureBitmap(font: ReturnType<typeof uiFace>, text: string) {
  const { face, glyphs, pairs } = font;
  const ink: { page: string; source: SpriteRect; x: number; y: number }[] = [];
  let pen = 0,
    top = 0,
    width = 0,
    previous = -1;
  for (const c of text.normalize('NFC')) {
    if (c === '\n') {
      pen = 0;
      top += face.lineAdvance;
      previous = -1;
      continue;
    }
    const scalar = c.codePointAt(0)!,
      g = glyphs.get(scalar);
    if (!g) throw new MissingGlyph(scalar);
    pen += pairs.get(previous * 0x110000 + scalar) ?? 0;
    if (g.rect)
      ink.push({
        page: face.pages[g.page!]!,
        source: g.rect,
        x: pen + g.bearing!.x,
        y: top + face.baseline - g.bearing!.y,
      });
    pen += g.advance;
    width = Math.max(width, pen);
    previous = scalar;
  }
  return { width, height: top + face.baseline + face.descent, ink };
}
