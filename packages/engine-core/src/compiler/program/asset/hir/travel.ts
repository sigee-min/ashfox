import type { LoadWindow, MotionSource } from '../../../../animation/contract';
import type { AssetPropertyDecl, AssetValueType } from '../../../../project/program/asset/contract';
import type { ProgramExpr } from '../../../../project/program/syntax/contract';
import { toFloat, type TypedRigContract } from '../ir';
import { nameValue, type LowerScope } from './scope';

const tuple = (expr: ProgramExpr, count: number) => {
  if (expr.kind !== 'vector' || expr.values.length !== count)
    throw new RangeError('Expected a travel tuple with ' + count + ' fields.');
  return expr.values;
};
const scalar = (s: LowerScope, expr: ProgramExpr, type: AssetValueType = 'ratio') => {
  const number = s.eval(expr, type);
  if (number?.kind !== 'number' || !Number.isFinite(toFloat(number)))
    throw new RangeError('Expected a finite ' + type + ' in travel.');
  return toFloat(number);
};
const angle = (s: LowerScope, e: ProgramExpr) => (scalar(s, e, 'degree') * Math.PI) / 180;
const interval = (s: LowerScope, a: ProgramExpr, b: ProgramExpr) => {
  const start = scalar(s, a),
    end = scalar(s, b);
  if (start < 0 || end > 1 || end <= start)
    throw new RangeError('Contact requires 0 <= start < end <= 1.');
  return { start, end };
};

function patch(s: LowerScope, rig: TypedRigContract, args: readonly ProgramExpr[]): MotionSource {
  const joint = nameValue(args[0]!);
  const width = scalar(s, args[1]!, 'unit'),
    depth = scalar(s, args[2]!, 'unit'),
    heading = angle(s, args[3]!);
  if (!joint || !Object.hasOwn(rig.joints, joint) || width <= 0 || depth <= 0)
    throw new RangeError('A patch requires a bound joint and positive width and depth.');
  let until = 0;
  const loads = args.slice(4).map((row): LoadWindow => {
    const t = tuple(row, 4),
      window = interval(s, t[0]!, t[1]!);
    if (window.start < until) throw new RangeError('Patch slip intervals overlap.');
    until = window.end;
    return {
      ...window,
      joint,
      weight: 1,
      slip: [scalar(s, t[2]!, 'unit'), 0, scalar(s, t[3]!, 'unit')],
    };
  });
  return { kind: 'patch', width, depth, heading, loads };
}

function chain(s: LowerScope, rig: TypedRigContract, args: readonly ProgramExpr[]): MotionSource {
  const id = nameValue(args[0]!);
  const joints = id && Object.hasOwn(rig.chains, id) ? rig.chains[id]!.joints : undefined;
  const wavelength = scalar(s, args[1]!),
    amplitude = angle(s, args[2]!),
    direction = scalar(s, args[3]!);
  const anchored = s.eval(args[4]!, 'bool');
  if (
    !joints ||
    joints.length < 2 ||
    wavelength <= 0 ||
    Math.abs(direction) !== 1 ||
    anchored?.kind !== 'boolean'
  )
    throw new RangeError(
      'Expected a chain, positive relative wavelength, angle, signed direction (+1 or -1) and anchored flag.',
    );
  for (const j of joints)
    if (!rig.joints[j]?.channels.includes('rotation'))
      throw new RangeError('Chain joint requires rotation: ' + j);
  const loads = args.slice(5).map((row): LoadWindow => {
    const t = tuple(row, 4),
      joint = nameValue(t[0]!),
      weight = scalar(s, t[3]!);
    if (!joint || !joints.includes(joint) || weight <= 0)
      throw new RangeError('Load must select a chain joint with positive weight.');
    return { ...interval(s, t[1]!, t[2]!), joint, weight, slip: [0, 0, 0] };
  });
  if (!anchored.value && !loads.length)
    throw new RangeError('Mobile chain requires loaded contacts.');
  return {
    kind: 'chain',
    joints,
    wavelength,
    amplitude,
    direction,
    anchored: anchored.value,
    loads,
  };
}

export function readMotionSource(
  s: LowerScope,
  rig: TypedRigContract,
  prop?: AssetPropertyDecl,
): MotionSource | undefined {
  if (!prop) return;
  try {
    const expr = prop.value;
    if (expr.kind === 'call') {
      const { name, args } = expr;
      if (name === 'patch' && args.length >= 5) return patch(s, rig, args);
      if (name === 'chain_wave' && args.length >= 5) return chain(s, rig, args);
      if (name === 'flight' && args.length >= 2)
        return {
          kind: 'flight',
          keys: args.map((row) => {
            const t = tuple(row, 5);
            return {
              phase: scalar(s, t[0]!),
              translation: [
                scalar(s, t[1]!, 'unit'),
                scalar(s, t[2]!, 'unit'),
                scalar(s, t[3]!, 'unit'),
              ],
              radians: angle(s, t[4]!),
            };
          }),
        };
    }
    throw new RangeError('Travel requires flight keys, a finite patch or a loaded chain wave.');
  } catch (error) {
    if (!(error instanceof RangeError)) throw error;
    s.badProp(prop.span, error.message);
  }
}
