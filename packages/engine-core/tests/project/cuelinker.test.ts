import assert from 'node:assert/strict';
import { validateDirectoryCueLinks, type DirectoryFile } from '../../src';
import { compileDirectoryWorkspace } from '../support/camera';

const makeWorkspace = (
  strictCues: boolean | undefined,
  modelExtra: string,
  includeSoundVfx = true,
  workspaceName?: string,
) => {
  const entries = [
    { name: 'fighter', path: 'models/fighter.ashfox' },
    ...(includeSoundVfx
      ? [
          { name: 'slash_swing', path: 'sounds/slash_swing.ashfox' },
          { name: 'spark_burst', path: 'vfx/spark_burst.ashfox' },
        ]
      : []),
  ];
  const cfg = JSON.stringify({
    format: 'ashfox-workspace',
    version: 1,
    name: workspaceName ?? (includeSoundVfx ? 'cue_linker_test' : 'single_model_test'),
    packages: [
      {
        name: 'app',
        root: 'assets',
        manifest: { format: 'ashfox-package', version: 1, entries, modules: [], dependencies: [] },
      },
    ],
    include: ['assets/**/*.ashfox'],
    ignore: [],
    build: { directory: 'dist/build' },
    exports: [],
    ...(strictCues !== undefined ? { strictCues } : {}),
  });
  const files: DirectoryFile[] = [
    {
      path: 'assets/models/fighter.ashfox',
      source: `ashfox 1
model fighter {
  settings { density = 16; forward = north; profile = prop; }
  resource R : rig_contract {
    joint root { parent = none; role = root; channels = rotation; }
    anchor weapon_tip { joint = root; offset = (0u, 8u, 0u); }
  }
  skeleton S : R { bind root { parent_origin = (0u, 0u, 0u); } }
  skeleton = S;
  export motion attack : R {
    duration = 0.5s; fps = 20; loop = once; rest_relative = true;
    track root.rotation { key 0s = (0deg, 0deg, 0deg) linear; key 0.5s = (15deg, 0deg, 0deg) linear; }
    ${modelExtra}
  }
  motions = [attack];
  resource SC : surface_contract { chart body { layout = box; coverage = opaque; } material = opaque; }
  surface surf: SC {
    material = opaque;
    texture atlas { density = 2; background = void; background_alpha = 255; palette { void = #282c34; tone = (#3c4252, #6f7991, #abb6cf); } chart body { layout = box; fill = tone; } }
  }
  component Body {
    requires rig s: R; requires surface u: SC;
    bind bone root to s.root;
    geometry { bone root { cube b { at = (-2u, 0u, -2u); size = (4u, 8u, 4u); surface = u.body; } } }
  }
  use main : Body { s = R; u = surf; }
}`,
    },
    ...(includeSoundVfx
      ? [
          {
            path: 'assets/sounds/slash_swing.ashfox',
            source: `ashfox 1
sound slash_swing {
  profile = impact; duration = 0.4s; seed = 7;
  voice air : whoosh { velocity = lin(0: 0.35 -> 0.25: 2.8 -> 1: 0.2); thickness = 0.32; doppler = 0.85; sweep_pan = -0.7 -> 0.7; noise_tone = 0.56; gain { env = ad; attack = 5ms; peak = 0.94; curve = exp; } }
  seq play { start = 5ms; step a { voice = air; at = 0s; duration = 300ms; } }
  variants { main = 1; }
  master { gain = 0db; peak = -1.5db; limit = true; }
}`,
          },
          {
            path: 'assets/vfx/spark_burst.ashfox',
            source: `ashfox 1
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
}`,
          },
        ]
      : []),
  ];
  return compileDirectoryWorkspace(cfg, files);
};

/** Cue warnings only: the Bedrock export separately reports the VFX mesh elements it drops. */
const cueWarnings = (warnings: readonly { code: string; message: string }[] | undefined) =>
  (warnings ?? []).filter((w) => w.code !== 'vfx.bedrock.unsupported');

// 1. Valid cues pass with zero cue warnings.
const valid = makeWorkspace(
  undefined,
  'cue 0.1s sound "slash_swing" at weapon_tip;\n    cue 0.2s vfx "spark_burst" at weapon_tip;',
);
assert.equal(valid.ok, true, valid.ok ? '' : JSON.stringify(valid.diagnostics));
if (valid.ok) assert.deepEqual(cueWarnings(valid.warnings), []);

// 2. Typo in sound/vfx cue in multi-asset workspace emits warning with Levenshtein suggestion.
const typo = makeWorkspace(
  undefined,
  'cue 0.1s sound "slash_swng" at weapon_tip;\n    cue 0.2s vfx "spark_brst" at weapon_tip;',
);
assert.equal(typo.ok, true, typo.ok ? '' : JSON.stringify(typo.diagnostics));
if (typo.ok) {
  assert.equal(cueWarnings(typo.warnings).length, 2);
  const soundWarn = typo.warnings?.find((w) => w.code === 'workspace.cue.missing_sound');
  const vfxWarn = typo.warnings?.find((w) => w.code === 'workspace.cue.missing_vfx');
  assert.match(soundWarn?.message ?? '', /Did you mean "slash_swing"\?/);
  // Diagnostics name the authored motion, never the content-hash clip id.
  assert.match(soundWarn?.message ?? '', /motion "attack" cue at 0\.1s/);
  assert.doesNotMatch(soundWarn?.message ?? '', /sha256/);
  assert.match(vfxWarn?.message ?? '', /Did you mean "spark_burst"\?/);
}

// 3. strictCues: true turns missing sound/vfx into hard error.
const strictFail = makeWorkspace(true, 'cue 0.1s sound "slash_swng" at weapon_tip;');
assert.equal(strictFail.ok, false);
if (!strictFail.ok) {
  assert.ok(strictFail.diagnostics.some((d) => d.code === 'workspace.cue.missing_sound'));
  assert.match(strictFail.diagnostics[0]!.message, /Did you mean "slash_swing"\?/);
}

// 4. Missing anchor on target model is always a hard error with closest anchor suggestion.
const badAnchor = makeWorkspace(undefined, 'cue 0.1s sound "slash_swing" at weapon_tp;');
assert.equal(badAnchor.ok, false);
if (!badAnchor.ok) {
  assert.match(badAnchor.diagnostics[0]!.message, /Did you mean "weapon_tip"\?/);
}

// 5. Standalone single-file model with external cues is completely unaffected.
const singleModel = makeWorkspace(undefined, 'cue 0.1s sound "external_sfx" at weapon_tip;', false);
assert.equal(singleModel.ok, true);
if (singleModel.ok) assert.equal(singleModel.warnings, undefined);

// 6. Direct unit test of validateDirectoryCueLinks anchor + sound + vfx checks.
const twoEntries = {
  strictCues: false,
  packages: [
    {
      name: 'app',
      root: 'assets',
      manifest: {
        format: 'ashfox-package' as const,
        version: 1 as const,
        entries: [
          { name: 'hero', path: 'models/hero.ashfox' },
          { name: 'sword_hit', path: 'sounds/sword_hit.ashfox' },
        ],
        modules: [],
        dependencies: [],
      },
    },
  ],
};
const directDiags = validateDirectoryCueLinks(twoEntries, {
  sounds: ['sword_hit'],
  vfx: ['hit_flash'],
  models: [
    {
      modelId: 'hero',
      filePath: 'assets/models/hero.ashfox',
      anchors: ['root', 'hand_r', 'weapon_tip'],
      cues: [{ clip: 'swing', time: 0.2, kind: 'sound', name: 'sword_ht', anchor: 'weapon_tp' }],
    },
  ],
});
assert.equal(directDiags.length, 2);
assert.equal(directDiags[0]!.severity, 'error');
assert.equal(directDiags[0]!.code, 'workspace.cue.missing_anchor');
assert.match(directDiags[0]!.message, /Did you mean "weapon_tip"\?/);
assert.equal(directDiags[1]!.severity, 'warning');
assert.equal(directDiags[1]!.code, 'workspace.cue.missing_sound');
assert.match(directDiags[1]!.message, /Did you mean "sword_hit"\?/);

// 7. Explicit workspace named "standalone" with strictCues: true or multiple assets still validates cues.
const namedStandaloneStrict = makeWorkspace(
  true,
  'cue 0.1s sound "missing_sfx" at weapon_tip;',
  false,
  'standalone',
);
assert.equal(namedStandaloneStrict.ok, false);
if (!namedStandaloneStrict.ok) {
  assert.ok(
    namedStandaloneStrict.diagnostics.some((d) => d.code === 'workspace.cue.missing_sound'),
  );
}
const namedStandaloneMulti = makeWorkspace(
  undefined,
  'cue 0.1s sound "slash_swng" at weapon_tip;',
  true,
  'standalone',
);
assert.equal(namedStandaloneMulti.ok, true);
if (namedStandaloneMulti.ok) {
  assert.ok(namedStandaloneMulti.warnings?.some((w) => w.code === 'workspace.cue.missing_sound'));
}

const names = ['cat', 'bat', 'cat', ...Array.from({ length: 256 }, (_, i) => 'sound_' + i)];
const repeated = validateDirectoryCueLinks(twoEntries, {
  sounds: names,
  vfx: ['hat'],
  models: ['a', 'b'].map((modelId) => ({
    modelId,
    filePath: modelId + '.ashfox',
    anchors: [],
    cues: ['hat', 'hat', 'cot'].map((name, time) => ({
      kind: 'sound' as const,
      clip: 'move',
      time,
      name,
    })),
  })),
});
assert.equal(repeated.length, 6);
const first = repeated[0]!;
assert.deepEqual(first.expected?.fields, names);
assert.ok(Object.isFrozen(first.expected?.fields));
assert.deepEqual(first.suggestions, ['bat']);
for (const [i, d] of repeated.entries()) {
  const model = i < 3 ? 'a' : 'b';
  assert.equal(d.source?.path, model + '.ashfox');
  assert.ok(d.message.includes(`Model "${model}" motion "move" cue at ${i % 3}s`));
  assert.equal(d.expected, first.expected);
  if (i % 3 !== 2) assert.equal(d.suggestions, first.suggestions);
  else assert.deepEqual(d.suggestions, ['cat']);
}

console.log('cue linker unit ok');
