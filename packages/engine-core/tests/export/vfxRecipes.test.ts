import assert from 'node:assert/strict';
import { compileDirectoryWorkspace } from '../../src/exports/workspace';
import { makeDirectoryConfig } from '../project/harness';
import { loadStdLibsCached } from '../support/stdlibs';

const config = makeDirectoryConfig({
  name: 'looks',
  packageName: 'looks',
  entries: [{ name: 'probe', path: 'vfx/probe.ashfox' }],
  modules: [{ subpath: './looks', path: 'module/looks.ashfox' }],
});
const std = loadStdLibsCached();
const NAMES = 'slash_streak|radial_flare|starburst|ring_wave|magic_circle|stylized_smoke';
// The standard looks again, as a user's own pack under different names. The unused param keeps
// the workspace duplicate rule from rejecting a verbatim copy.
const renamed = std
  .get('std/vfx/textures')!
  .replace('module textures', 'module looks')
  .replace(new RegExp(`(resource |: )(${NAMES})\\b`, 'g'), '$1own_$2')
  .replaceAll('params {', 'params { mine = 0;');

const build = (loop: string, textures: readonly string[], looks = renamed, inline = '') => {
  const elements = ['ring', 'dome', 'slash_arc'].map(
    (
      kind,
      i,
    ) => `element e${i} : ${kind} { time = 0s..0.6s; scale = 1; emissive = ${i ? 0.5 : 4}; alpha = 1 -> ${loop === 'loop' ? 1 : 0};
      ${i ? '' : 'dissolve voronoi { frames = 4; }'} texture ${textures[i] ?? textures[0]} }`,
  );
  const source = `ashfox 1 vfx probe { import "../module/looks.ashfox" as k; ${inline}
    duration = 0.6s; loop = ${loop}; palette { core = #fff7d6; mid = #ff8a24; edge = #7a2d0e;
    smoke = #2b2326; } ${elements.join('\n')}
    emitter p : voxel_burst { time = 0s..0.2s; seed = 9; count = 6; life = 0.2s..0.3s;
      emissive_over_life = 3 -> 1 -> 0; size_over_life = 1u -> 0u; color_over_life = core -> edge; } }`;
  const files = [
    { path: 'assets/module/looks.ashfox', source: looks },
    { path: 'assets/vfx/probe.ashfox', source },
  ];
  const result = compileDirectoryWorkspace(config, files, std);
  if (!result.ok) throw new Error(result.diagnostics.map((d) => d.message).join('; '));
  const product = result.products[0]!;
  assert.ok(product.kind === 'vfx');
  return {
    frames: product.vfx.elements.map((e) => [e.texture.rgba, e.dissolveAtlas?.rgba]),
    glb: product.glb,
    flipbook: product.vfx.flipbookManifest,
    bedrock: product.bedrock,
  };
};

// A renamed pack delivers the same frames, blending, loop, flipbook, replay and Bedrock output.
for (const [loop, ...uses] of [
  ['once', 'slash_streak { bristles = 40%; posterize = 4; }', 'starburst {}', 'magic_circle {}'],
  ['loop', 'radial_flare { spikes = 6; }', 'ring_wave { rings = 4; }', 'stylized_smoke {}'],
]) {
  assert.deepEqual(
    build(
      loop!,
      uses.map((use) => `k.own_${use}`),
    ),
    build(loop!, uses),
    loop,
  );
}
const flare = build('once', ['radial_flare {}']).frames[0]![0];
assert.notDeepEqual(build('once', ['radial_flare { spikes = 7; }']).frames[0]![0], flare);
// A record of the writing file wins over the standard record of the same name.
const flat = 'resource radial_flare : texture { color = core; alpha = 1; }';
const local = build('once', ['radial_flare {}'], renamed, flat).frames[0]![0]!;
assert.ok(local.every((byte) => byte > 0));
const own = 'ashfox 1 module looks { export resource radial_flare : texture {';
const small = 'k.radial_flare { size = (8, 8); }';
const invalid = 'pow(0.5 - u, 0.5)';
const lazy = `color = select(0, select(${invalid}, mid, edge), core);
  alpha = select(-1, 1, select(exp(1000), 0, 1));`;
assert.deepEqual(build('once', ['k.radial_flare {}'], `${own} ${lazy} } }`).frames[0]![0], local);

const halfway = /VFX texture "radial_flare" at texel \(4, 0\).*not a finite number/;
for (const [use, record, message] of [
  ['nothing {}', '', /known texture name/],
  ['k.radial_flare { bristles = 1; }', 'color = core; alpha = 1;', /bristles/],
  ['k.radial_flare {}', 'alpha = blur(u); color = core;', /texture operation/],
  ['k.radial_flare {}', 'a = b; b = u; color = core; alpha = a;', /earlier step/],
  ['k.radial_flare {}', 'color = core; alpha = u / 0;', /non-zero divisor/],
  ['k.radial_flare {}', 'color = core; alpha = fbm(u, v, 1, 9, 2, 0.5);', /octave count 1\.\.8/],
  [
    'k.radial_flare {}',
    `color = core; alpha = ${'u + '.repeat(600)}u;`,
    /at most 512 texture operations/,
  ],
  ['k.radial_flare {}', 'color = core; alpha = pow(u - 2, 0.5);', /texel \(0, 0\).*finite/],
  [small, `color = core; alpha = select(${invalid}, 1, 0);`, halfway],
  [small, `x = ${invalid}; color = core; alpha = select(x, 1, 0);`, halfway],
  [small, `color = select(${invalid}, core, mid); alpha = 1;`, halfway],
  [
    'k.radial_flare {}',
    'color = core; alpha = select(exp(1000), 1, 0);',
    /VFX texture "radial_flare" at texel \(0, 0\).*not a finite number/,
  ],
  ['k.again {}', '} export resource again : again {', /bounded texture base chain/],
] as const) {
  assert.throws(() => build('once', [use], `${own} ${record} } }`), message, use);
}
