import assert from 'node:assert/strict';
import { compileDirectoryWorkspace } from '../../src';
import { prepareDirectorySound } from '../../src/compiler/directory/sound';

const entryPath = 'assets/sounds/click.ashfox';
const kitPath = 'assets/module/kit.ashfox';
const configuration = JSON.stringify({
  format: 'ashfox-workspace',
  version: 2,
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

const valid = compile();
assert.ok(valid.ok, valid.ok ? undefined : JSON.stringify(valid.diagnostics));
const product = valid.products[0];
assert.equal(product?.kind, 'sound');
assert.equal(product.sounds.length, 2);

for (const [result, file, line, column] of [
  [compile(entry.replace('voice = fx.hit;', 'voice = fx.hit.typo;')), entryPath, 11, 16],
  [compile(entry.replace('by = fx.hit;', 'by = fx.hit.typo;')), entryPath, 7, 5],
  [compile(entry, kit.replace('voice = hit;', 'voice = fx.hit.typo;')), kitPath, 8, 13],
  [
    compile(
      entry.replace('voice = fx.hit;', 'voice = fx.hit.typo;'),
      kit.replace('module kit {', 'module kit { export design hit { typo: string = "hit"; }'),
    ),
    entryPath,
    11,
    16,
  ],
] as const) {
  assert.equal(result.ok, false, `accepted extra path segment in ${file}:${line}`);
  assert.deepEqual(
    result.diagnostics.map(({ code, file, location }) => ({ code, file, location })),
    [
      {
        code: 'sound.invalid',
        file,
        location: { file, line, column },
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
