import { evalDesignBuiltin, type DesignValue } from '@ashfox/internal-contracts';
import {
  assetVectorValue,
  isAssetScalarUnit,
  type AssetNumberValue,
  type AssetScalarUnit,
  type AssetTypedCallExpression,
  type AssetValue,
} from './contract';
import { exactFailure, fail, succeed, type AssetOperationResult } from './binary';
import { valueFromExact } from './runtime';
import { assetVectorComponent, assetVectorType } from './types';

type CallName = AssetTypedCallExpression['name'];

const toDesignValue = (value: AssetValue): DesignValue => {
  if (value.kind === 'number') {
    return {
      kind: 'number',
      numerator: value.value.numerator,
      denominator: value.value.denominator,
      unit: value.value.unit,
    };
  }
  if (value.kind === 'boolean') return { kind: 'bool', value: value.value };
  if (value.kind === 'vector') return { kind: 'tuple', items: value.values.map(toDesignValue) };
  return value;
};

const fromDesignNumber = (
  value: Extract<DesignValue, { readonly kind: 'number' }>,
): AssetOperationResult<AssetNumberValue> => {
  const unit = value.unit as AssetScalarUnit;
  if (!isAssetScalarUnit(unit)) {
    return fail('asset.value.invalid-type', 'Call result unit is outside the closed value ABI.');
  }
  const number = valueFromExact({
    numerator: value.numerator,
    denominator: value.denominator,
    unit,
  });
  return number === null
    ? fail('asset.value.invalid-type', 'Plain arithmetic must produce an exact integer.')
    : succeed(number);
};

const fromDesignValue = (value: DesignValue): AssetOperationResult<AssetValue> => {
  if (value.kind === 'number') return fromDesignNumber(value);
  if (value.kind !== 'tuple') {
    return fail('asset.value.invalid-type', 'Call result is outside the closed value ABI.');
  }
  const numbers: AssetNumberValue[] = [];
  for (const item of value.items) {
    if (item.kind !== 'number') {
      return fail('asset.value.invalid-vector', 'Vector components must be numeric.');
    }
    const converted = fromDesignNumber(item);
    if (!converted.ok) return converted;
    numbers.push(converted.value);
  }
  const component = assetVectorComponent(numbers.map((entry) => entry.type));
  const type =
    component === null || component === 'plain' ? null : assetVectorType(numbers.length, component);
  return type === null
    ? fail('asset.value.invalid-vector', 'Vector arguments must use one supported shared unit.')
    : succeed(assetVectorValue(numbers, type));
};

export const evaluateAssetCall = (
  name: CallName,
  args: readonly AssetValue[],
): AssetOperationResult<AssetValue> => {
  const res = evalDesignBuiltin(name, args.map(toDesignValue));
  return res.ok ? fromDesignValue(res.value) : exactFailure(res.error, res.message);
};
