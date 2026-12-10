import { readFileSync } from 'node:fs';

const uiKeys = [
  'browse',
  'continue',
  'copyCode',
  'copyFailed',
  'docs',
  'documentation',
  'instructions',
  'language',
  'navigation',
  'next',
  'onThisPage',
  'previous',
  'ready',
  'sections',
  'skip',
];
const sectionKeys = ['start', 'create', 'integrate', 'scale', 'language', 'reference'];

const validatePlaceholders = (value, expected, owner) => {
  const token = /\{[^{}]*\}/g;
  const actual = (value.match(token) ?? []).sort();
  const sortedExpected = [...expected].sort();
  if (
    actual.length !== sortedExpected.length ||
    actual.some((name, index) => name !== sortedExpected[index]) ||
    /[{}]/.test(value.replace(token, ''))
  ) {
    throw new Error(`Invalid placeholders in ${owner}: expected [${expected}], found [${actual}]`);
  }
};

// The consumer contract is authoritative, even when all locales omit the same key.
export const validateTranslations = (catalog, plainKeys, owner, placeholders = {}) => {
  if (!catalog || typeof catalog !== 'object' || Array.isArray(catalog)) {
    throw new Error(`Invalid translation catalog: ${owner}`);
  }
  const required = new Set([...plainKeys, ...Object.keys(placeholders)]);
  for (const key of required) {
    const value = catalog[key];
    if (!Object.hasOwn(catalog, key) || typeof value !== 'string' || !value.trim()) {
      throw new Error(`Missing or invalid translation: ${owner}:${key}`);
    }
    validatePlaceholders(value, placeholders[key] ?? [], `${owner}:${key}`);
  }
  for (const key of Object.keys(catalog)) {
    if (!required.has(key)) throw new Error(`Unexpected translation: ${owner}:${key}`);
  }
};

export const localeRegistry = JSON.parse(
  readFileSync(new URL('../../../docs/locales.json', import.meta.url), 'utf8'),
);
const codes = new Set(),
  prefixes = new Set();
export const defaultLocale = localeRegistry.locales.find(
  (locale) => locale.code === localeRegistry.default,
);
if (!defaultLocale || defaultLocale.prefix !== '')
  throw new Error('Default locale must own unprefixed routes');
for (const locale of localeRegistry.locales) {
  if (
    !/^[a-z]{2,3}(?:-[A-Z]{2})?$/.test(locale.code) ||
    !(locale.prefix === '' || /^\/[a-z]{2,3}(?:-[A-Z]{2})?$/.test(locale.prefix)) ||
    codes.has(locale.code) ||
    prefixes.has(locale.prefix) ||
    ![locale.label, locale.ogLocale].every((value) => typeof value === 'string' && value.trim())
  ) {
    throw new Error(`Invalid locale registration: ${locale.code}`);
  }
  validateTranslations(locale.ui, uiKeys, `docs/locales.json:${locale.code}.ui`);
  validateTranslations(locale.sections, sectionKeys, `docs/locales.json:${locale.code}.sections`);
  codes.add(locale.code);
  prefixes.add(locale.prefix);
}
export const localizedRoute = (route, locale) => `${locale.prefix}${route}`;
