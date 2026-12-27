import { readSpriteRamp } from '../sprite/readLayer';
import {
  failWorkspaceConfig as fail,
  isPackInteger,
  readClosedRecord,
  readConfigList,
  readConfigText,
} from './validate';

const id = (value: unknown, at: string) => {
  if (typeof value !== 'string' || !/^[a-z][a-z0-9_]{0,63}$/.test(value))
    return fail(at, 'UI identifier', value);
  return value;
};

const fields = (value: unknown, at: string, required: string[], optional: string[]) =>
  readClosedRecord(
    value,
    [...required, ...optional.filter((k) => value != null && Object.hasOwn(value, k))],
    at,
  );

function entries(value: unknown, at: string) {
  if (!value || typeof value !== 'object' || Array.isArray(value))
    return fail(at, 'UI dictionary', value);
  return Object.entries(value).map(([k, v]) => [id(k, at), v] as const);
}

function readTheme(raw: unknown, at: string, roles: Set<string>) {
  const theme = fields(raw, at, ['id'], ['base', 'ramps', 'spacing', 'padding']);
  if ('base' in theme) id(theme.base, at + '/base');
  for (const key of ['ramps', 'spacing', 'padding']) {
    if (!(key in theme)) continue;
    for (const [name, v] of entries(theme[key], at + '/' + key)) {
      const p = at + '/' + key + '/' + name;
      if (key === 'spacing') {
        if (!isPackInteger(v)) fail(p, 'logical pixel count', v);
      } else if (key === 'padding') {
        if (!roles.has(name) || !Array.isArray(v) || v.length !== 4 || !v.every(isPackInteger))
          fail(p, 'known role and four nonnegative insets', v);
      } else readSpriteRamp('.ashfoxworkspace', v, p);
    }
  }
  return id(theme.id, at + '/id');
}

export function readUiPack(raw: unknown, at: string, assets: Set<string>) {
  const ui = readClosedRecord(raw, ['palette', 'theme', 'themes', 'roles', 'fonts'], at);
  readConfigText(ui.palette, at + '/palette');
  const fonts = new Set<string>();
  for (const [name, v] of entries(ui.fonts, at + '/fonts')) {
    const p = at + '/fonts/' + name;
    const f = readClosedRecord(v, ['sprite', 'size'], p);
    if (
      typeof f.sprite !== 'string' ||
      !assets.has(f.sprite) ||
      !isPackInteger(f.size) ||
      f.size === 0
    )
      fail(p, 'font sprite ID and positive size', v);
    fonts.add(name);
  }
  const roles = new Set<string>();
  for (const [name, v] of entries(ui.roles, at + '/roles')) {
    const p = at + '/roles/' + name;
    const role = fields(v, p, ['sprite', 'font', 'color'], ['frame']);
    if (typeof role.sprite !== 'string' || !assets.has(role.sprite))
      fail(p + '/sprite', 'sprite ID', role.sprite);
    if (!fonts.has(id(role.font, p + '/font'))) fail(p + '/font', 'declared font', role.font);
    readConfigText(role.color, p + '/color');
    if ('frame' in role) readConfigText(role.frame, p + '/frame');
    roles.add(name);
  }
  if (!roles.size) fail(at + '/roles', 'at least one UI role', ui.roles);
  const ids = new Set<string>();
  for (const [i, v] of readConfigList(ui.themes, at + '/themes').entries()) {
    const p = at + '/themes/' + i;
    const name = readTheme(v, p, roles);
    if (ids.has(name)) fail(p + '/id', 'unique theme ID', name);
    ids.add(name);
  }
  if (!ids.has(id(ui.theme, at + '/theme')))
    fail(at + '/theme', 'selected theme in themes', ui.theme);
}
