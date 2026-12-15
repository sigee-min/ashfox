import { choices } from '@ashfox/internal-contracts';
import type { Vec3 } from '../model/identity';
import { docsHint } from '../project/source/suggest';
import type {
  HookAstValue,
  HookEnclosure,
  HookEnclosureKind,
  HookFacing,
  HookNumberUnit,
  HookParentRef,
  HookPropAssignment,
  HookUnitKind,
  HookZoneShape,
} from './contract';
import type { ProgramToken } from '../project/program/syntax/lex';
import {
  fail,
  peek,
  readHookStatement,
  readMinecraftTarget,
  readAstValue,
  readIdent,
  spanFrom,
  take,
  type ParseState,
} from './parseHelpers';
import { facingToNormal, HOOK_FACING_NAMES, isHookFacing } from './transform';
import { convertHookNumber } from './units';

interface HookBodyData {
  parent?: HookParentRef;
  atVec?: Vec3;
  fromVec?: Vec3;
  toVec?: Vec3;
  sizeVec?: Vec3;
  normal?: Vec3;
  rotate?: Vec3;
  facing?: HookFacing;
  space: '2d' | '3d';
  mcBlock?: string;
  enclosureKind?: HookEnclosureKind;
  acousticProfile?: string;
  shelterRatio?: number;
  shape?: HookZoneShape;
  clip?: string;
  atNum?: number;
  fromNum?: number;
  toNum?: number;
  frame?: number;
  target?: string;
  readonly props: HookPropAssignment[];
  end: ProgramToken;
}

const ENCLOSURE_KINDS = new Set<string>(['enclosed', 'semi_open', 'open', 'outdoor']);
const ZONE_SHAPES = new Set<string>(['rect', 'octagon', 'box']);

/** Model distances are 1/16 block, matching the 1 block = 16u model frame. */
const MODEL_UNITS_PER_BLOCK = 16;

/**
 * The single authority for hook length units: each framed host accepts its canonical unit
 * (plus plain numbers) and converts the rest; anything else is a diagnostic, never a guess.
 */
const HOST_LENGTH_SCALE: Partial<
  Record<HookUnitKind, Readonly<Partial<Record<HookNumberUnit, number>>>>
> = {
  model: { plain: 1, unit: 1, block: MODEL_UNITS_PER_BLOCK },
  structure: { plain: 1, block: 1 },
  sprite: { plain: 1, texel: 1 },
};

const SUFFIX: Readonly<Partial<Record<HookNumberUnit, string>>> = {
  plain: 'plain',
  unit: 'u',
  block: 'b',
  texel: 'px',
};

const lengthScale = (state: ParseState, unit: HookNumberUnit, label: string): number => {
  const table = HOST_LENGTH_SCALE[state.unitKind];
  // Hosts without a spatial frame (module, vfx, sound, bare hooks) accept unitless vectors only.
  const scale = table ? table[unit] : unit === 'plain' ? 1 : undefined;
  if (scale !== undefined) return scale;
  const accepted = Object.keys(table ?? { plain: 1 })
    .map((u) => SUFFIX[u as HookNumberUnit] ?? u)
    .join(', ');
  const where = `a ${state.unitKind} hook accepts ${accepted}`;
  return fail(
    state,
    'hooks.invalid-unit',
    `Hook "${label}" uses unit "${unit}", but ${where}.`,
    peek(state, -1),
    docsHint('hooks'),
  );
};

const toVec3 = (
  val: HookAstValue,
  state: ParseState,
  label: string,
): { readonly vec: Vec3; readonly space: '2d' | '3d' } => {
  if (val.kind !== 'vec3' && val.kind !== 'vec2') {
    return fail(state, 'hooks.syntax', 'Expected 2D or 3D vector.', peek(state, -1));
  }
  const k = lengthScale(state, val.unit, label);
  const at = (v: number): number => (v * k === 0 ? 0 : v * k);
  if (val.kind === 'vec3') {
    return {
      vec: Object.freeze([at(val.value[0]), at(val.value[1]), at(val.value[2])]),
      space: '3d',
    };
  }
  return { vec: Object.freeze([at(val.value[0]), at(val.value[1]), 0]), space: '2d' };
};

const requireUnit = (
  val: HookAstValue,
  state: ParseState,
  label: string,
  allowed: readonly HookNumberUnit[],
): void => {
  if (
    (val.kind === 'vec3' || val.kind === 'vec2' || val.kind === 'number') &&
    !allowed.includes(val.unit)
  ) {
    fail(
      state,
      'hooks.invalid-unit',
      `Hook "${label}" uses unit "${val.unit}"; expected ${allowed.join(' or ')}.`,
      peek(state, -1),
      docsHint('hooks'),
    );
  }
};

const asText = (val: HookAstValue, state: ParseState, label: string): string => {
  if (val.kind === 'string' || val.kind === 'ref') return val.value;
  return fail(state, 'hooks.syntax', `Expected ${label} identifier or string.`, peek(state, -1));
};

const asNumber = (val: HookAstValue, state: ParseState, label: string): number => {
  if (val.kind === 'number') return val.value;
  return fail(state, 'hooks.syntax', `Expected ${label} number.`, peek(state, -1));
};

const toSeconds = (val: Extract<HookAstValue, { kind: 'number' }>): number =>
  convertHookNumber(val.raw ?? val.value, val.unit, 'second') ?? val.value;

const BODY_ATTRS: Readonly<
  Record<string, (s: ParseState, b: HookBodyData, v: HookAstValue) => void>
> = {
  facing: (s, b, v) => {
    if (v.kind !== 'ref' || !isHookFacing(v.value)) {
      const suggestion = v.kind === 'ref' ? choices(v.value, HOOK_FACING_NAMES) : undefined;
      fail(s, 'hooks.syntax', `Invalid facing.`, peek(s, -1), docsHint('hooks'), suggestion);
    } else b.facing = v.value;
  },
  normal: (s, b, v) => {
    if (v.kind === 'ref' && isHookFacing(v.value)) {
      b.normal = facingToNormal(v.value);
      if (!b.facing) b.facing = v.value;
      return;
    }
    requireUnit(v, s, 'normal', ['plain']);
    b.normal = toVec3(v, s, 'normal').vec;
    if (Math.hypot(...b.normal) === 0)
      fail(s, 'hooks.syntax', 'Anchor normal must supply a nonzero axis.');
  },
  rotate: (s, b, v) => {
    requireUnit(v, s, 'rotate', ['plain', 'degree']);
    b.rotate = v.kind === 'vec3' ? v.value : Object.freeze([0, asNumber(v, s, 'rotate'), 0]);
  },
  enclosure: (s, b, v) => {
    const text = asText(v, s, 'enclosure');
    if (!ENCLOSURE_KINDS.has(text)) {
      fail(
        s,
        'hooks.syntax',
        `Invalid enclosure kind.`,
        peek(s, -1),
        docsHint('hooks'),
        choices(text, ENCLOSURE_KINDS),
      );
    }
    b.enclosureKind = text as HookEnclosureKind;
  },
  acoustic: (s, b, v) => {
    b.acousticProfile = asText(v, s, 'acoustic');
  },
  shelter: (s, b, v) => {
    b.shelterRatio = asNumber(v, s, 'shelter');
  },
  shape: (s, b, v) => {
    if (v.kind !== 'ref' || !ZONE_SHAPES.has(v.value)) {
      const suggestion = v.kind === 'ref' ? choices(v.value, [...ZONE_SHAPES]) : undefined;
      fail(s, 'hooks.syntax', `Invalid shape.`, peek(s, -1), docsHint('hooks'), suggestion);
    } else b.shape = v.value as HookZoneShape;
  },
  clip: (s, b, v) => {
    b.clip = asText(v, s, 'clip');
  },
  target: (s, b, v) => {
    b.target = asText(v, s, 'target');
  },
  frame: (s, b, v) => {
    b.frame = asNumber(v, s, 'frame');
  },
  size: (s, b, v) => {
    const vec = toVec3(v, s, 'size');
    b.sizeVec = vec.vec;
    b.space = vec.space;
  },
  from: (s, b, v) => {
    if (v.kind === 'number') b.fromNum = toSeconds(v);
    else {
      const vec = toVec3(v, s, 'from');
      b.fromVec = vec.vec;
      b.space = vec.space;
    }
  },
  to: (s, b, v) => {
    if (v.kind === 'number') b.toNum = toSeconds(v);
    else {
      const vec = toVec3(v, s, 'to');
      b.toVec = vec.vec;
      b.space = vec.space;
    }
  },
};

const readAtAttr = (state: ParseState, body: HookBodyData, val: HookAstValue): void => {
  if (val.kind !== 'number') {
    const vec = toVec3(val, state, 'at');
    body.atVec = vec.vec;
    body.space = vec.space;
    return;
  }
  const first = toSeconds(val);
  if (peek(state).value !== '..') {
    body.atNum = first;
    return;
  }
  take(state, '..');
  const endVal = readAstValue(state);
  if (endVal.kind !== 'number') fail(state, 'hooks.syntax', 'Expected upper bound after "..".');
  else {
    body.fromNum = first;
    body.toNum = toSeconds(endVal);
  }
};

type BodyKind = 'anchor' | 'volume' | 'cue' | 'meta' | 'zone';
const readBodyField = (state: ParseState, body: HookBodyData, declKind: BodyKind) => {
  const keyTok = readIdent(state, 'property name');
  if (keyTok.value === 'mc_block')
    fail(state, 'hooks.syntax', 'Use target { minecraft = "..."; }.', keyTok);
  if (keyTok.value === 'target' && peek(state).value === '{') {
    if (declKind !== 'anchor' && declKind !== 'volume')
      fail(state, 'hooks.syntax', 'Target requires an anchor or volume.');
    body.mcBlock = readMinecraftTarget(state, body.mcBlock);
    return;
  }
  take(state, '=');
  const val = readAstValue(state);
  if (keyTok.value === 'at') readAtAttr(state, body, val);
  else if (
    keyTok.value === 'bone' ||
    keyTok.value === 'room' ||
    keyTok.value === 'floor' ||
    keyTok.value === 'surface'
  ) {
    body.parent = Object.freeze({ kind: keyTok.value, id: asText(val, state, keyTok.value) });
  } else if (BODY_ATTRS[keyTok.value] && (keyTok.value !== 'target' || declKind === 'meta')) {
    BODY_ATTRS[keyTok.value]!(state, body, val);
  } else {
    const semi = peek(state);
    body.props.push(
      Object.freeze({ name: keyTok.value, value: val, span: spanFrom(state, keyTok, semi) }),
    );
  }
  take(state, ';');
};
export const readHookBody = (state: ParseState, declKind: BodyKind = 'anchor'): HookBodyData => {
  const defaultParent = state.parentStack.at(-1);
  const body: HookBodyData = {
    ...(defaultParent ? { parent: defaultParent } : {}),
    space: '3d',
    props: [],
    end: peek(state, -1),
  };
  if (peek(state).value === ';') {
    body.end = take(state, ';');
    return body;
  }
  take(state, '{');
  while (peek(state).value !== '}' && peek(state).kind !== 'eof') {
    readHookStatement(state, () => {
      readBodyField(state, body, declKind);
    });
  }
  body.end = take(state, '}');
  if (body.fromVec && body.sizeVec && !body.toVec) {
    body.toVec = Object.freeze([
      body.fromVec[0] + body.sizeVec[0],
      body.fromVec[1] + body.sizeVec[1],
      body.fromVec[2] + body.sizeVec[2],
    ]);
  }
  return body;
};

export const buildEnclosure = (body: HookBodyData): HookEnclosure | undefined => {
  if (!body.enclosureKind) return undefined;
  return Object.freeze({
    kind: body.enclosureKind,
    enclosed: body.enclosureKind === 'enclosed',
    ...(body.acousticProfile ? { acousticProfile: body.acousticProfile } : {}),
    ...(body.shelterRatio !== undefined ? { shelterRatio: body.shelterRatio } : {}),
  });
};
