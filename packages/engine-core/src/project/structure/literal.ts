export interface ParsedBlockState {
  readonly name: string;
  readonly properties: Readonly<Record<string, string>>;
}

const VALID_ID = /^[a-z0-9_.-]+:[a-z0-9_./-]+$/u;
const VALID_PROP_KEY = /^[a-z0-9_]+$/u;
const VALID_PROP_VAL = /^[a-z0-9_-]+$/u;

export const minecraftStateError = (state: string): string | null => {
  const bracket = state.indexOf('[');
  const block = bracket === -1 ? state : state.slice(0, bracket);
  if (!VALID_ID.test(block)) return 'invalid block ID';
  if (bracket === -1) return null;
  if (!state.endsWith(']')) return 'missing closing bracket';
  const inner = state.slice(bracket + 1, -1).trim();
  if (!inner) return null;
  const keys = new Set<string>();
  for (const part of inner.split(',')) {
    const eq = part.indexOf('=');
    if (eq <= 0) return 'expected a key=value property';
    const key = part.slice(0, eq).trim();
    const val = part.slice(eq + 1).trim();
    if (!VALID_PROP_KEY.test(key) || !VALID_PROP_VAL.test(val)) return 'invalid key=value property';
    if (keys.has(key)) return `duplicate block state property "${key}"`;
    keys.add(key);
  }
  return null;
};

export const parseBlockState = (state: string): ParsedBlockState => {
  const bracket = state.indexOf('[');
  if (bracket === -1) return { name: state, properties: {} };
  const name = state.slice(0, bracket);
  const inner = state.slice(bracket + 1, -1).trim();
  const props: Record<string, string> = {};
  if (inner) {
    for (const part of inner.split(',')) {
      const eq = part.indexOf('=');
      if (eq > 0) props[part.slice(0, eq).trim()] = part.slice(eq + 1).trim();
    }
  }
  return { name, properties: props };
};

export const formatBlockState = (parsed: ParsedBlockState): string => {
  const keys = Object.keys(parsed.properties).sort();
  if (keys.length === 0) return parsed.name;
  const pairs = keys.map((k) => `${k}=${parsed.properties[k]!}`).join(',');
  return `${parsed.name}[${pairs}]`;
};
