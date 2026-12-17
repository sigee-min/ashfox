import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { verifyWorkspaceCueLinks } from '@ashfox/asset-build';
import { readDirectoryWorkspace } from '@ashfox/engine-core';
import { compileDirectoryWorkspace } from '../../../../packages/engine-core/tests/support/camera';
import {
  commandOutput,
  pkgSpec,
  showcaseSource,
  withTempDir,
  writeWorkspace,
} from './support/observecheck';

const HERO_TEMPLATE = (cueLine: string) => `ashfox 1
model hero {
  settings { density = 16; forward = north; profile = prop; }
  resource R : rig_contract {
    joint root { parent = none; role = root; channels = rotation; }
    anchor weapon_tip { joint = root; offset = (0u, 8u, 0u); }
  }
  skeleton S : R { bind root { parent_origin = (0u, 0u, 0u); } }
  skeleton = S;
  export motion slash : R {
    duration = 0.5s; fps = 20; loop = once; rest_relative = true;
    track root.rotation { key 0s = (0deg, 0deg, 0deg) linear; key 0.5s = (15deg, 0deg, 0deg) linear; }
    ${cueLine}
  }
  motions = [slash];
  resource SC : surface_contract {
    chart blade { layout = box; coverage = opaque; }
    chart guard { layout = box; coverage = opaque; }
    chart grip { layout = box; coverage = opaque; }
    material = opaque;
  }
  surface surf: SC {
    material = opaque;
    texture atlas {
      density = 2; background = void; background_alpha = 255;
      palette { void = #282c34; tone = (#3c4252, #6f7991, #abb6cf); trim = (#7d6535, #bfa15a, #e8cc84); }
      chart blade { layout = box; fill = tone; grain = brushed; pattern border { paint = trim; width = 1px; edges = all; } pattern ao { strength = 0.22; radius = 0.5u; } }
      chart guard { layout = box; fill = trim; grain = brushed; pattern border { paint = tone; width = 1px; edges = all; } pattern ao { strength = 0.22; radius = 0.5u; } }
      chart grip { layout = box; fill = tone; grain = brushed; pattern border { paint = trim; width = 1px; edges = all; } pattern ao { strength = 0.22; radius = 0.5u; } }
      grain soft { seed = 11; }
      tone painterly;
    }
  }
  component Body {
    requires rig s: R; requires surface u: SC;
    bind bone root to s.root;
    geometry {
      bone root {
        cube blade { at = (-2u, 4u, -2u); size = (4u, 8u, 4u); surface = u.blade; }
        cube guard { at = (-4u, 3u, -2u); size = (8u, 1u, 4u); pivot = (0u, 3.5u, 0u); rotate = (0deg, 22.5deg, 0deg); surface = u.guard; }
        cube grip { at = (-1u, 0u, -1u); size = (2u, 3u, 2u); surface = u.grip; }
      }
    }
  }
  use main : Body { s = R; u = surf; }
}`;

const SOUND_SOURCE = `ashfox 1
sound slash_swing {
  profile = impact; duration = 0.4s; seed = 7;
  voice air : whoosh { velocity = lin(0: 0.35 -> 0.25: 2.8 -> 1: 0.2); thickness = 0.32; doppler = 0.85; sweep_pan = -0.7 -> 0.7; noise_tone = 0.56; gain { env = ad; attack = 5ms; peak = 0.94; curve = exp; } }
  seq play { start = 5ms; step a { voice = air; at = 0s; duration = 300ms; } }
  variants { main = 1; }
  master { gain = 0db; peak = -1.5db; limit = true; }
}`;

const VFX_SOURCE = `ashfox 1
vfx spark_burst {
  duration = 0.5s; fps = 30; loop = once;
  palette Ember { core = #fff1b8; mid = #eb7a28; edge = #9e2d1b; smoke = #3a2b29; }
  element arc : slash_arc {
    time = 0.05s..0.4s; blend = additive; radius = 6u..14u; arc = -70deg..70deg; pitch = 10deg;
    texture slash_streak { posterize = 4; bristles = 50%; seed = 9; }
    dissolve directional_wipe { frames = 8; edge_glow = core; }
    scale = 0.8 -> 1.1; alpha = 0.4 -> 1.0 -> 0.0;
  }
  element wave : ring {
    time = 0.08s..0.45s; blend = additive; radius = 2u..12u; segments = 24; bevel = 0.4;
    texture magic_circle { runes = 12; rings = 3; seed = 9; }
    scale = 0.5 -> 1.2; alpha = 0.3 -> 0.9 -> 0.0;
  }
}`;

const writeCueWorkspace = (
  dir: string,
  opts: { readonly strictCues?: boolean; readonly cueLine: string },
): string =>
  writeWorkspace(dir, {
    name: 'cli_cuelinker',
    packages: [
      pkgSpec({
        name: 'app',
        root: 'assets',
        entries: [
          { name: 'hero', path: 'models/hero.ashfox' },
          { name: 'slash_swing', path: 'sounds/slash_swing.ashfox' },
          { name: 'spark_burst', path: 'vfx/spark_burst.ashfox' },
        ],
      }),
    ],
    exports: [
      {
        name: 'hero',
        entry: { packageName: 'app', entryName: 'hero' },
        format: 'glb',
        directory: 'dist/models',
      },
    ],
    strictCues: opts.strictCues,
    files: {
      'assets/models/hero.ashfox': HERO_TEMPLATE(opts.cueLine),
      'assets/sounds/slash_swing.ashfox': SOUND_SOURCE,
      'assets/vfx/spark_burst.ashfox': VFX_SOURCE,
    },
  });

void withTempDir('ashfox-cuelinker-', async (temp) => {
  const codes = (stdout: string): string[] =>
    (JSON.parse(stdout).diagnostics as { code: string }[]).map((d) => d.code);

  const okCfg = writeCueWorkspace(path.join(temp, 'valid'), {
    cueLine:
      'cue 0.1s sound "slash_swing" at weapon_tip;\n    cue 0.2s vfx "spark_burst" at weapon_tip;',
  });
  for (const verb of ['check', 'build'] as const) {
    const res = await commandOutput([verb, okCfg, '--json', '--no-cache']);
    assert.equal(res.status, 0, res.stdout + res.stderr);
    assert.deepEqual(codes(res.stdout), ['vfx.bedrock.unsupported']);
  }

  const warnCfg = writeCueWorkspace(path.join(temp, 'warn'), {
    cueLine:
      'cue 0.1s sound "slash_swng" at weapon_tip;\n    cue 0.2s vfx "spark_brst" at weapon_tip;',
  });
  const warnCheck = await commandOutput(['check', warnCfg, '--json', '--no-cache']);
  assert.equal(warnCheck.status, 0, warnCheck.stdout + warnCheck.stderr);
  const warnDiags = (
    JSON.parse(warnCheck.stdout).diagnostics as {
      severity: string;
      code: string;
      message: string;
    }[]
  ).filter((d) => d.code !== 'vfx.bedrock.unsupported');
  assert.equal(warnDiags.length, 2);
  assert.ok(warnDiags.every((d) => d.severity === 'warning'));
  assert.match(
    warnDiags.find((d) => d.code === 'workspace.cue.missing_sound')!.message,
    /Did you mean "slash_swing"\?/,
  );
  assert.match(
    warnDiags.find((d) => d.code === 'workspace.cue.missing_vfx')!.message,
    /Did you mean "spark_burst"\?/,
  );

  const warnBuild = await commandOutput(['build', warnCfg, '--json', '--no-cache']);
  assert.equal(warnBuild.status, 0, warnBuild.stdout + warnBuild.stderr);
  assert.equal(codes(warnBuild.stdout).length, 3);
  assert.ok(!codes(warnBuild.stdout).includes('quality.performance'));
  const warnHuman = await commandOutput(['build', warnCfg]);
  assert.equal(warnHuman.status, 0, warnHuman.stdout + warnHuman.stderr);
  assert.match(warnHuman.stderr, /ashfox \[workspace\.cue\.missing_sound\]/);

  const strictBuildCfg = writeCueWorkspace(path.join(temp, 'strict-build'), {
    cueLine: 'cue 0.1s sound "slash_swng" at weapon_tip;',
  });
  const strictBuild = await commandOutput([
    'build',
    strictBuildCfg,
    '--json',
    '--no-cache',
    '--strict',
  ]);
  assert.equal(strictBuild.status, 3, strictBuild.stdout + strictBuild.stderr);
  const strictBuildOut = JSON.parse(strictBuild.stdout);
  assert.equal(strictBuildOut.ok, false);
  const strictCodes = strictBuildOut.diagnostics.map((d: { code: string }) => d.code);
  assert.ok(strictCodes.includes('workspace.cue.missing_sound'));
  assert.ok(strictCodes.includes('vfx.bedrock.unsupported'));
  assert.ok(strictBuildOut.diagnostics.every((d: { severity: string }) => d.severity === 'error'));
  for (const dir of ['dist/build', 'dist/models']) {
    const published = path.join(temp, 'strict-build', dir);
    const names = fs.existsSync(published) ? fs.readdirSync(published) : [];
    assert.deepEqual(
      names.filter((name) => name !== 'owner.json'),
      [],
    );
  }

  for (const [name, opts, pattern] of [
    [
      'strict',
      { strictCues: true, cueLine: 'cue 0.1s sound "slash_swng" at weapon_tip;' },
      /Did you mean "slash_swing"\?/,
    ],
    [
      'anchor',
      { cueLine: 'cue 0.1s sound "slash_swing" at weapon_tp;' },
      /Did you mean "weapon_tip"\?/,
    ],
  ] as const) {
    const cfg = writeCueWorkspace(path.join(temp, name), opts);
    const res = await commandOutput(['check', cfg, '--json', '--no-cache']);
    assert.notEqual(res.status, 0);
    const out = JSON.parse(res.stdout);
    assert.equal(out.ok, false);
    assert.match(out.diagnostics[0].message, pattern);
  }

  const ws = readDirectoryWorkspace(fs.readFileSync(okCfg, 'utf8'));
  const sampleCue = [
    {
      modelId: 'hero',
      filePath: 'assets/models/hero.ashfox',
      anchors: ['root', 'weapon_tip'],
      cues: [
        {
          clip: 'slash',
          time: 0.1,
          kind: 'sound' as const,
          name: 'slash_swng',
          anchor: 'weapon_tip',
        },
      ],
    },
  ];
  const direct = verifyWorkspaceCueLinks(ws, ['slash_swing'], ['spark_burst'], sampleCue);
  assert.equal(direct.length, 1);
  assert.match(direct[0]!.message, /Did you mean "slash_swing"\?/);
  assert.throws(
    () =>
      verifyWorkspaceCueLinks({ ...ws, name: 'standalone', strictCues: true }, [], [], sampleCue),
    /missing sound "slash_swng"/i,
  );

  const solo = path.join(temp, 'solo');
  const soloCfg = writeCueWorkspace(solo, {
    cueLine: 'cue 0.1s sound "slash_swng" at weapon_tip;',
  });
  fs.rmSync(path.join(solo, 'assets/sounds'), { recursive: true });
  fs.rmSync(path.join(solo, 'assets/vfx'), { recursive: true });
  const heroPath = path.join(solo, 'assets/models/hero.ashfox');
  fs.writeFileSync(
    heroPath,
    fs
      .readFileSync(heroPath, 'utf8')
      .replace('size = (4u, 8u, 4u)', 'size = (4u, blade_h, 4u)')
      .replace(
        /\}\s*$/,
        '  variant short { blade_h = 6u; }\n  variant long { blade_h = 8u; }\n}\n',
      ),
  );
  const soloJson = JSON.parse(fs.readFileSync(soloCfg, 'utf8'));
  soloJson.packages[0].manifest.entries = [{ name: 'hero', path: 'models/hero.ashfox' }];
  soloJson.exports = [];
  fs.writeFileSync(soloCfg, JSON.stringify(soloJson));
  const soloCheck = await commandOutput(['check', soloCfg, '--json', '--no-cache']);
  assert.equal(soloCheck.status, 0, soloCheck.stdout + soloCheck.stderr);
  const cueCodes = (list: string[]) => list.filter((c) => c.startsWith('workspace.cue.'));
  assert.deepEqual(cueCodes(codes(soloCheck.stdout)), []);
  const engine = compileDirectoryWorkspace(JSON.stringify(soloJson), [
    { path: 'assets/models/hero.ashfox', source: fs.readFileSync(heroPath, 'utf8') },
  ]);
  assert.equal(engine.ok, true, JSON.stringify(engine));
  assert.deepEqual(cueCodes(engine.ok ? (engine.warnings ?? []).map((w) => w.code) : []), []);

  const lone = path.join(temp, 'lone/spore_bloom.ashfox');
  fs.mkdirSync(path.dirname(lone), { recursive: true });
  fs.writeFileSync(lone, showcaseSource('vfx/spore_bloom.ashfox'));
  for (const verb of ['check', 'build'] as const) {
    const res = await commandOutput([verb, lone, '--json', '--no-cache']);
    assert.equal(res.status, 0, res.stdout + res.stderr);
    assert.deepEqual(codes(res.stdout), ['vfx.bedrock.unsupported']);
  }
  console.log('cli cue linker integration ok');
}).catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
