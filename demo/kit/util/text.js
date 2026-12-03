/** String helpers: `{name}` templates and per-language string tables with an en fallback. */

/** Fills `{n}`-style placeholders; missing vars become ''. */
export const fmt = (text, vars = {}) =>
  String(text ?? '').replace(/\{(\w+)\}/g, (_, k) => (vars[k] != null ? String(vars[k]) : ''));

/** Formats string `key` of a resolved table; an unknown key returns the key itself. */
export const str = (strings, key, vars) => {
  const text = strings?.[key];
  return text == null ? String(key ?? '') : fmt(text, vars);
};

/**
 * Resolves `{ en: {...}, ko: {...} }` for `lang` over the en fallback, plus optional
 * overrides. The result is frozen and carries a non-enumerable `t(key, vars)`.
 */
export const resolveStrings = (strings, lang = 'en', overrides = null) => {
  const table = strings || {};
  const out = { ...(table.en || {}), ...(table[lang] || {}), ...(overrides || {}) };
  Object.defineProperty(out, 't', { value: (key, vars) => str(out, key, vars) });
  return Object.freeze(out);
};
