import {
  evaluateStructureQuality,
  exportNonWorldDirectoryWorkspace,
  parseSpriteSource,
  virtualLibraryLogicalPath,
  type GameAssetPack,
  type SpriteProduct,
} from '@ashfox/engine-core/exports/nonWorld';
import { BuildFailure } from '../../bundle/contract';
import { failureFromDiagnostics } from '../../bundle/failure';
import type { GamePackOptions, UiEntry } from './contract';

type Ui = NonNullable<GameAssetPack['ui']>;
type Theme = Ui['themes'][number];
type Fields = Readonly<Record<string, unknown>>;
const fail = (detail: string): never => {
  throw new BuildFailure('pack.source', 'UI: ' + detail);
};
export const spriteFrameId = (id: string, owner: string, name: string) =>
  name === owner ? id : id + '#' + name;

const isRamp = (v: unknown): v is unknown[] => Array.isArray(v) && String(v[0]).startsWith('#');

function applyRamps(fields: Record<string, unknown>, ramps: Theme['ramps']) {
  for (const [key, ramp] of Object.entries(ramps ?? {})) {
    const original = fields[key];
    if (!isRamp(original) || original.length !== ramp.length)
      fail('missing or incompatible ramp ' + key);
    fields[key] = ramp;
  }
}

function resolveThemes(ui: Ui, source: string, path: string) {
  const designs = parseSpriteSource(source, path).designs;
  const palette = designs?.palette;
  if (!palette || typeof palette.id !== 'string') return fail('missing palette.id in ' + path);
  const stock = new Map(Object.entries(designs!).filter(([name]) => name !== 'palette'));
  if (stock.has(palette.id)) fail('duplicate theme ' + palette.id);
  stock.set(palette.id, palette);
  const local = new Map(ui.themes.map((t) => [t.id, t]));
  const resolving = new Set<string>();
  type Resolved = { fields: Fields; spacing: Theme['spacing']; padding: Theme['padding'] };
  const done = new Map<string, Resolved>();
  function resolve(id: string): Resolved {
    const known = done.get(id);
    if (known) return known;
    if (resolving.has(id)) return fail('theme cycle at ' + id);
    resolving.add(id);
    const values = stock.get(id);
    const override = local.get(id);
    if (values && override?.base !== undefined) fail('duplicate theme ' + id);
    const base = override?.base ?? values?.base;
    if (base !== undefined && typeof base !== 'string') return fail('invalid base of ' + id);
    if (!values && !base) return fail('missing theme ' + id);
    const parent = base !== undefined ? resolve(base) : undefined;
    const fields = { ...parent?.fields, ...values };
    applyRamps(fields, override?.ramps);
    const result = {
      fields,
      spacing: {
        ...(typeof fields.gap === 'number' ? { gap: fields.gap } : {}),
        ...parent?.spacing,
        ...override?.spacing,
      },
      padding: { ...parent?.padding, ...override?.padding },
    };
    resolving.delete(id);
    done.set(id, result);
    return result;
  }
  return ui.themes.map(({ id }) => ({ id, ...resolve(id) }));
}

function colorsOf(fields: Fields) {
  const colors = new Map<string, number[]>();
  for (const [name, ramp] of Object.entries(fields)) {
    if (!isRamp(ramp)) continue;
    const alpha = fields[name + '_opacity'] ?? 1;
    if (typeof alpha !== 'number' || alpha < 0 || alpha > 1) return fail('invalid opacity ' + name);
    ramp.forEach((hex, i) => {
      if (typeof hex !== 'string' || !/^#[\da-f]{6}$/i.test(hex))
        return fail('invalid color ' + name);
      colors.set(
        name + '.' + i,
        [1, 3, 5].map((k) => parseInt(hex.slice(k, k + 2), 16)).concat(Math.round(alpha * 255)),
      );
    });
  }
  return colors;
}

function bake(entry: UiEntry, path: string, fields: Fields) {
  const result = exportNonWorldDirectoryWorkspace(
    entry.subConfigJson,
    entry.files,
    evaluateStructureQuality,
    true,
    undefined,
    undefined,
    undefined,
    { path, fields },
  );
  if (!result.ok) throw failureFromDiagnostics(result.diagnostics);
  const first = result.products[0];
  if (first?.kind !== 'sprite') return fail('expected a sprite');
  return first.sprite;
}

function roleStyle(
  role: Ui['roles'][string],
  sprite: SpriteProduct,
  id: string,
  override?: readonly number[],
) {
  const states: Record<string, string> = {};
  const frameId = (name: string) => spriteFrameId(id, sprite.id, name);
  for (const clip of Object.values(sprite.clips)) {
    const state = clip.bind?.state;
    if (state && ['idle', 'hover', 'pressed', 'focused', 'disabled'].includes(state))
      states[state === 'idle' ? 'normal' : state] = frameId(clip.frames.at(-1)!.frame);
  }
  if (role.frame !== undefined) states.normal = frameId(role.frame);
  else if (!states.normal) states.normal = frameId(sprite.frames[0]!.id);
  const frame = sprite.frames.find((f) => frameId(f.id) === states.normal);
  if (!frame) return fail('missing frame ' + states.normal);
  const { width, height, layout } = frame;
  const box = layout?.content;
  const padding =
    override ??
    (box ? [box.y, width - box.x - box.w, height - box.y - box.h, box.x] : [0, 0, 0, 0]);
  if (
    padding[0]! + padding[2]! >= (layout?.minimum.height ?? height) ||
    padding[1]! + padding[3]! >= (layout?.minimum.width ?? width)
  )
    fail('invalid padding for ' + id);
  return { font: role.font, color: role.color, padding, states };
}

export function bakeUi(pack: GameAssetPack, ui: Ui, entries: GamePackOptions['uiEntries']) {
  const sources = new Map(pack.assets.map((b) => [b.id, entries?.get(b.source)]));
  const path = virtualLibraryLogicalPath(ui.palette);
  const ids = new Set(
    [...Object.values(ui.roles), ...Object.values(ui.fonts)].map((v) => v.sprite),
  );
  const source = sources
    .get(ids.values().next().value!)
    ?.files.find((f) => f.path === path)?.source;
  if (!source) return fail('missing palette ' + ui.palette);
  const sprites = new Map<string, SpriteProduct>();
  const themes = resolveThemes(ui, source, path).map(({ id, fields, spacing, padding }) => {
    const key = (name: string) => (id === ui.theme ? name : id + ':' + name);
    for (const name of ids) {
      const entry = sources.get(name);
      if (!entry?.files.some((f) => f.path === path))
        return fail('missing palette on sprite ' + name);
      const spriteId = key(name);
      if (sprites.has(spriteId) || (id !== ui.theme && sources.has(spriteId)))
        return fail('duplicate sprite ' + spriteId);
      sprites.set(spriteId, bake(entry, path, fields));
    }
    const colors = colorsOf(fields);
    const fonts = Object.entries(ui.fonts).map(([name, f]) => {
      const sprite = key(f.sprite);
      const font = sprites.get(sprite)!;
      if (font.frames.length !== 1 || font.frames[0]!.id !== font.id)
        return fail('expected static font sprite ' + sprite);
      return [name, { sprite, size: f.size }];
    });
    const roles = Object.entries(ui.roles).map(([name, r]) => {
      if (!colors.has(r.color)) return fail('missing color role ' + r.color);
      const sprite = key(r.sprite);
      return [name, roleStyle(r, sprites.get(sprite)!, sprite, padding?.[name])];
    });
    return [
      id,
      {
        colors: Object.fromEntries(colors),
        spacing,
        fonts: Object.fromEntries(fonts),
        roles: Object.fromEntries(roles),
      },
    ];
  });
  return {
    sprites,
    tokens: { version: 1, defaultTheme: ui.theme, themes: Object.fromEntries(themes) },
  };
}
