import assert from 'node:assert/strict';
import { parseHooksSource, validateHooksUnit } from '../../src/hooks';
import { convertHookNumber } from '../../src/hooks/units';
import { SourceInputError } from '../../src/project/source/failure';
import { emitGodotHookSchemas } from '../../src/sdk/godot/hookSchemas';
import { emitThreeHookSchemas } from '../../src/sdk/three/hookSchemas';
import { emitUnityHookSchemas } from '../../src/sdk/unity/hookSchemas';

const parseField = (type: string, fallback?: string, assigned?: string) =>
  parseHooksSource(
    `ashfox 1
model probe {
  schema Probe : anchor { field value : ${type}${fallback ? ` = ${fallback}` : ''}; }
  anchor first : Probe { at = (0u, 0u, 0u); ${assigned ? `value = ${assigned};` : ''} }
  anchor second : Probe { at = (1u, 0u, 0u); ${assigned ? `value = ${assigned};` : ''} }
}`,
    'probe.ashfox',
  );

const compileField = (type: string, fallback?: string, assigned?: string) => {
  const parsed = parseField(type, fallback, assigned);
  assert.equal(parsed.ok, true, JSON.stringify(parsed.diagnostics));
  const { document, diagnostics } = validateHooksUnit(parsed.unit);
  return {
    codes: [...new Set(diagnostics.map((d) => d.code))],
    tokens: [...new Set(diagnostics.map((d) => d.token))],
    values: document.anchors.map((a) => a.props.value),
    schemas: parsed.unit.schemas,
  };
};

// 1. Equivalent literals compile to one value, whether assigned or defaulted, in both directions.
// `1.001s` and `0.0003ms` are not exact under binary multiplication/division by 1000.
for (const [type, literals, expected] of [
  ['second', ['250ms', '0.25s', '0.25'], 0.25],
  ['ms', ['0.25s', '250ms', '250'], 250],
  ['hz', ['1.5khz', '1500hz', '1500'], 1500],
  ['khz', ['1500hz', '1.5khz', '1.5'], 1.5],
  ['ms', ['1.001s', '1001ms'], 1001],
  ['second', ['0.0003ms', '0.0000003s'], 3e-7],
  ['second', ['-250ms', '-0.25s'], -0.25],
  ['second', ['0ms', '-0ms', '0s'], 0],
] as const) {
  const sdk = new Set<string>();
  for (const literal of literals) {
    const assigned = compileField(type, undefined, literal);
    assert.deepEqual(assigned.codes, [], `${type} = ${literal}`);
    assert.deepEqual(assigned.values, [expected, expected], `${type} = ${literal}`);
    const defaulted = compileField(type, literal);
    assert.deepEqual(defaulted.codes, [], `${type} default ${literal}`);
    assert.deepEqual(defaulted.values, [expected, expected], `${type} default ${literal}`);
    sdk.add(
      [emitThreeHookSchemas, emitUnityHookSchemas, emitGodotHookSchemas]
        .map((emit) => [emit(defaulted.schemas)].flat().join('\n'))
        .join('\n'),
    );
  }
  assert.equal(sdk.size, 1, `${type} defaults must emit one SDK contract`);
  assert.ok([...sdk][0]!.includes(`@default ${expected} `), `${type} SDK default`);
}

// 2. Bounds decisions use the declared unit on both edges, for unit-bearing bounds as well.
for (const [type, inside, outside] of [
  ['second(0..1)', ['0ms', '250ms', '1000ms', '1s'], ['1001ms', '1.001s', '-1ms']],
  ['second(0ms..1000ms)', ['0.25s', '1000ms', '1'], ['1001ms', '1.001s', '-0.001s']],
  ['ms(100..1001)', ['0.1s', '1.001s', '1001ms'], ['0.099s', '99ms', '1.002s']],
  ['hz(20..1500)', ['0.02khz', '1.5khz'], ['0.019khz', '1.501khz', '1501hz']],
  ['khz(20hz..1500hz)', ['20hz', '1.5khz'], ['19hz', '1501hz', '1.501khz']],
] as const) {
  for (const literal of inside) {
    assert.deepEqual(compileField(type, undefined, literal).codes, [], `${type} = ${literal}`);
    assert.deepEqual(compileField(type, literal).codes, [], `${type} default ${literal}`);
  }
  for (const literal of outside) {
    for (const result of [compileField(type, undefined, literal), compileField(type, literal)]) {
      assert.deepEqual(result.codes, ['hooks.out-of-range'], `${type} rejects ${literal}`);
      assert.deepEqual(result.tokens, ['value']);
    }
    assert.deepEqual(compileField(type, undefined, literal).values, [undefined, undefined]);
  }
}

// 3. Cross-dimension literals stay rejected for assignments, defaults, and range bounds.
for (const [type, literal] of [
  ['second', '250hz'],
  ['khz', '250ms'],
  ['unit', '1b'],
] as const) {
  for (const result of [compileField(type, undefined, literal), compileField(type, literal)]) {
    assert.deepEqual(result.codes, ['hooks.invalid-property-unit'], `${type} rejects ${literal}`);
  }
}
const badBound = parseField('second(0s..5hz)', '1s');
assert.equal(badBound.ok, false);
assert.equal(badBound.diagnostics[0]!.code, 'hooks.invalid-unit');
assert.equal(badBound.diagnostics[0]!.token, '5hz');

// 4. Precision-sensitive decimal literals round once in the declared unit (assignments, defaults, bounds).
for (const literal of ['1.0000000000000001s', '1000.0000000000001ms'] as const) {
  const assigned = compileField('ms(1000.0000000000001ms..1001ms)', undefined, literal);
  assert.deepEqual(assigned.codes, [], `ms bound accepts ${literal}`);
  assert.deepEqual(assigned.values, [1000.0000000000001, 1000.0000000000001]);
  const defaulted = compileField('ms(1000.0000000000001ms..1001ms)', literal);
  assert.deepEqual(defaulted.codes, [], `ms bound default accepts ${literal}`);
  assert.deepEqual(defaulted.values, [1000.0000000000001, 1000.0000000000001]);
}
for (const literal of ['1.0000000000000001s', '1000.0000000000001ms'] as const) {
  assert.deepEqual(
    compileField('ms(1.0000000000000001s..1.001s)', undefined, literal).codes,
    [],
    `converted ms bound accepts ${literal}`,
  );
}
for (const literal of ['1s', '1000ms'] as const) {
  assert.deepEqual(
    compileField('ms(1.0000000000000001s..1.001s)', undefined, literal).codes,
    ['hooks.out-of-range'],
    `converted ms bound rejects ${literal}`,
  );
  assert.deepEqual(
    compileField('ms(1000.0000000000001ms..1001ms)', literal).codes,
    ['hooks.out-of-range'],
    `ms bound default rejects ${literal}`,
  );
}

// 5. Non-finite normalized bounds, defaults, and assignments are rejected before schema emission.
const overflowSeconds = `1${'0'.repeat(306)}s`;
const overflowUpperBound = parseField(`ms(0ms..${overflowSeconds})`);
assert.equal(overflowUpperBound.ok, false);
assert.equal(overflowUpperBound.diagnostics[0]!.code, 'hooks.out-of-range');
const overflowLowerBound = parseField(`ms(-${overflowSeconds}..0ms)`);
assert.equal(overflowLowerBound.ok, false);
assert.equal(overflowLowerBound.diagnostics[0]!.code, 'hooks.out-of-range');
const overflowDefault = parseField('ms', overflowSeconds);
assert.equal(overflowDefault.ok, false);
assert.equal(overflowDefault.diagnostics[0]!.code, 'hooks.out-of-range');
const overflowAssigned = compileField('ms', undefined, overflowSeconds);
assert.deepEqual(overflowAssigned.codes, ['hooks.invalid-property-type']);
assert.deepEqual(overflowAssigned.values, [undefined, undefined]);

// 6. Unity SDK emits valid C# float literals when scaling moves bounds or defaults into exponent form.
const exponentSeconds = `1${'0'.repeat(18)}s`;
const exponentSchema = compileField(`ms(0ms..${exponentSeconds})`, exponentSeconds);
assert.deepEqual(exponentSchema.codes, []);
const unityCs = emitUnityHookSchemas(exponentSchema.schemas).join('\n');
assert.ok(unityCs.includes('[global::UnityEngine.Range(0.0f, 1e+21f)]'), unityCs);
assert.ok(unityCs.includes('= 1e+21f;'), unityCs);
assert.ok(!unityCs.includes('1e+21.0f'), unityCs);

// 7. Unity SDK rejects finite JS values that exceed C# 32-bit float range (CS0594) for defaults and bounds.
const unityOverflowSeconds = `1${'0'.repeat(36)}s`;
const unityOverflowDefault = compileField('ms', unityOverflowSeconds);
const unityOverflowUpper = compileField(`ms(0ms..${unityOverflowSeconds})`, '0ms');
const unityOverflowLower = compileField(`ms(-${unityOverflowSeconds}..0ms)`, '0ms');
const baseSchema = unityOverflowDefault.schemas[0]!;
const baseField = baseSchema.fields[0]!;
const withFieldType = (type: typeof baseField.type) => [
  { ...baseSchema, fields: [{ ...baseField, type, defaultValue: undefined }] },
];
for (const [label, schemas] of [
  ['default', unityOverflowDefault.schemas],
  ['upper range bound', unityOverflowUpper.schemas],
  ['lower range bound', unityOverflowLower.schemas],
  ['min-only bound', withFieldType({ kind: 'float', min: 1e39 })],
  ['max-only bound', withFieldType({ kind: 'float', max: 1e39 })],
] as const) {
  assert.throws(
    () => emitUnityHookSchemas(schemas),
    (error: unknown) => {
      assert.ok(error instanceof SourceInputError, `${label} throws SourceInputError`);
      assert.equal(error.diagnostics[0]!.code, 'hooks.out-of-range');
      assert.equal(error.diagnostics[0]!.file, 'probe.ashfox');
      assert.match(error.diagnostics[0]!.message, /1e\+39/);
      return true;
    },
    `${label} rejected by Unity float representability check`,
  );
}
assert.deepEqual(unityOverflowDefault.codes, []);
assert.deepEqual(unityOverflowUpper.codes, []);
assert.deepEqual(unityOverflowLower.codes, []);

// 8. Conversion handles raw decimal strings and magnitudes whose decimal form already carries an exponent.
assert.equal(convertHookNumber('1.0000000000000001', 'second', 'ms'), 1000.0000000000001);
assert.equal(convertHookNumber(1e-7, 'ms', 'second'), 1e-10);
assert.equal(convertHookNumber(1e21, 'second', 'ms'), 1e24);
assert.equal(convertHookNumber(1, 'block', 'unit'), undefined);
