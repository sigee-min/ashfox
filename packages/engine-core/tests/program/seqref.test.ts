import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { parseSoundUnit } from '@ashfox/audio-core';
import { compileDirectoryWorkspace } from '../../src';

// `seq <id> = alias.seq_id;` instantiates an exported module sequence, so std motion cue ids
// (which name std `export seq`s) can be declared by a sound entry without re-authoring steps.
const REPO_ROOT = path.resolve(__dirname, '../../../..');
const virtualLibs = new Map([
  [
    'std/sound/weapon/reload',
    fs.readFileSync(
      path.join(REPO_ROOT, 'packages/library/std/sound/weapon/reload.ashfox'),
      'utf8',
    ),
  ],
]);

const compile = (entry: string) =>
  compileDirectoryWorkspace(
    JSON.stringify({
      format: 'ashfox-workspace',
      version: 1,
      name: 'seq_ref',
      packages: [
        {
          name: 'app',
          root: 'assets',
          manifest: {
            format: 'ashfox-package',
            version: 1,
            entries: [{ name: 'sfx', path: 'sounds/sfx.ashfox' }],
            modules: [],
            dependencies: [],
          },
        },
      ],
      include: ['assets/**/*.ashfox'],
      ignore: [],
      build: { directory: 'dist/build' },
      exports: [],
    }),
    [{ path: 'assets/sounds/sfx.ashfox', source: entry }],
    virtualLibs,
  );

const sound = (imports: string, seq: string) =>
  `ashfox 1\nsound sfx {\n  ${imports}\n  profile = foley; duration = 0.6s; seed = 1;\n  ${seq}\n  variants { main = 1; }\n  master { gain = 0db; peak = -1.5db; limit = true; }\n}`;

const diagnostics = (result: ReturnType<typeof compile>) =>
  result.ok ? '' : result.diagnostics.map((d) => `${d.code}: ${d.message}`).join('\n');

// A std exported seq is referenced by name and compiles with its own steps.
const ok = compile(sound('import "std/sound/weapon/reload" as kit;', 'seq play = kit.bolt_rack;'));
assert.equal(ok.ok, true, diagnostics(ok));

// Unknown sequence names fail closed.
const unknown = compile(sound('import "std/sound/weapon/reload" as kit;', 'seq play = kit.nope;'));
assert.equal(unknown.ok, false);
assert.match(diagnostics(unknown), /nope/u);

// The reference must be `alias.seq_id`.
const bare = compile(sound('import "std/sound/weapon/reload" as kit;', 'seq play = bolt_rack;'));
assert.equal(bare.ok, false);
assert.match(diagnostics(bare), /sound\.seq-reference/u);

// An exported seq must own a body; it cannot re-export another module's sequence.
assert.throws(
  () =>
    parseSoundUnit(
      'ashfox 1\nmodule kit {\n  import "std/sound/weapon/reload" as r;\n  export seq relay = r.bolt_rack;\n}',
    ),
  /export seq requires a body/u,
);

console.log('sound seq references: ok');
