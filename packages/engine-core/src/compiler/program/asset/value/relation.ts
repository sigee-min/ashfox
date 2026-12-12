import {
  assetNumberValue,
  assetVectorValue,
  AssetValueNumericLimitError,
  type AssetExactNumber,
  type AssetNumberValue,
  type AssetValue,
  type AssetVectorValue,
} from './contract';
import { assetExactProduct, assetExactSum, type AssetOperationResult } from './arithmetic';
import { designCallSignature, type DesignCallName, type DesignCallSignature } from './signatures';

type TexelsSignature = Extract<DesignCallSignature, { operation: 'convertTexels' }>;
type BoxOriginSignature = Extract<DesignCallSignature, { operation: 'alignBox' }>;
type MirrorSignature = Extract<DesignCallSignature, { operation: 'reflect' }>;

const fail = (message: string): AssetOperationResult<never> =>
  Object.freeze({
    ok: false,
    code: 'asset.value.invalid-call',
    message,
  });

const isTexelsInput = (args: readonly AssetValue[], signature: TexelsSignature): boolean => {
  const [point, second] = args;
  const [lengthType, densityType] = signature.inputs;
  if (
    args.length !== signature.inputs.length ||
    point?.kind !== 'number' ||
    second?.kind !== 'number'
  )
    return false;
  return (
    point.type === lengthType &&
    point.value.numerator >= 0n &&
    second.type === densityType &&
    second.value.denominator === 1n &&
    second.value.numerator > 0n
  );
};

const evaluateTexels = (
  args: readonly AssetValue[],
  signature: TexelsSignature,
): AssetOperationResult<AssetValue> => {
  if (!isTexelsInput(args, signature)) {
    return fail('texels requires a nonnegative length and positive integral pixels per unit.');
  }
  const point = args[0] as AssetNumberValue;
  const second = args[1] as AssetNumberValue;
  const texels = assetExactProduct(point.value, second.value, signature.type);
  if (!texels.ok) return texels;
  if (texels.value.denominator !== 1n) {
    return fail('texels conversion must land exactly on the pixel grid.');
  }
  return Object.freeze({ ok: true, value: assetNumberValue(texels.value) });
};

const boxOriginAxis = (
  p: AssetExactNumber,
  s: AssetExactNumber,
  a: AssetExactNumber,
): AssetOperationResult<AssetExactNumber> => {
  if (s.numerator <= 0n || a.numerator < 0n || a.numerator > a.denominator)
    return fail('box_origin requires positive dimensions and alignment ratios in [0, 1].');
  return assetExactSum(
    p,
    { numerator: -s.numerator * a.numerator, denominator: s.denominator * a.denominator },
    'unit',
  );
};

const isBoxOriginInput = (
  argCount: number,
  second: AssetValue | undefined,
  alignment: AssetValue | undefined,
  { inputs }: BoxOriginSignature,
): boolean =>
  argCount === inputs.length &&
  second?.kind === 'vector' &&
  second.type === inputs[1] &&
  alignment?.kind === 'vector' &&
  alignment.type === inputs[2];

const evaluateBoxOrigin = (
  point: AssetVectorValue,
  second: AssetValue | undefined,
  alignment: AssetValue | undefined,
  argCount: number,
  signature: BoxOriginSignature,
): AssetOperationResult<AssetValue> => {
  if (!isBoxOriginInput(argCount, second, alignment, signature)) {
    return fail('box_origin requires a point, positive size, and alignment ratios in [0, 1].');
  }
  const size = second as AssetVectorValue;
  const ratio = alignment as AssetVectorValue;
  const values: AssetNumberValue[] = [];
  for (let index = 0; index < 3; index += 1) {
    const entry = boxOriginAxis(
      point.values[index]!.value,
      size.values[index]!.value,
      ratio.values[index]!.value,
    );
    if (!entry.ok) return entry;
    values.push(assetNumberValue(entry.value));
  }
  return Object.freeze({
    ok: true,
    value: assetVectorValue(values, signature.type),
  });
};

const evaluateMirror = (
  name: DesignCallName,
  signature: MirrorSignature,
  point: AssetVectorValue,
  second: AssetValue | undefined,
  argCount: number,
): AssetOperationResult<AssetValue> => {
  const { axis, inputs, type } = signature;
  if (argCount !== inputs.length || second?.kind !== 'number' || second.type !== inputs[1]) {
    return fail(name + ' requires a unit point and explicit unit plane coordinate.');
  }
  const plane = second.value;
  const values: AssetNumberValue[] = [];
  for (let index = 0; index < 3; index += 1) {
    if (index !== axis) {
      values.push(point.values[index]!);
      continue;
    }
    const p = point.values[index]!.value;
    const reflected = assetExactSum(
      { numerator: 2n * plane.numerator, denominator: plane.denominator },
      { numerator: -p.numerator, denominator: p.denominator },
      'unit',
    );
    if (!reflected.ok) return reflected;
    values.push(assetNumberValue(reflected.value));
  }
  return Object.freeze({ ok: true, value: assetVectorValue(values, type) });
};

/** Exact, explicit construction relations; no fitting, rounding, or solver state. */
export const evaluateDesignCall = (
  name: DesignCallName,
  args: readonly AssetValue[],
): AssetOperationResult<AssetValue> => {
  try {
    const signature = designCallSignature(name);
    if (signature.operation === 'convertTexels') return evaluateTexels(args, signature);
    const [point, second, alignment] = args;
    if (point?.kind !== 'vector' || point.type !== signature.inputs[0]) {
      return fail(name + ' requires a unit point.');
    }
    if (signature.operation === 'alignBox') {
      return evaluateBoxOrigin(point, second, alignment, args.length, signature);
    }
    return evaluateMirror(name, signature, point, second, args.length);
  } catch (error) {
    return Object.freeze({
      ok: false,
      code:
        error instanceof AssetValueNumericLimitError
          ? 'asset.value.rational-limit'
          : 'asset.value.invalid-call',
      message: 'Design relation exceeds the exact value contract.',
    });
  }
};
