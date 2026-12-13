import assert from 'node:assert/strict';
import { compileDirectoryWorkspace } from '../../src';
import { prepareDirectorySound } from '../../src/compiler/directory/sound';

const entryPath = 'assets/sounds/click.ashfox';
const kitPath = 'assets/module/kit.ashfox';
const configuration = JSON.stringify({
  format: 'ashfox-workspace',
  version: 1,
  name: 'sound_refs',
  packages: [
    {
      name: 'sounds',
      root: 'assets',
      manifest: {
        format: 'ashfox-package',
        version: 1,
        dependencies: [],
        entries: [{ name: 'click', path: 'sounds/click.ashfox' }],
        modules: [{ subpath: './kit', path: 'module/kit.ashfox' }],
      },
    },
  ],
  include: ['assets/**/*.ashfox'],
  ignore: [],
  build: { directory: 'dist/build' },
  exports: [],
});

const entry = `ashfox 1
sound click {
  import "../module/kit.ashfox" as fx;
  profile = ui; duration = 100ms; seed = 7;
  voice tail : noise {
    color = pink;
    duck { by = fx.hit; amount = 35%; release_ms = 30ms; }
    gain { env = ad; attack = 0ms; peak = 0.4; }
  }
  seq main {
    step attack { voice = fx.hit; at = 0s; duration = 60ms; }
    step decay { voice = tail; at = 0s; duration = 80ms; }
  }
  seq layer = fx.extra;
  master { peak = -2db; }
}`;

const kit = `ashfox 1
module kit {
  export voice hit : noise {
    color = white;
    gain { env = ad; attack = 0ms; peak = 0.5; }
  }
  export seq extra {
    step hit { voice = hit; at = 10ms; duration = 50ms; }
  }
}`;

const compile = (entrySource = entry, kitSource = kit) =>
  compileDirectoryWorkspace(configuration, [
    { path: entryPath, source: entrySource },
    { path: kitPath, source: kitSource },
  ]);

const precise = entry.replace('100ms', '100.000000000000001ms');
const worker = prepareDirectorySound(
  new Map([
    [entryPath, { path: entryPath, source: precise }],
    [kitPath, { path: kitPath, source: kit.replace('50ms', '50.000000000000001ms') }],
  ]),
  entryPath,
).resolvedRecipe;
assert.equal(worker.duration, 0.1);
assert.deepEqual(JSON.parse(JSON.stringify(worker)), worker);
assert.equal(compile(entry, kit.replace('50ms', '19.99999999999999999ms')).ok, false);

const valid = compile();
assert.ok(valid.ok, valid.ok ? undefined : JSON.stringify(valid.diagnostics));
const product = valid.products[0];
assert.equal(product?.kind, 'sound');
assert.equal(product.sounds.length, 2);

for (const [result, file, line, column, offset] of [
  [compile(entry.replace('voice = fx.hit;', 'voice = fx.hit.typo;')), entryPath, 11, 16, 287],
  [compile(entry.replace('by = fx.hit;', 'by = fx.hit.typo;')), entryPath, 7, 5, 151],
  [compile(entry, kit.replace('voice = hit;', 'voice = fx.hit.typo;')), kitPath, 8, 13, 156],
  [
    compile(
      entry.replace('voice = fx.hit;', 'voice = fx.hit.typo;'),
      kit.replace('module kit {', 'module kit { export design hit { typo: string = "hit"; }'),
    ),
    entryPath,
    11,
    16,
    287,
  ],
] as const) {
  const point = { offset, line, column };
  assert.equal(result.ok, false, `accepted extra path segment in ${file}:${line}`);
  assert.deepEqual(
    result.diagnostics.map(({ code, file, location }) => ({ code, file, location })),
    [
      {
        code: 'sound.invalid',
        file,
        location: { file, line, column, span: { start: point, end: point } },
      },
    ],
  );
  assert.match(result.diagnostics[0]!.message, /fx\.hit\.typo/u);
}

const collisionRecipe = (name: string, alias: string, occupied: readonly string[]) => {
  const locals = [name, ...occupied];
  const imported = `${alias}.${name}`;
  const source = `ashfox 1
sound click {
  import "../module/kit.ashfox" as ${alias};
  profile = ui; duration = 100ms; seed = 7;
  ${locals
    .map(
      (id) => `voice ${id} : noise {
    color = pink;
    gain { env = ad; attack = 0ms; peak = 0.4; }
  }`,
    )
    .join('\n')}
  seq main {
    ${[...locals, imported, imported]
      .map((id, i) => `step s${i} { voice = ${id}; at = 0s; duration = 60ms; }`)
      .join('\n')}
  }
  master { peak = -2db; }
}`;
  const files = new Map([
    [entryPath, { path: entryPath, source }],
    [kitPath, { path: kitPath, source: kit.replaceAll(/\bhit\b/gu, name) }],
  ]);
  return prepareDirectorySound(files, entryPath).resolvedRecipe;
};

const longest = 'a'.repeat(32);
for (const [name, alias, occupied, expected] of [
  ['hit', 'fx', ['fx_hit', 'fx_hit_2'], 'fx_hit_3'],
  [longest, 'fx', [], `fx_${longest.slice(0, 29)}`],
  [longest, longest, [], `${longest.slice(0, 30)}_2`],
  ['hit', '_FX', [], 'v_fx_hit'],
] as const) {
  const recipe = collisionRecipe(name, alias, occupied);
  const voices = recipe.voices as { id: string }[];
  const sequences = recipe.sequences as { steps: { voice: string }[] }[];
  assert.deepEqual(
    voices.map(({ id }) => id),
    [name, ...occupied, expected],
  );
  assert.deepEqual(
    sequences[0]!.steps.map(({ voice }) => voice),
    [name, ...occupied, expected, expected],
  );
}
assert.throws(() => collisionRecipe(longest + 'a', 'fx', []), /invalid or duplicate identifier/u);

const layeredKit = `ashfox 1
module kit {
  params { level = 0.5; }
  export voice trigger : noise {
    color = white;
    gain { env = ad; attack = 0ms; peak = level; }
  }
  export voice tail : noise {
    color = pink;
    duck { by = trigger; amount = 35%; release_ms = 30ms; }
    gain { env = ad; attack = 0ms; peak = level; }
  }
  export seq layer {
    step decay { voice = tail; at = 0s; duration = 80ms; }
    step attack { voice = trigger; at = 0s; duration = 60ms; }
  }
}`;

const layeredEntry = (first: string, second: string) => `ashfox 1
sound click {
  import "../module/kit.ashfox" as soft { level = 0.2; }
  import "../module/kit.ashfox" as loud { level = 0.4; }
  profile = ui; duration = 100ms; seed = 7;
  seq a = ${first}.layer;
  seq b = ${second}.layer;
  master { peak = -2db; }
}`;

for (const [first, second, a, b] of [
  ['soft', 'loud', 0.2, 0.4],
  ['loud', 'soft', 0.4, 0.2],
] as const) {
  const source = layeredEntry(first, second);
  const result = compile(source, layeredKit);
  assert.ok(result.ok, result.ok ? undefined : JSON.stringify(result.diagnostics));
  const files = new Map([
    [entryPath, { path: entryPath, source }],
    [kitPath, { path: kitPath, source: layeredKit }],
  ]);
  const { resolvedRecipe } = prepareDirectorySound(files, entryPath);
  const tail = `${second}_tail`;
  const trigger = `${second}_trigger`;
  assert.partialDeepStrictEqual(resolvedRecipe, {
    sequences: [
      { id: 'a', steps: [{ voice: 'tail' }, { voice: 'trigger' }] },
      { id: 'b', steps: [{ voice: tail }, { voice: trigger }] },
    ],
    voices: [
      { id: 'tail', gain: { peak: a }, duck: { by: 'trigger' } },
      { id: 'trigger', gain: { peak: a } },
      { id: tail, gain: { peak: b }, duck: { by: trigger } },
      { id: trigger, gain: { peak: b } },
    ],
  });
}

const invalid = compile(layeredEntry('soft', 'loud').replace('0.4;', '1ms;'), layeredKit);
assert.equal(invalid.ok, false);
assert.match(invalid.diagnostics[0]!.message, /unit "ms" is invalid for raw/u);

// Count traversal of source, resolved and worker branches separately from
// playback instances. The parser's assignment records don't carry step ids.
const measureLayers = (layers: number, steps: number) => {
  const root = entry.replace(
    /voice tail[\s\S]*?seq layer = fx.extra;/u,
    Array.from({ length: layers }, (_, i) => `seq layer${i} = fx.extra;`).join(' '),
  );
  const moduleSource = kit.replace(
    /step hit [^}]*\}/u,
    Array.from(
      { length: steps },
      (_, i) =>
        `step probe${i} { voice = hit; at = ${i * 30}ms; duration = 20.000000000000001ms; }`,
    ).join(' '),
  );
  const files = new Map([
    [entryPath, { path: entryPath, source: root.replace('100ms', '1s') }],
    [kitPath, { path: kitPath, source: moduleSource }],
  ]);
  const branches = new Set<object>();
  let visits = 0;
  const entries = Object.entries;
  Object.entries = new Proxy(entries, {
    apply(target, receiver, args) {
      const [item] = args;
      if (typeof item?.id === 'string' && item.id.startsWith('probe')) {
        visits++;
        branches.add(item);
      }
      return Reflect.apply(target, receiver, args);
    },
  });
  try {
    if (layers > 32 || steps > 32) {
      assert.throws(
        () => prepareDirectorySound(files, entryPath),
        layers > 32
          ? /recipe.sequences: expected 1\.\.32 entries; received 33/u
          : /recipe.sequences\[0\].steps: expected 1\.\.32 entries; received 33/u,
      );
    } else if (layers * steps > 256) {
      assert.throws(() => prepareDirectorySound(files, entryPath), /expanded instance limit 256/u);
    } else {
      const { resolvedRecipe } = prepareDirectorySound(files, entryPath);
      const sequences = resolvedRecipe.sequences as { id: string; steps: object[] }[];
      assert.equal(new Set(sequences.map((s) => s.steps)).size, 1);
      const expected = Array.from({ length: steps }, (_, i) => ({
        id: 'probe' + i,
        voice: 'hit',
        at: (i * 30) / 1000,
        duration: 0.02,
      }));
      assert.deepEqual(
        sequences,
        Array.from({ length: layers }, (_, i) => ({ id: 'layer' + i, start: 0, steps: expected })),
      );
      assert.deepEqual(JSON.parse(JSON.stringify(resolvedRecipe)), resolvedRecipe);
    }
    return { visits, branches: branches.size };
  } finally {
    Object.entries = entries;
  }
};
for (const layers of [32, 33]) {
  for (const steps of [32, 33]) {
    const counts = measureLayers(layers, steps);
    if (layers === 32 && steps === 32) {
      assert.ok(counts.visits > 0 && counts.visits <= 5 * steps, JSON.stringify(counts));
      assert.ok(counts.branches <= 3 * steps, JSON.stringify(counts));
    } else assert.deepEqual(counts, { visits: 0, branches: 0 });
  }
}
for (const steps of [1, 32]) {
  const single = measureLayers(1, steps);
  assert.ok(single.visits > 0);
  assert.deepEqual(measureLayers(steps === 1 ? 32 : 2, steps), single);
}
