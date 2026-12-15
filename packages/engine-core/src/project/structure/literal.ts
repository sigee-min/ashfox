export interface ParsedBlockState {
  readonly name: string;
  readonly properties: Readonly<Record<string, string>>;
}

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
