import assert from 'node:assert/strict';
import {
  evalOptionalScalar,
  type HirIssue,
  type ScalarCandidates,
} from '../../../src/compiler/program/asset/hirValues';
import type { ProgramExpr } from '../../../src/project/program/syntax/contract';
import { sourceSpan } from '../../../src/project/source/lexer';
import { compileWorkspace, rig, root } from './parserfixture';

const span = sourceSpan('2s', 0, 2);
const state = { path: 'fern.ashfox' };
const probe = (unit: 'unit' | 'ratio' | 'second', types: ScalarCandidates) => {
  const errors: Parameters<HirIssue>[] = [];
  let reads = 0;
  const value = evalOptionalScalar(
    { issue: (...args) => errors.push(args) },
    state,
    {
      kind: 'property',
      name: 'stride',
      span,
      get value(): ProgramExpr {
        reads++;
        return {
          kind: 'number',
          numerator: 2n,
          denominator: 1n,
          unit,
          rawUnit: unit,
          text: '2',
          span,
        };
      },
    },
    types,
  );
  return { value, errors, reads };
};

assert.equal(evalOptionalScalar({ issue: assert.fail }, state, undefined, ['unit']), undefined);
const failed = probe('second', ['unit']);
assert.equal(failed.reads, 1);
assert.equal(failed.value, undefined);
assert.equal(failed.errors.length, 1);
assert.deepEqual(probe('second', ['unit', 'ratio']), { ...failed, reads: 2 });
assert.deepEqual(probe('unit', ['unit', 'ratio']), {
  value: 2,
  errors: [],
  reads: 1,
});
assert.deepEqual(probe('ratio', ['unit', 'ratio']), {
  value: 2,
  errors: [],
  reads: 2,
});

const compile = (weight: string, decay: string) => {
  const source = rig.replace(
    '    track chest.rotation',
    `
    layer fern_flutter : additive {
      weight = ${weight};
      track chest.rotation { key 0s = (0deg, 0deg, 0deg) step; }
    }
    recoil chest { at = 0.1s; impulse = (1deg, 0deg, 0deg); decay = ${decay}; }
    track chest.rotation`,
  );
  const result = compileWorkspace(root, { rig: source });
  return result.ok
    ? []
    : result.diagnostics.map(({ span }) => source.slice(span.start.offset, span.end.offset));
};

assert.deepEqual(compile('0', '0.2s'), []);
assert.deepEqual(compile('2s', '0.2s'), ['2s']);
assert.deepEqual(compile('1', '3deg'), ['3deg']);
assert.deepEqual(compile('unknown_alpha + unknown_beta', '0.2s'), ['unknown_alpha']);
