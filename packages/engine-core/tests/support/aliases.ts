import assert from 'node:assert/strict';
import {
  createDeclarationImports,
  declFailure,
  literalExpression,
  readDeclaration,
} from '@ashfox/internal-contracts';

type Parse = (source: string) => {
  readonly diagnostics: readonly {
    readonly actual?: string;
    readonly suggestions?: readonly string[];
  }[];
};
const imports = (names: string[]) =>
  names.map((name) => `import "./kit.ashfox" as ${name};`).join(' ');
const preset = (id: number, names: string[]) =>
  `export design Forge${id} : ambience_preset { layers=[${names.map((name) => `{ sound=${name}; radius=(1,10); gain=0.5; stages=[day]; }`).join(',')}]; }`;
const unit = (body: string) => `ashfox 1 module test { ${body} }`;

// Observe both a regression to full Set iteration and visits through length buckets.
const measured = (check: () => ReturnType<Parse>) => {
  const prototype = Object.getPrototypeOf(createDeclarationImports());
  const eligible: (length: number) => Iterable<unknown> = prototype.eligible;
  const original = globalThis.Uint32Array;
  let visits = 0,
    cells = 0;
  prototype.eligible = function* (length: number) {
    for (const item of eligible.call(this, length)) {
      visits++;
      yield item;
    }
  };
  prototype[Symbol.iterator] = function* () {
    for (const name of Set.prototype.values.call(this)) {
      visits++;
      yield name;
    }
  };
  globalThis.Uint32Array = new Proxy(original, {
    construct(target, args) {
      const row = Reflect.construct(target, args);
      cells += row.length;
      return row;
    },
  });
  try {
    const { diagnostics } = check();
    return { diagnostics, visits, cells };
  } finally {
    globalThis.Uint32Array = original;
    prototype.eligible = eligible;
    delete prototype[Symbol.iterator];
  }
};

export const checkAliasSuggestions = (parse: Parse) => {
  for (const [prefix, suffix] of [
    ['', 'v'],
    ['', 'v'.repeat(10000)],
    ['a'.repeat(3000), 'v'],
  ] as const) {
    const aliases = ['firax', 'fiar', 'fir', 'fire'].map((name) => prefix + name);
    const actual = prefix + 'fira.' + suffix;
    const result = measured(() => parse(unit(imports(aliases) + preset(1, [actual]))));
    assert.equal(result.diagnostics[0]?.actual, actual);
    assert.deepEqual(
      result.diagnostics[0]?.suggestions,
      aliases.slice(0, 3).map((name) => name + '.' + suffix),
    );
    assert.equal(result.visits, 4);
    assert.ok(result.cells > 0 && result.cells <= (prefix ? 60 : 57), String(result.cells));
  }
  const miss = ['fira.v'];
  const late = parse(unit(preset(1, miss) + imports(['fire']) + preset(2, miss)));
  assert.deepEqual(
    late.diagnostics.filter((d) => d.actual === 'fira.v').map((d) => d.suggestions ?? []),
    [[], ['fire.v']],
  );
  assert.deepEqual(parse(unit(preset(1, miss))).diagnostics[0]?.suggestions ?? [], []);
  const many = imports(Array.from({ length: 100 }, (_, i) => 'unrelated_alias_' + i));
  const result = measured(() => parse(unit(many + preset(1, ['x.v', 'y.v', 'x.v']))));
  assert.deepEqual(
    result.diagnostics.map((d) => d.actual),
    ['x.v', 'y.v', 'x.v'],
  );
  assert.equal(result.visits, 0);
  assert.equal(result.cells, 0);
};

// The full scale fixture exceeds the source length cap. Feed its parsed lists
// directly to the same reader used by both parsers.
const scope = createDeclarationImports();
for (let i = 0; i < 2000; i++) scope.add('unrelated_alias_' + i);
const { span } = literalExpression('');
{
  const code = 'design.invalid-declaration';
  const expected = { type: 'schema', allowed: [] };
  const actual = 'missing';
  const generated = declFailure(code, undefined, span, { expected, actual });
  const parsed = readDeclaration(actual, { span, entries: [] }, { schemas: {}, imports: scope });
  assert.deepEqual(parsed.diagnostics, [generated]);
  assert.equal(generated.message, 'Expected schema, got missing.');
  assert.equal(declFailure(code, 'Unknown schema.', span).message, 'Unknown schema.');
  void (() => {
    // @ts-expect-error Generated summaries require details.
    declFailure(code, undefined, span);
    // @ts-expect-error Missing expectation.
    declFailure(code, undefined, span, { actual });
    // @ts-expect-error Missing actual value.
    declFailure(code, undefined, span, { expected });
  });
}
const type = { kind: 'list', of: { kind: 'ref', target: 'export' }, maxItems: 64 } as const;
const schema = {
  id: 'preset',
  since: 1,
  doc: 'test',
  fields: { layers: { type, optional: false, doc: 'layers' } },
} as const;
for (const distinct of [false, true]) {
  const result = measured(() => {
    const diagnostics = Array.from({ length: 10 }, (_, i) => {
      const elements = Array.from({ length: 64 }, (_, j) =>
        literalExpression(distinct ? `x${64 * i + j}.v` : 'x.v'),
      );
      const value = { kind: 'list', elements, span } as const;
      return readDeclaration(
        schema,
        { span, entries: [{ key: 'layers', value, span }] },
        { schemas: {}, imports: scope },
      ).diagnostics;
    }).flat();
    return { diagnostics };
  });
  assert.equal(result.diagnostics.length, 640);
  assert.equal(result.visits, 0);
  assert.equal(result.cells, 0);
}
