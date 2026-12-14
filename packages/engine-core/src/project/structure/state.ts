import type { BlockRotation, CardinalFacing, MirrorAxis } from './contract';

import { CARDINAL_FACINGS, isCardinal, rotateCardinal, mirrorCardinal } from './facings';

export interface ParsedBlockState {
  readonly name: string;
  readonly properties: Readonly<Record<string, string>>;
}

const VALID_ID = /^[a-z0-9_.-]+:[a-z0-9_./-]+$/u;
const VALID_PROP_KEY = /^[a-z0-9_]+$/u;
const VALID_PROP_VAL = /^[a-z0-9_-]+$/u;

export const minecraftStateError = (state: string): string | null => {
  const bracket = state.indexOf('[');
  const name = bracket === -1 ? state : state.slice(0, bracket);
  if (!VALID_ID.test(name)) return 'invalid block ID';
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

const transformConnections = (
  props: Record<string, string>,
  transform: (dir: CardinalFacing) => CardinalFacing,
): void => {
  const hasAny = CARDINAL_FACINGS.some((d) => d in props);
  if (!hasAny) return;
  const snapshot: Partial<Record<CardinalFacing, string>> = {};
  for (const d of CARDINAL_FACINGS) {
    if (d in props) {
      snapshot[d] = props[d]!;
      delete props[d];
    }
  }
  for (const d of CARDINAL_FACINGS) {
    if (snapshot[d] !== undefined) props[transform(d)] = snapshot[d]!;
  }
};

export const rotateBlockState = (state: string, quarterTurns: BlockRotation): string => {
  if (quarterTurns === 0) return formatBlockState(parseBlockState(state));
  const parsed = parseBlockState(state);
  const next: Record<string, string> = { ...parsed.properties };
  if (isCardinal(next.facing)) next.facing = rotateCardinal(next.facing, quarterTurns);
  if ('axis' in next && (quarterTurns === 90 || quarterTurns === 270)) {
    if (next.axis === 'x') next.axis = 'z';
    else if (next.axis === 'z') next.axis = 'x';
  }
  transformConnections(next, (d) => rotateCardinal(d, quarterTurns));
  return formatBlockState({ name: parsed.name, properties: next });
};

export const mirrorHinge = (hinge: string) => (hinge === 'left' ? 'right' : 'left');

export const mirrorBlockState = (state: string, axis: MirrorAxis): string => {
  const parsed = parseBlockState(state);
  const next: Record<string, string> = { ...parsed.properties };
  if (isCardinal(next.facing)) next.facing = mirrorCardinal(next.facing, axis);
  if ('hinge' in next) next.hinge = mirrorHinge(next.hinge!);
  // A mirror flips corner chirality: stair `inner_left` <-> `inner_right`, `outer_left` <-> `outer_right`.
  const shape = next.shape;
  if (shape?.endsWith('_left')) next.shape = `${shape.slice(0, -5)}_right`;
  else if (shape?.endsWith('_right')) next.shape = `${shape.slice(0, -6)}_left`;
  transformConnections(next, (d) => mirrorCardinal(d, axis));
  return formatBlockState({ name: parsed.name, properties: next });
};

export const withBlockFacing = (state: string, facing: CardinalFacing): string => {
  const parsed = parseBlockState(state);
  return formatBlockState({ name: parsed.name, properties: { ...parsed.properties, facing } });
};

export const withBlockProperties = (
  state: string,
  patch: Readonly<Record<string, string>>,
): string => {
  const parsed = parseBlockState(state);
  return formatBlockState({ name: parsed.name, properties: { ...parsed.properties, ...patch } });
};
