import assert from 'node:assert/strict';
import { validateExportTarget } from '../../../src/export/targetValidate';
import { ProjectExportError } from '../../../src/export/contract';
import { buildMinecraftActorAnimation } from '../../../src/export/minecraft/compile';
import { buildMinecraftGeometry } from '../../../src/export/minecraft/geometry';
import { evaluateAssetQuality, compiledModelToProjectDocument } from '../../../src';
import { evaluateProductionReadiness } from '../../../src/readiness/evaluate';
import {
  buildChannelLookup,
  prepareBonePoseSampler,
  worldPointOf,
} from '../../../src/animation/worldPose';
import { evaluateWave } from '../../../src/animation/wave';

import { loopClipTransformChannelsClose } from '../../../src/animation/loopClosure';
import { bipedSource, compileActors, quadrupedSource } from '../../support/actors';
import { compileDirectoryWorkspace } from '../../support/camera';
import { loadStdLibsCached } from '../../support/stdlibs';
import { makeDirectoryConfig } from '../../project/harness';
import { compileWorkspaceCandidate } from '../../../src/compiler/program/asset/compile';
import {
  INTEGER_BOUNDARY,
  MAX_SAFE,
  assetExactNumber,
  checkAssetExpression,
  evaluateAssetExpression,
  toAssetCanonicalNumber,
} from '../../../src/compiler/program/asset/value';
import type { ProgramExpr } from '../../../src/project/program/syntax/contract';
import { workspaceFixture } from '../../project/workspace/fixtures';
import { rasterizeCanonicalTexture } from '../../../src/textures/textureRecipe/raster';
import { VALID_ASSET_SOURCE } from './fixture';

const F = 'frame { x_axis = (1, 0, 0); y_axis = (0, 1, 0); z_axis = (0, 0, 1); }';

const compile = (name: string, source: string) =>
  compileWorkspaceCandidate(
    workspaceFixture([{ path: `${name}/main.ashfox`, source }], {
      root: name,
      packageName: name,
      entries: [{ name, path: 'main.ashfox' }],
    }),
  );

// Valid asset exercising forward design field, forward rig parent, and reversed skeleton bind order.
const forwardSource = `ashfox 1
model fwd {
  design dims {
    total: unit = dims.half + dims.half;
    half: unit = 2u;
    check valid_total = dims.total == 4u;
  }
  export resource R : rig_contract {
    handedness = right; ${F}
    joint child { parent = root; role = head; ${F} channels = (rotation); mirror = none; }
    joint root { parent = none; role = root; ${F} channels = (position, rotation, scale); mirror = none; }
  }
  export skeleton S : R {
    bind child { parent_origin = (0u, dims.total, 0u); ${F} }
    bind root { parent_origin = (0u, 0u, 0u); ${F} }
  }
  export resource Surf : surface_contract {
    chart body { layout = box; size = (16px, 8px); coverage = opaque; }
    material = opaque;
  }
  export surface skin : Surf {
    material = opaque;
    texture atlas {
      atlas = (16px, 8px); background = bg; background_alpha = 255;
      palette { bg = #111111; fur = (#222222, #444444, #666666); }
      chart body { layout = box; at = (0px, 0px); fill = fur; }
      tone voxel;
    }
  }
  export component Body {
    requires rig skeleton: R;
    requires surface s: Surf;
    bind bone root to skeleton.root;
    geometry {
      bone root {
        cube torso { at = (-dims.half, 0u, -dims.half); size = (dims.total, dims.total, dims.total); surface = s.body; }
      }
    }
  }
  export motion idle : R {
    purpose = rest;
    duration = 1s; fps = 10; loop = loop; rest_relative = true;
    track root.rotation {
      key 0s = (0deg, 0deg, 0deg) linear;
      key 0.5s = (0deg, 10deg, 0deg) smooth;
      key 1s = (0deg, 0deg, 0deg) linear;
    }
  }
  settings { density = 16; forward = north; }
  skeleton = S;
  motions = [idle = idle];
  use body : Body { skeleton = R; s = skin; }
}`;
const selected = ['idle', 'step'].map((name) => {
  const result = compile(
    'fwd',
    forwardSource.replace('motion idle', 'motion ' + name).replace('idle = idle', 'idle: rest'),
  );
  assert.ok(result.ok);
  return Object.keys(result.products[0]!.model.animations);
});
assert.notDeepEqual(selected[0], selected[1]);
const strides = forwardSource.replace('purpose = rest;', 'purpose = stride;').replace(
  'motions = [idle = idle];',
  `
 motion dash : R { purpose = stride; duration = 1s; fps = 10; loop = loop; rest_relative = true;
 track root.rotation { key 0s = (0deg, 25deg, 0deg) linear; } }
 motions = [walk: stride = idle, patrol = idle, run = dash];`,
);
const pair = compile('fwd', strides);
assert.ok(pair.ok);
const clips = Object.values(pair.products[0]!.model.animations);
assert.equal(clips.length, 2);
assert.deepEqual(clips.find((c) => c.name === 'idle')?.actions, ['walk', 'patrol']);
for (const [action, code] of [
  ['walk: stride', 'ambiguous'],
  ['idle: rest', 'missing'],
  ['idle: rest = dash', 'incompatible'],
] as const) {
  const bad = compile('fwd', strides.replace('walk: stride = idle', action));
  assert.ok(!bad.ok && bad.diagnostics.some((d) => d.code === 'asset.' + code + '-action'));
}

const raised = 'pose raised { root.position = (0u, 2u, 0u); }';
const reusable = forwardSource
  .replace(
    'export motion idle',
    'tracks turn { track slot.rotation { key 0s = (0,0,0) linear; } } export motion idle',
  )
  .replace(/track root.rotation [^}]+}/, 'bind turn { slot=root; }');
const layered = forwardSource.replace(
  'track root.rotation',
  raised + ' layer lift { at 0s pose raised linear; } track root.rotation',
);
for (const [source, curve, arg] of [
  [forwardSource, 'linear(9)', '9'],
  [forwardSource, 'overshoot(1.4,9)', '9'],
  [forwardSource, 'catmullrom(1s)', '1s'],
  [forwardSource, 'cubic(0,1,1,0,9)', '9'],
  [reusable, 'anticipate(2s)', '2s'],
  [layered, 'smooth(9)', '9'],
] as const) {
  const input = source.replace('linear;', curve + ';');
  const bad = compile('fwd', input);
  const offset = input.indexOf(curve) + curve.indexOf(arg);
  assert.ok(!bad.ok && bad.diagnostics.some((d) => d.source?.start.offset === offset), curve);
}
const turn = (curve: string) => {
  const result = compile('fwd', forwardSource.replace('linear;', curve + ';'));
  assert.ok(result.ok, curve);
  const clip = Object.values(result.products[0]!.model.animations)[0]!;
  return Object.values(clip.channels)[0]!.keys;
};
assert.deepEqual(turn('catmullrom'), turn('smooth'));
assert.deepEqual(turn('cubic'), turn('cubic(0.25, 0.1, 0.25, 1)'));
assert.deepEqual(turn('anticipate'), turn('anticipate(0.35)'));
assert.deepEqual(turn('overshoot'), turn('overshoot(0.25)'));
assert.notDeepEqual(turn('overshoot(1.4)')[1]!.value, turn('overshoot(0.25)')[1]!.value);
const localPoses = strides.replaceAll(
  'track root.rotation',
  raised + ' at 0s pose raised; track root.rotation',
);
const shared = localPoses
  .replaceAll(raised, '')
  .replace('export motion idle', raised.replace('raised', 'raised : R') + ' export motion idle');
const localPair = compile('fwd', localPoses);
const sharedPair = compile('fwd', shared);
assert.ok(localPair.ok && sharedPair.ok);
assert.deepEqual(sharedPair.products[0]!.model.animations, localPair.products[0]!.model.animations);
const otherRig = forwardSource
  .slice(forwardSource.indexOf('export resource R'), forwardSource.indexOf('export skeleton'))
  .replace('resource R', 'resource Other');
for (const [source, error] of [
  [shared.replace('pose raised;', 'pose missing;'), 'motion or module'],
  [shared.replace('at 0s', raised + ' at 0s'), 'Duplicate pose'],
  [
    shared
      .replace('raised : R', 'raised : Other')
      .replace('export motion idle', otherRig + 'export motion idle'),
    'different rig',
  ],
  [shared.replaceAll('at 0s pose raised;', ''), 'asset.unused-declaration'],
] as const) {
  const bad = compile('fwd', source);
  assert.ok(!bad.ok && bad.diagnostics.some((d) => d.code === error || d.message.includes(error)));
}
const [r0, ep] = [otherRig.replace('Other', 'R'), raised.replace('raised', 'raised : rig.R')];
const f = (n: string, source: string) => ({ path: `dragon/${n}.ashfox`, source });
const mods = ['rig', 'p'].map((n) => ({ subpath: `./${n}`, path: `${n}.ashfox` }));
const c = (files: readonly ReturnType<typeof f>[], o = {}) =>
  compileWorkspaceCandidate(workspaceFixture(files, o));
const xp = (p: string, m: string) => {
  const r = f('rig', `ashfox 1\nmodule rig { ${r0} ${otherRig} }`);
  const pm = f('p', `ashfox 1\nmodule p { import "dragon/rig" as rig; ${p} }`);
  return c([r, pm, f('main', m)], { modules: mods });
};
const xm = shared
  .replace('model fwd {', 'model main { import "dragon/rig" as rig; import "dragon/p" as p;')
  .replace(raised.replace('raised', 'raised : R'), '')
  .replace(r0, '')
  .replaceAll(' R', ' rig.R')
  .replaceAll('pose raised;', 'pose p.raised;');
const [extOk, baseD] = [xp(`export ${ep}`, xm), c([f('main', localPoses.replace('fwd', 'main'))])];
assert.ok(extOk.ok && baseD.ok);
assert.deepEqual(extOk.products[0]!.model.animations, baseD.products[0]!.model.animations);
for (const [p, m, e] of [
  [`export ${ep}`, xm.replace('p.raised', 'p.missing'), 'asset.unresolved-symbol'],
  [`export ${ep.replace('R', 'Other')}`, xm, 'different rig'],
  [ep, xm, 'asset.unresolved-symbol'],
  [`export ${ep}`, xm.replaceAll('at 0s pose p.raised;', ''), 'asset.unused-import'],
] as const) {
  const r = xp(p, m);
  assert.ok(!r.ok && r.diagnostics.some((d) => d.code === e || d.message.includes(e)), e);
}

const rootTrack = forwardSource.match(/track root\.rotation \{[^}]+\}/u)![0];
const boundTracks = forwardSource
  .replace(
    'export motion idle',
    `tracks spin { ${rootTrack.replace('root.', 'limb.')} } export motion idle`,
  )
  .replace(rootTrack, 'bind spin { limb = root; }');
const [baseFwd, boundFwd] = [compile('fwd', forwardSource), compile('fwd', boundTracks)];
assert.ok(baseFwd.ok && boundFwd.ok);
assert.deepEqual(boundFwd.products[0]!.model.animations, baseFwd.products[0]!.model.animations);
{
  const doc = compiledModelToProjectDocument(baseFwd.products[0]!.model);
  doc.animations = structuredClone(doc.animations);
  const clip = Object.values(doc.animations)[0]!;
  const check = (target: 'bedrock' | 'geckolib5') => {
    const profileId = target === 'bedrock' ? 'minecraft.bedrock' : 'minecraft.java.geckolib5';
    const input = { target, namespace: 'test', modelPath: 'fwd' };
    const { validation } = validateExportTarget(doc, input, { profileId, errorMessage: target });
    return validation.document;
  };
  const gecko = () => check('geckolib5');
  const path = `animations.${clip.id}`;
  const kinds = ['sound', 'vfx', 'sound', 'vfx', 'sound'] as const;
  for (const delta of [0, 0.00001, 0.01]) {
    clip.cues = kinds.map((kind, i) => {
      const time = 0.25 + Math.floor(i / 2) * delta;
      const semantic = kind === 'sound' ? 'sound_cue' : 'vfx_trigger';
      return { kind, time, semantic, name: 'fx' + i, eventId: 'id' + i };
    });
    if (delta === 0.01) {
      gecko();
      break;
    }
    assert.throws(gecko, (error) => {
      assert.ok(error instanceof ProjectExportError);
      const issues = error.findings.filter((f) => f.severity === 'error');
      assert.equal(issues.length, 3);
      issues.forEach((issue, i) => {
        assert.equal(issue.path, `${path}.cues[${i + 2}]`);
        const details = ['0.25s', 'id' + (i + 2), 'id' + (i % 2), `cues[${i % 2}]`];
        for (const text of details) assert.ok(issue.message.includes(text), issue.message);
      });
      return true;
    });
    const options = { dialect: 'bedrock', formatVersion: '1.8.0' } as const;
    const file = buildMinecraftActorAnimation(check('bedrock'), options);
    const anim = Object.values(file.animations)[0]!;
    const effect = (i: number) => ({ effect: 'fx' + i });
    assert.deepEqual(anim.sound_effects?.['0.25'], [0, 2, 4].map(effect));
    assert.deepEqual(anim.particle_effects?.['0.25'], [1, 3].map(effect));
  }
  const channel = Object.values(clip.channels).find((c) => c.keys.length > 1)!;
  const key = channel.keys[1]!;
  key.timeSeconds = channel.keys[0]!.timeSeconds + 0.00001;
  const keyPath = `${path}.channels.${channel.id}.keys.${key.id}.timeSeconds`;
  assert.throws(
    gecko,
    (e) => e instanceof ProjectExportError && e.findings.some((f) => f.path === keyPath),
  );
}
for (const [source, error] of [
  [boundTracks.replace('limb = root;', 'limb = missing;'), 'asset.motion-target'],
  [boundTracks.replace('limb = root;', ''), 'Missing target binding'],
  [boundTracks.replace('limb = root;', 'limb = root; extra = child;'), 'Unknown track slot'],
  [boundTracks.replace('limb = root;', 'limb = root; limb = child;'), 'Duplicate track binding'],
  [
    boundTracks.replace('bind spin { limb = root; }', `bind spin { limb = root; } ${rootTrack}`),
    'asset.duplicate-motion-track',
  ],
  [boundTracks.replace('bind spin { limb = root; }', rootTrack), 'asset.unused-declaration'],
] as const) {
  const bad = compile('fwd', source);
  assert.ok(
    !bad.ok && bad.diagnostics.some((d) => d.code === error || d.message.includes(error)),
    error,
  );
}

const INVALID_CASES: readonly (readonly [string, string, readonly string[]])[] = [
  [
    'design_cycle',
    `ashfox 1
model design_cycle {
  design d { a: unit = d.b + 1u; b: unit = d.a + 1u; }
  export resource R : rig_contract { handedness = right; ${F} joint root { parent = none; role = root; ${F} channels = (rotation); mirror = none; } }
  export skeleton S : R { bind root { parent_origin = (0u, 0u, 0u); ${F} } }
  settings { density = 16; forward = north; }
  skeleton = S;
}`,
    ['asset.design-cycle', 'asset.value.unknown-name', 'asset.value.unknown-name'],
  ],
  [
    'proto_call',
    `ashfox 1
model proto_call {
  design d { a: unit = toString(1u); b: unit = constructor(1u); }
  export resource R : rig_contract { handedness = right; ${F} joint root { parent = none; role = root; ${F} channels = (rotation); mirror = none; } }
  export skeleton S : R { bind root { parent_origin = (0u, 0u, 0u); ${F} } }
  settings { density = 16; forward = north; }
  skeleton = S;
}`,
    ['asset.value.unknown-call', 'asset.value.unknown-call'],
  ],
  [
    'dup_missing',
    `ashfox 1
model dup_missing {
  export resource R : rig_contract {
    handedness = right; ${F}
    joint root { parent = missing_parent; role = root; ${F} channels = (rotation, rotation); mirror = root; }
    joint root { parent = none; role = root; ${F} channels = (rotation); mirror = none; }
  }
  export skeleton S : MissingRig { bind root { parent_origin = (0u, 0u, 0u); ${F} } }
  export resource Surf : surface_contract {
    chart body { layout = box; size = (16px, 8px); coverage = opaque; }
    chart body { layout = box; size = (16px, 8px); coverage = opaque; }
    material = opaque;
  }
  export surface skin : Surf {
    material = cutout;
    texture atlas {
      atlas = (16px, 8px); background = bg; background_alpha = 255;
      palette { bg = #111111; }
      chart extra { layout = box; at = (0px, 0px); fill = bg; }
    }
  }
  settings { density = 8; forward = north; }
  skeleton = MissingSkel;
}`,
    [
      'asset.invalid-settings',
      'asset.missing-skeleton',
      'asset.duplicate-joint-channel',
      'asset.duplicate-joint',
      'asset.unresolved-symbol',
      'asset.duplicate-chart',
      'asset.material-mismatch',
      'asset.missing-chart',
      'asset.unknown-chart',
      'asset.unresolved-symbol',
    ],
  ],
  [
    'diag_order',
    `ashfox 1
model diag_order {
  export resource R : rig_contract {
    handedness = right; ${F}
    joint root { parent = none; role = root; ${F} channels = (rotation); mirror = none; }
    joint a { parent = none; role = head; ${F} channels = (rotation); mirror = b; }
    joint b { parent = root; role = head; ${F} channels = (position, rotation); mirror = a; }
  }
  export skeleton S : R { bind ghost { parent_origin = (0u, 0u, 0u); ${F} } }
  export motion m : R { purpose = action;
    duration = 1s; fps = 10; loop = loop; rest_relative = false;
    cue 1s event "end";
    cue 1.001s event "late";
    track root.position { key 2s = (0u, 0u, 0u) linear; }
    track missing.rotation { key 0s = (0deg, 0deg, 0deg) linear; }
    track root.rotation {
      key 0.5s = (0deg, 0deg, 0deg) linear;
      key 0.2s = (0deg, 0deg, 0deg) linear;
    }
  }
  settings { density = 16; forward = north; }
  skeleton = S;
  motions = [m = m, m = m];
}`,
    [
      'asset.rig-root',
      'asset.mirror-channel-mismatch',
      'asset.missing-skeleton-bind',
      'asset.missing-skeleton-bind',
      'asset.missing-skeleton-bind',
      'asset.unknown-skeleton-joint',
      'asset.motion-space',
      'asset.invalid-motion-key',
      'asset.motion-channel',
      'asset.invalid-motion-key',
      'asset.motion-target',
      'asset.invalid-motion-key',
      'asset.duplicate-action',
    ],
  ],
];

for (const [name, source, expected] of INVALID_CASES) {
  const res = compile(name, source);
  assert.equal(res.ok, false, name);
  assert.deepEqual(
    res.diagnostics.map((d) => d.code),
    expected,
    name,
  );
}

// A grain is used by naming it, its name never changes the pixels, and its limits name the line.
const PRIVATE_GRAIN = VALID_ASSET_SOURCE.replace('export resource speckle', 'resource speckle');
const TONE = 'tone cluster { cell = (2, 2, 2); mid_cell = (3, 3, 3); }';
const DECLARATION = /export resource speckle : grain \{\s*tone cluster \{[^}]*\}\s*\}/u;
const GRAIN_MODULE = `ashfox 1\nmodule grains { export design Red { dye: color = #a83a1f; } ${DECLARATION.exec(VALID_ASSET_SOURCE)![0]} }`;
const importing = (clause: string, use: string) =>
  VALID_ASSET_SOURCE.replace(DECLARATION, '')
    .replace('model wolf {', `model wolf { import "./grains.ashfox" ${clause};`)
    .replace('grain speckle', `grain ${use}`);
const byChart = (source: string, use: string) =>
  source
    .replace(`grain ${use} {`, 'grain none {')
    .replace('fill = body; }', `fill = body; grain = ${use}; }`);
const compileGrain = (source: string) => {
  const files = [{ path: 'wolf/main.ashfox', source }];
  const modules = [];
  if (source.includes('./grains.ashfox')) {
    files.push({ path: 'wolf/grains.ashfox', source: GRAIN_MODULE });
    modules.push({ subpath: './grains', path: 'grains.ashfox' });
  }
  const entries = [{ name: 'wolf', path: 'main.ashfox' }];
  return compileWorkspaceCandidate(
    workspaceFixture(files, { root: 'wolf', packageName: 'wolf', entries, modules }),
  );
};
const pixels = (source: string) => {
  const res = compileGrain(source);
  assert.ok(res.ok, JSON.stringify(res));
  return res.products[0]!.model.textures;
};
const dyed = importing('as mine', 'mine.speckle')
  .replace('#a83a1f', 'dye')
  .replace('component Body {', 'component Body { param x: unit = -2u;')
  .replace('(-2u, 0u, -2u)', '(x, 0u, -2u)')
  .replace(
    'export resource CreatureRig',
    'design Blue { dye: color = #4854ab; } export resource CreatureRig',
  )
  .replace(
    'skin = red_fur; }',
    `skin = bind(red_fur, mine.Red); }
    use other : Body { x = 2u; skeleton = CreatureRig; skin = bind(red_fur, Blue); }`,
  );
const hashes = Object.values(pixels(dyed)).map((t) => t.source.contentHash);
assert.equal(new Set(hashes).size, 2);
assert.equal(Object.keys(pixels(dyed.replace('#4854ab', '#A83A1F'))).length, 1);
for (const bad of [
  dyed.replace('dye: color', 'missing: color'),
  dyed.replace('color = #4854ab', 'unit = 1u'),
  dyed.replace('Blue);', 'Blue, mine.Red);'),
]) {
  const result = compileGrain(bad);
  assert.ok(
    !result.ok &&
      result.diagnostics.some(
        (d) => d.source?.start.line === bad.split('use other')[0]!.split('\n').length,
      ),
  );
}
const local = pixels(PRIVATE_GRAIN);
const [standard, three, low, high] = ['', 'octaves = 3;', 'octaves = 1;', 'octaves = 4;'].map(
  (field) => {
    const relief = `relief fbm { scale = 4; axis = v; ${field} } normal_strength = 0.7;`;
    const normal = Object.values(pixels(PRIVATE_GRAIN.replace(TONE, relief)))[0]?.pbr?.normal;
    assert.ok(normal);
    return normal.rgba;
  },
);
assert.deepEqual(standard, three);
assert.notDeepEqual(low, high);
for (const kernel of ['voronoi', 'strata', 'fibers']) {
  const source = PRIVATE_GRAIN.replace(TONE, `relief ${kernel} { frequency = 1; }`);
  const res = compileGrain(source);
  assert.ok(!res.ok, kernel);
  assert.deepEqual(res.diagnostics[0]?.expected?.fields, ['scale', 'axis'], kernel);
}
for (const source of [
  byChart(PRIVATE_GRAIN, 'speckle'),
  importing('{ speckle }', 'speckle'),
  byChart(importing('{ speckle }', 'speckle'), 'speckle'),
  importing('as mine', 'mine.speckle'),
])
  assert.deepEqual(pixels(source), local, source);
// A stamp is used by naming it, also in the file that declares it.
const glint =
  'resource glint : stamp { params { ink = color; } size = (1px, 1px); dot light { at = (0px, 0px); fill = ink; } }';
const stamped = PRIVATE_GRAIN.replace('model wolf {', `model wolf { ${glint}`);
assert.ok(!compileGrain(stamped).ok);
const placed = stamped
  .replace('palette {', 'stamp mark = glint(shadow); palette {')
  .replace('fill = body; }', 'fill = body; face north { stamp mark { at = (1px, 1px); } } }');
assert.notDeepEqual(pixels(placed), local);
const smooth = VALID_ASSET_SOURCE.replace(DECLARATION, '').replace('grain speckle', 'grain none');
assert.notDeepEqual(pixels(smooth), local);
const painted = smooth
  .replace('palette {', 'palette { a = #123456;')
  .replace('cube torso {', 'cube torso { rotate = (0deg, 90deg, 0deg);');
const mark = 'patch mark { face=north; at=(1px,2px); rows=["a.", "aa"]; }';
const onBox = (code: string) =>
  painted.replace('surface = skin.body;', 'surface = skin.body;' + code);
for (const dir of ['north', 'south', 'east', 'west', 'up', 'down']) {
  const stamped = painted.replace(
    'chart body { layout = box; at',
    `
    stamp ink { size=(2px,2px); dot tip {at=(0px,0px);fill=a;} rect bar {at=(0px,1px);size=(2px,1px);fill=a;} }
    chart body { layout = box; face ${dir} { stamp ink { at=(1px,2px); } } at`,
  );
  assert.deepEqual(pixels(onBox(mark.replace('north', dir))), pixels(stamped), dir);
}
const fitted = onBox(mark.replace('1px', 'inset')).replace(
  /component \w+ \{/,
  '$& param inset : texel = 1px;',
);
assert.deepEqual(pixels(fitted), pixels(onBox(mark)));
for (const bad of [
  mark.replace('a.', 'a'),
  mark.replace('a.', 'z.'),
  mark.replace('2px', '3px'),
  mark.replace('1px', '1.5px'),
  mark.replace('north', 'front'),
  mark + mark.replace('mark', 'other'),
])
  assert.equal(compileGrain(onBox(bad)).ok, false, bad);

const tracked = forwardSource
  .replace('atlas = (16px, 8px)', 'atlas = (32px, 32px)')
  .replace('palette {', 'palette { a = #ff4422;')
  .replace(
    'surface = s.body;',
    'surface = s.body; patch mark {face=north; at=(1px,1px); initial=on; variant on {rows=["aa"];} variant off {rows=["a."];} }',
  )
  .replace(
    'track root.rotation {',
    'expression mark {at 0s = on; at 0.2s..0.4s = off;} track root.rotation {',
  );
assert.ok(compile('fwd', tracked).ok);
for (const bad of ['initial=on', 'expression mark', '= off', 'variant off'])
  assert.ok(!compile('fwd', tracked.replace(bad, bad + 'x')).ok);
const unnamed = compileGrain(PRIVATE_GRAIN.replace('grain speckle', 'grain none'));
assert.equal(unnamed.ok ? '' : unnamed.diagnostics[0]!.code, 'asset.unused-declaration');
const toneAt = VALID_ASSET_SOURCE.slice(0, VALID_ASSET_SOURCE.indexOf(TONE)).split('\n').length;
for (const tone of [
  TONE.replace('(2, 2, 2)', '(0, 2, 2)'),
  'tone blur { radius = (3, 0, 0); salt = 1; cut = 0.4; }',
  `${TONE} relief fbm { octaves = 5; }`,
  'tone smear {}',
]) {
  const res = compileGrain(VALID_ASSET_SOURCE.replace(TONE, tone));
  assert.ok(!res.ok, tone);
  const { code, source } = res.diagnostics[0]!;
  assert.deepEqual([code, source?.start.line], ['workspace.source.invalid-grain', toneAt], tone);
}

const waveAsset = (name: string, waveLine: string, design = '') => `ashfox 1
model ${name} {
  ${design}
  export resource R : rig_contract {
    handedness = right; ${F}
    joint root { parent = none; role = root; ${F} channels = (position, rotation, scale); mirror = none; }
  }
  export skeleton S : R { bind root { parent_origin = (0u, 0u, 0u); ${F} } }
  export resource Surf : surface_contract {
    chart body { layout = box; size = (16px, 8px); coverage = opaque; }
    material = opaque;
  }
  export surface skin : Surf {
    material = opaque;
    texture atlas {
      atlas = (16px, 8px); background = bg; background_alpha = 255;
      palette { bg = #111111; fur = (#222222, #444444, #666666); }
      chart body { layout = box; at = (0px, 0px); fill = fur; }
      tone voxel;
    }
  }
  export component Body {
    requires rig skeleton: R;
    requires surface s: Surf;
    bind bone root to skeleton.root;
    geometry {
      bone root {
        cube torso { at = (-2u, 0u, -2u); size = (4u, 4u, 4u); surface = s.body; }
      }
    }
  }
  export motion m : R { purpose = action;
    duration = 1s; fps = 10; loop = loop; rest_relative = true;
    ${waveLine}
  }
  settings { density = 16; forward = north; }
  skeleton = S;
  motions = [m = m];
  use body : Body { skeleton = R; s = skin; }
}`;

const VALID_WAVES: readonly (readonly [string, string, string?])[] = [
  [
    'simplex_scale_ratio',
    'wave root.scale.y = simplex(freq=1.5, amp=dims.pulse, seed=1, period=1s);',
    'design dims { pulse: ratio = 0.25; }',
  ],
  ['breath_scale_ratio', 'wave root.scale.y = breath(period=1s, inhale=0.4) * 0.2;'],
  ['simplex_pos_unit', 'wave root.position.y = simplex(freq=1.5, amp=0.5u, seed=1, period=1s);'],
  ['simplex_rot_deg', 'wave root.rotation.x = simplex(freq=1.5, amp=5deg, seed=1, period=1s);'],
];

for (const [name, waveLine, design] of VALID_WAVES) {
  const res = compile(name, waveAsset(name, waveLine, design));
  assert.equal(res.ok, true, name);
  if (name === 'simplex_scale_ratio') {
    const clip = Object.values(res.products[0]!.model.animations)[0]!;
    const channel = Object.values(clip.channels).find((c) => c.property === 'scale');
    assert.ok(channel && channel.keys.length > 0, 'expected baked scale channel');
    let moved = false;
    for (const key of channel.keys) {
      const expected =
        1 +
        evaluateWave(
          { kind: 'simplex', period: 1, freq: 1.5, amp: 0.25, seed: 1 },
          key.timeSeconds,
          1,
        ).value;
      const actual = key.value[1];
      if (typeof actual !== 'number') assert.fail('expected numeric scale sample');
      assert.ok(
        Math.abs(actual - expected) < 1e-5,
        `t=${key.timeSeconds}: ${actual} vs ${expected}`,
      );
      if (Math.abs(actual - 1) > 1e-4) moved = true;
    }
    assert.ok(moved, 'expected simplex scale wave to vary over the clip');
  }
}

const badSimplexSource = waveAsset(
  'simplex_scale_degree',
  'wave root.scale.y = simplex(freq=1.5, amp=2deg, seed=1, period=1s);',
);
const badSimplexRes = compile('simplex_scale_degree', badSimplexSource);
assert.equal(badSimplexRes.ok, false, 'simplex_scale_degree');
assert.deepEqual(
  badSimplexRes.diagnostics.map((d) => d.code),
  ['asset.value.unit-mismatch'],
);
const badOffset = badSimplexSource.indexOf('2deg');
assert.equal(badSimplexRes.diagnostics[0]!.source?.start.offset, badOffset);
assert.equal(badSimplexRes.diagnostics[0]!.source?.end.offset, badOffset + '2deg'.length);

// ── Flap com_lift role resolution and single-application contract (#2894) ────────────────────

const FLAP_PERIOD = 0.5;
const FLAP_DOWN_RATIO = 0.4;

type FlapJointSpec = readonly [
  id: string,
  parent: string | null,
  role: string,
  channels: string,
  originY?: number,
];

const flapAsset = (
  name: string,
  joints: readonly FlapJointSpec[],
  motionBody: string,
): string => `ashfox 1
model ${name} {
  export resource R : rig_contract {
    handedness = right; ${F}
${joints
  .map(
    ([id, parent, role, channels]) =>
      `    joint ${id} { parent = ${parent ?? 'none'}; role = ${role}; ${F} channels = (${channels}); mirror = none; }`,
  )
  .join('\n')}
  }
  export skeleton S : R {
${joints
  .map(
    ([id, , , , originY = 0]) => `    bind ${id} { parent_origin = (0u, ${originY}u, 0u); ${F} }`,
  )
  .join('\n')}
  }
  export resource Surf : surface_contract {
    chart body { layout = box; size = (16px, 8px); coverage = opaque; }
    material = opaque;
  }
  export surface skin : Surf {
    material = opaque;
    texture atlas {
      atlas = (16px, 8px); background = bg; background_alpha = 255;
      palette { bg = #111111; fur = (#222222, #444444, #666666); }
      chart body { layout = box; at = (0px, 0px); fill = fur; }
      tone voxel;
    }
  }
  export component Body {
    requires rig skeleton: R;
    requires surface s: Surf;
    bind bone ${joints[0]![0]} to skeleton.${joints[0]![0]};
    geometry {
      bone ${joints[0]![0]} {
        cube torso { at = (-2u, 0u, -2u); size = (4u, 4u, 4u); surface = s.body; }
      }
    }
  }
  export motion m : R { purpose = action;
    duration = 1s; fps = 20; loop = loop; rest_relative = true;
    ${motionBody}
  }
  settings { density = 16; forward = north; }
  skeleton = S;
  motions = [m = m];
  use body : Body { skeleton = R; s = skin; }
}`;

const sampleChannelY = (
  keys: readonly {
    readonly timeSeconds: number;
    readonly value: readonly unknown[];
  }[],
  time: number,
): number => {
  const at = (i: number): number => {
    const v = keys[i]!.value[1];
    if (typeof v !== 'number') assert.fail('expected numeric position sample');
    return v;
  };
  if (time <= keys[0]!.timeSeconds) return at(0);
  for (let i = 1; i < keys.length; i += 1) {
    const prev = keys[i - 1]!;
    const curr = keys[i]!;
    if (time <= curr.timeSeconds) {
      const span = curr.timeSeconds - prev.timeSeconds;
      const u = span > 0 ? (time - prev.timeSeconds) / span : 0;
      return at(i - 1) + (at(i) - at(i - 1)) * u;
    }
  }
  return at(keys.length - 1);
};

const links = ['root', 'mid', 'tip', 'end'];
const bindLink = (id: string) => `bind ${id} { parent_origin=(0,0,-2u); }`;
const chainSource = forwardSource
  .replace(
    /joint child .*\n/,
    `chain axis[2..4] = [${links}];
    joint mid { parent=root;role=spine;channels=rotation; }
    joint tip { parent=mid;role=spine;channels=rotation; }
    joint end { parent=tip;role=spine;channels=rotation; }
    optional joint shell { parent=root;role=prop;channels=rotation; }
    anchor cover { joint=shell;offset=(0,0,0); }`,
  )
  .replace(
    'purpose = rest;',
    'purpose = rest; travel=chain_wave(axis,1,80deg,1,false,(root,0,1,1),(mid,0,1,1));',
  );
const hide = `motion hide : R { purpose=action; requires joint shell; duration=1s;fps=10;loop=once;
  cue 0.5s event "hide" at cover id closed; track root.rotation { key 0s=(0,5deg,0) linear; } }`;
for (const length of [2, 3, 4]) {
  for (const shell of [false, true]) {
    const binds = links.slice(1, length).map(bindLink).join(' ');
    const source = chainSource.replace(/bind child .*\n/, binds + (shell ? bindLink('shell') : ''));
    const equipped = source
      .replace('settings {', hide + ' settings {')
      .replace('idle = idle', 'idle = idle, retreat = hide');
    const result = compile('fwd', shell ? equipped : source);
    assert.ok(result.ok, JSON.stringify(result.ok ? [] : result.diagnostics));
    const model = result.products[0]!.model;
    assert.deepEqual(
      links.filter((id) => model.scene.nodes[id]),
      links.slice(0, length),
    );
    const actions = Object.values(model.animations);
    if (shell) assert.equal(actions.find((c) => c.name === 'hide')!.cues?.[0]?.eventId, 'closed');
    const idle = actions.find((c) => c.name === 'idle')!;
    const keys = Object.values(idle.channels).find(
      (c) => c.targetNodeId === 'root' && c.property === 'rotation',
    )!.keys;
    const yaw = (t: number) => (sampleChannelY(keys, t) * Math.PI) / 180;
    for (const k of idle.travel!.keys)
      assert.ok(Math.abs(yaw(k.phase) + k.radians - yaw(0)) < 0.00002);
    if (shell || length !== 2) continue;
    for (const [bad, code] of [
      [equipped, 'incompatible-action'],
      [source.replace('2..4', '2..3'), 'invalid-property'],
      [source.replace(binds, ''), 'invalid-property'],
      [source.replace(binds, bindLink('tip')), 'invalid-property'],
      [source.replace(binds, binds + binds), 'duplicate-skeleton-bind'],
    ] as const) {
      const rejected = compile('fwd', bad);
      assert.ok(
        !rejected.ok && rejected.diagnostics.some((d) => d.code === 'asset.' + code && d.source),
      );
    }
  }
}

const flapWave = (wing: string, comLift?: string): string =>
  `wave ${wing}.rotation.z = flap(period=${FLAP_PERIOD}s, down_ratio=${FLAP_DOWN_RATIO}${comLift ? `, com_lift=${comLift}` : ''}) * 30deg;`;

const FLAP_VALID_CASES: readonly {
  readonly name: string;
  readonly joints: readonly FlapJointSpec[];
  readonly wing: string;
  readonly comLift?: string;
  readonly expectedPosTargets: readonly string[];
  readonly expectedLiftAmp: number;
  readonly descendant: string;
}[] = [
  {
    name: 'rot_root_pos_hips',
    joints: [
      ['body', null, 'root', 'rotation', 0],
      ['hips', 'body', 'hips', 'position, rotation', 2],
      ['wing_l', 'hips', 'wing', 'rotation', 1],
    ],
    wing: 'wing_l',
    comLift: '1u',
    expectedPosTargets: ['hips'],
    expectedLiftAmp: 1,
    descendant: 'wing_l',
  },
  {
    name: 'rot_root_pos_hips_renamed',
    joints: [
      ['z_anchor', null, 'root', 'rotation', 0],
      ['a_center', 'z_anchor', 'hips', 'position, rotation', 2],
      ['left_pinion', 'a_center', 'wing', 'rotation', 1],
    ],
    wing: 'left_pinion',
    comLift: '1u',
    expectedPosTargets: ['a_center'],
    expectedLiftAmp: 1,
    descendant: 'left_pinion',
  },
  {
    name: 'pos_root_rot_hips_fallback',
    joints: [
      ['body', null, 'root', 'position, rotation', 0],
      ['hips', 'body', 'hips', 'rotation', 2],
      ['wing_l', 'hips', 'wing', 'rotation', 1],
    ],
    wing: 'wing_l',
    comLift: '1u',
    expectedPosTargets: ['body'],
    expectedLiftAmp: 1,
    descendant: 'wing_l',
  },
  {
    name: 'pos_root_above_pos_pelvis',
    joints: [
      ['root', null, 'root', 'position, rotation', 0],
      ['pelvis', 'root', 'hips', 'position, rotation', 2],
      ['wing_l', 'pelvis', 'wing', 'rotation', 1],
    ],
    wing: 'wing_l',
    comLift: '1u',
    expectedPosTargets: ['root'],
    expectedLiftAmp: 1,
    descendant: 'wing_l',
  },
  {
    name: 'pos_root_above_pos_pelvis_renamed',
    joints: [
      ['z_root', null, 'root', 'position, rotation', 0],
      ['a_pelvis', 'z_root', 'hips', 'position, rotation', 2],
      ['left_pinion', 'a_pelvis', 'wing', 'rotation', 1],
    ],
    wing: 'left_pinion',
    comLift: '1u',
    expectedPosTargets: ['z_root'],
    expectedLiftAmp: 1,
    descendant: 'left_pinion',
  },
  {
    name: 'omitted_com_lift',
    joints: [
      ['body', null, 'root', 'rotation', 0],
      ['hips', 'body', 'hips', 'position, rotation', 2],
      ['wing_l', 'hips', 'wing', 'rotation', 1],
    ],
    wing: 'wing_l',
    expectedPosTargets: ['hips'],
    expectedLiftAmp: 0.5,
    descendant: 'wing_l',
  },
  {
    name: 'zero_com_lift',
    joints: [
      ['body', null, 'root', 'rotation', 0],
      ['hips', 'body', 'hips', 'position, rotation', 2],
      ['wing_l', 'hips', 'wing', 'rotation', 1],
    ],
    wing: 'wing_l',
    comLift: '0u',
    expectedPosTargets: [],
    expectedLiftAmp: 0,
    descendant: 'wing_l',
  },
  {
    name: 'zero_com_lift_rot_only_rig',
    joints: [
      ['root', null, 'root', 'rotation', 0],
      ['wing_l', 'root', 'wing', 'rotation', 1],
    ],
    wing: 'wing_l',
    comLift: '0u',
    expectedPosTargets: [],
    expectedLiftAmp: 0,
    descendant: 'wing_l',
  },
];

const roleSignatures = new Map<string, readonly unknown[]>();

for (const tc of FLAP_VALID_CASES) {
  const res = compile(tc.name, flapAsset(tc.name, tc.joints, flapWave(tc.wing, tc.comLift)));
  assert.equal(res.ok, true, tc.name);
  const clip = Object.values(res.products[0]!.model.animations)[0]!;
  const channels = Object.values(clip.channels);
  const roleOf = new Map(tc.joints.map(([id, , role]) => [id, role]));
  roleSignatures.set(
    tc.name,
    channels
      .map((c) => ({
        role: roleOf.get(c.targetNodeId),
        property: c.property,
        keys: c.keys.map((k) => [k.timeSeconds, k.value]),
      }))
      .sort((a, b) => `${a.role}:${a.property}`.localeCompare(`${b.role}:${b.property}`)),
  );
  const posChannels = channels.filter((c) => c.property === 'position');
  assert.deepEqual(
    posChannels.map((c) => c.targetNodeId).sort(),
    [...tc.expectedPosTargets].sort(),
    `${tc.name}: position targets`,
  );
  const wingRot = channels.find((c) => c.property === 'rotation' && c.targetNodeId === tc.wing);
  assert.ok(wingRot && wingRot.keys.length > 0, `${tc.name}: wing rotation channel`);
  let wingMoved = false;
  for (const key of wingRot.keys) {
    const expected =
      evaluateWave(
        {
          kind: 'flap',
          period: FLAP_PERIOD,
          downRatio: FLAP_DOWN_RATIO,
          comLiftAmp: tc.expectedLiftAmp,
        },
        key.timeSeconds,
        1,
      ).value * 30;
    const actual = key.value[2];
    if (typeof actual !== 'number') assert.fail('expected numeric rotation sample');
    assert.ok(
      Math.abs(actual - expected) < 0.05,
      `${tc.name} wing t=${key.timeSeconds}: ${actual} vs ${expected}`,
    );
    if (Math.abs(actual) > 1) wingMoved = true;
  }
  assert.ok(wingMoved, `${tc.name}: wing rotation should move`);

  // Compose aligned world-space Y displacement along the ancestor chain at lift extrema.
  const parentOf = new Map(tc.joints.map(([id, parent]) => [id, parent]));
  const chain: string[] = [];
  for (let cur: string | null = tc.descendant; cur !== null; cur = parentOf.get(cur) ?? null) {
    chain.push(cur);
  }
  const worldDispY = (t: number) =>
    chain.reduce((sum, id) => {
      const ch = posChannels.find((c) => c.targetNodeId === id);
      return sum + (ch ? sampleChannelY(ch.keys, t) : 0);
    }, 0);
  // liftPhase = (p - 0.5 * 0.4) % 1 = p - 0.2 -> max (+amp) at t = 0.1s, min (-amp) at t = 0.35s.
  const maxDisp = worldDispY(0.1);
  const minDisp = worldDispY(0.35);
  assert.ok(
    Math.abs(maxDisp - tc.expectedLiftAmp) < 0.02,
    `${tc.name}: max world Y disp ${maxDisp} vs ${tc.expectedLiftAmp}`,
  );
  assert.ok(
    Math.abs(minDisp + tc.expectedLiftAmp) < 0.02,
    `${tc.name}: min world Y disp ${minDisp} vs ${-tc.expectedLiftAmp}`,
  );
}

for (const [base, renamed] of [
  ['rot_root_pos_hips', 'rot_root_pos_hips_renamed'],
  ['pos_root_above_pos_pelvis', 'pos_root_above_pos_pelvis_renamed'],
] as const) {
  assert.deepEqual(
    roleSignatures.get(renamed),
    roleSignatures.get(base),
    `${renamed} matches ${base} by role`,
  );
}

const FLAP_ERROR_CASES: readonly [string, string, string][] = [
  ['rot_only_nonzero_lift', '1u', flapWave('wing_l', '1u')],
  ['rot_only_omitted_lift', 'omitted', flapWave('wing_l')],
];

for (const [name, , waveLine] of FLAP_ERROR_CASES) {
  const source = flapAsset(
    name,
    [
      ['root', null, 'root', 'rotation', 0],
      ['wing_l', 'root', 'wing', 'rotation', 1],
    ],
    waveLine,
  );
  const res = compile(name, source);
  assert.equal(res.ok, false, name);
  assert.deepEqual(
    res.diagnostics.map((d) => d.code),
    ['asset.motion-channel'],
    name,
  );
  const expectedWaveSpan = waveLine.slice(0, -1);
  const waveOffset = source.indexOf(expectedWaveSpan);
  assert.equal(res.diagnostics[0]!.source?.start.offset, waveOffset, `${name}: start offset`);
  assert.equal(
    res.diagnostics[0]!.source?.end.offset,
    waveOffset + expectedWaveSpan.length,
    `${name}: end offset`,
  );
}

// Hitstop role-based behavior remains intact.
const hitstopOk = compile(
  'hitstop_rot_root_pos_hips',
  flapAsset(
    'hitstop_rot_root_pos_hips',
    [
      ['body', null, 'root', 'rotation', 0],
      ['hips', 'body', 'hips', 'position, rotation', 2],
    ],
    'hitstop { at = 0.2s; hold = 0.06s; shake = 0.5u; }',
  ),
);
assert.equal(hitstopOk.ok, true, 'hitstop_rot_root_pos_hips');
assert.deepEqual(
  Object.values(Object.values(hitstopOk.products[0]!.model.animations)[0]!.channels)
    .filter((c) => c.property === 'position')
    .map((c) => c.targetNodeId),
  ['hips'],
  'hitstop_rot_root_pos_hips: position target',
);

const hitstopErr = compile(
  'hitstop_rot_only',
  flapAsset(
    'hitstop_rot_only',
    [
      ['root', null, 'root', 'rotation', 0],
      ['wing_l', 'root', 'wing', 'rotation', 1],
    ],
    'hitstop { at = 0.2s; hold = 0.06s; shake = 0.5u; }',
  ),
);
assert.equal(hitstopErr.ok, false, 'hitstop_rot_only');
assert.deepEqual(
  hitstopErr.diagnostics.map((d) => d.code),
  ['asset.motion-channel'],
  'hitstop_rot_only',
);

// Exact value invariants: division, units, safe integer/rational limits, vector arity, and node budget.
const sp = { start: { offset: 4, line: 1, column: 5 }, end: { offset: 9, line: 1, column: 10 } };
const num = (
  numerator: bigint,
  denominator = 1n,
  unit: 'plain' | 'unit' = 'plain',
): ProgramExpr => ({
  kind: 'number',
  numerator,
  denominator,
  text: String(numerator),
  unit,
  rawUnit: unit === 'plain' ? '' : 'u',
  span: sp,
});
const emptyTypes = new Map();
const emptyVals = new Map();

const bin = (
  operator: '+' | '-' | '*' | '/' | '%' | '<',
  left: ProgramExpr,
  right: ProgramExpr,
): ProgramExpr => ({ kind: 'binary', operator, left, right, span: sp });
const unitVal = (numerator: bigint, denominator = 1n) => ({
  ok: true as const,
  value: {
    kind: 'number' as const,
    type: 'unit' as const,
    value: { numerator, denominator, unit: 'unit' as const },
  },
});
const intVal = (numerator: bigint) => ({
  ok: true as const,
  value: {
    kind: 'number' as const,
    type: 'integer' as const,
    value: { numerator, denominator: 1n, unit: 'plain' as const },
  },
});

// Exact fractional intermediates stay consistent across checking and evaluation (#2959).
for (const [label, expr] of [
  ['4u * 0.5', bin('*', num(4n, 1n, 'unit'), num(1n, 2n))],
  ['0.5 * 4u', bin('*', num(1n, 2n), num(4n, 1n, 'unit'))],
] as const) {
  assert.deepEqual(
    checkAssetExpression(expr, emptyTypes, 'unit'),
    { ok: true, value: 'unit' },
    label,
  );
  assert.deepEqual(evaluateAssetExpression(expr, emptyVals, 'unit'), unitVal(2n), label);
}
assert.deepEqual(
  evaluateAssetExpression(bin('*', num(4n, 1n, 'unit'), num(2n)), emptyVals, 'unit'),
  unitVal(8n),
  '4u * 2 control',
);
for (const [label, expr] of [
  ['1.5 * 3', bin('*', num(3n, 2n), num(3n))],
  ['3 * 1.5', bin('*', num(3n), num(3n, 2n))],
] as const) {
  assert.deepEqual(checkAssetExpression(expr, emptyTypes), { ok: true, value: 'plain' }, label);
  const evalPlain = evaluateAssetExpression(expr, emptyVals);
  assert.equal(evalPlain.ok, false, `${label} eval plain`);
  assert.equal(evalPlain.diagnostics[0]?.code, 'asset.value.invalid-type', `${label} eval plain`);
  const checkInt = checkAssetExpression(expr, emptyTypes, 'integer');
  assert.equal(checkInt.ok, false, `${label} check integer`);
  assert.equal(
    checkInt.diagnostics[0]?.code,
    'asset.value.type-mismatch',
    `${label} check integer`,
  );
  const evalInt = evaluateAssetExpression(expr, emptyVals, 'integer');
  assert.equal(evalInt.ok, false, `${label} eval integer`);
  assert.equal(evalInt.diagnostics[0]?.code, 'asset.value.type-mismatch', `${label} eval integer`);
}
for (const [label, expr] of [
  ['1.5 * 2', bin('*', num(3n, 2n), num(2n))],
  ['2 * 1.5', bin('*', num(2n), num(3n, 2n))],
] as const) {
  assert.deepEqual(checkAssetExpression(expr, emptyTypes), { ok: true, value: 'integer' }, label);
  assert.deepEqual(evaluateAssetExpression(expr, emptyVals), intVal(3n), label);
}
assert.deepEqual(
  evaluateAssetExpression(
    bin('*', { kind: 'unary', operator: '-', operand: num(1n, 2n), span: sp }, num(4n, 1n, 'unit')),
    emptyVals,
    'unit',
  ),
  unitVal(-2n),
  '-0.5 * 4u',
);
assert.deepEqual(
  evaluateAssetExpression(
    bin('*', bin('+', num(1n, 2n), num(1n, 4n)), num(4n, 1n, 'unit')),
    emptyVals,
    'unit',
  ),
  unitVal(3n),
  '(0.5 + 0.25) * 4u',
);
assert.deepEqual(
  evaluateAssetExpression(bin('/', num(4n, 1n, 'unit'), num(1n, 2n)), emptyVals, 'unit'),
  unitVal(8n),
  '4u / 0.5',
);
assert.deepEqual(
  evaluateAssetExpression(bin('<', num(3n, 2n), num(2n)), emptyVals),
  { ok: true, value: { kind: 'boolean', type: 'bool', value: true } },
  '1.5 < 2',
);
for (const [label, args] of [
  ['min(1.5, 2)', [num(3n, 2n), num(2n)]],
  ['min(2, 1.5)', [num(2n), num(3n, 2n)]],
] as const) {
  const expr: ProgramExpr = { kind: 'call', name: 'min', args, span: sp };
  assert.deepEqual(checkAssetExpression(expr, emptyTypes), { ok: true, value: 'plain' }, label);
  const evalMin = evaluateAssetExpression(expr, emptyVals);
  assert.equal(evalMin.ok, false, `${label} eval`);
  assert.equal(evalMin.diagnostics[0]?.code, 'asset.value.invalid-type', `${label} eval`);
}
assert.deepEqual(
  evaluateAssetExpression(num(1n, 2n), emptyVals, undefined, 'ratio'),
  {
    ok: true,
    value: {
      kind: 'number',
      type: 'ratio',
      value: { numerator: 1n, denominator: 2n, unit: 'ratio' },
    },
  },
  'ratio mode literal',
);
assert.deepEqual(
  evaluateAssetExpression(bin('%', num(1n), num(2n)), emptyVals, undefined, 'ratio'),
  {
    ok: true,
    value: {
      kind: 'number',
      type: 'ratio',
      value: { numerator: 1n, denominator: 1n, unit: 'ratio' },
    },
  },
  'ratio mode modulo',
);
const namedIntTypes = new Map([['x', 'integer' as const]]);
const namedIntVals = new Map([
  [
    'x',
    {
      kind: 'number' as const,
      type: 'integer' as const,
      value: { numerator: 2n, denominator: 1n, unit: 'plain' as const },
    },
  ],
]);
const namedFrac = bin('*', { kind: 'name', value: 'x', span: sp }, num(1n, 2n));
assert.deepEqual(checkAssetExpression(namedFrac, namedIntTypes), { ok: true, value: 'plain' });
assert.equal(evaluateAssetExpression(namedFrac, namedIntVals).ok, false);
assert.deepEqual(
  evaluateAssetExpression(bin('*', num(4n, 1n, 'unit'), namedFrac), namedIntVals, 'unit'),
  unitVal(4n),
  '4u * (x * 0.5)',
);
const mulOverflow = bin('*', num(1n << 500n), num(1n << 20n));
const checkOverflow = checkAssetExpression(mulOverflow, emptyTypes);
assert.equal(checkOverflow.ok, false, 'mulOverflow check');
assert.equal(checkOverflow.diagnostics[0]?.code, 'asset.value.rational-limit');
const evalOverflow = evaluateAssetExpression(mulOverflow, emptyVals);
assert.equal(evalOverflow.ok, false, 'mulOverflow eval');
assert.equal(evalOverflow.diagnostics[0]?.code, 'asset.value.rational-limit');

const fracGeom = compile(
  'frac_geom',
  `ashfox 1
model frac_geom {
  export resource R : rig_contract {
    handedness = right; ${F}
    joint root { parent = none; role = root; ${F} channels = (position, rotation, scale); mirror = none; }
  }
  export skeleton S : R { bind root { parent_origin = (0u, 0u, 0u); ${F} } }
  export resource Surf : surface_contract {
    chart body { layout = box; size = (16px, 8px); coverage = opaque; }
    material = opaque;
  }
  export surface skin : Surf {
    material = opaque;
    texture atlas {
      atlas = (16px, 8px); background = bg; background_alpha = 255;
      palette { bg = #111111; fur = (#222222, #444444, #666666); }
      chart body { layout = box; at = (0px, 0px); fill = fur; }
      tone voxel;
    }
  }
  export component Body {
    requires rig skeleton: R;
    requires surface s: Surf;
    bind bone root to skeleton.root;
    geometry {
      bone root {
        cube torso { at = (-0.5 * 4u, 0u, -4u * 0.5); size = (8u * 0.5, 0.5 * 8u, 4u); surface = s.body; }
      }
    }
  }
  settings { density = 16; forward = north; }
  skeleton = S;
  use body : Body { skeleton = R; s = skin; }
}`,
);
assert.equal(fracGeom.ok, true, 'frac_geom');

assert.deepEqual(
  evaluateAssetExpression(
    { kind: 'binary', operator: '/', left: num(6n), right: num(3n), span: sp },
    emptyVals,
  ),
  {
    ok: true,
    value: {
      kind: 'number',
      type: 'integer',
      value: { numerator: 2n, denominator: 1n, unit: 'plain' },
    },
  },
);
const nonIntDiv = checkAssetExpression(
  { kind: 'binary', operator: '/', left: num(3n), right: num(2n), span: sp },
  emptyTypes,
);
assert.equal(nonIntDiv.ok, false);
assert.equal(nonIntDiv.diagnostics[0]?.code, 'asset.value.invalid-type');
assert.deepEqual(nonIntDiv.diagnostics[0]?.span, sp);

const badVecMember = checkAssetExpression(
  {
    kind: 'member',
    object: { kind: 'vector', values: [num(1n, 1n, 'unit'), num(2n, 1n, 'unit')], span: sp },
    member: 'z',
    span: sp,
  },
  emptyTypes,
);
assert.equal(badVecMember.ok, false);
assert.equal(badVecMember.diagnostics[0]?.code, 'asset.value.invalid-member');

assert.equal(
  toAssetCanonicalNumber(assetExactNumber(BigInt(MAX_SAFE) + 1n, 1n, 'plain'), INTEGER_BOUNDARY, sp)
    .ok,
  false,
);
const rationalOverflow = checkAssetExpression(num(1n << 512n), emptyTypes);
assert.equal(rationalOverflow.ok, false);
assert.equal(rationalOverflow.diagnostics[0]?.code, 'asset.value.rational-limit');

let deep: ProgramExpr = num(1n);
for (let i = 0; i < 16384; i += 1) deep = { kind: 'unary', operator: '+', operand: deep, span: sp };
const budgetRes = checkAssetExpression(deep, emptyTypes);
assert.equal(budgetRes.ok, false);
assert.equal(budgetRes.diagnostics[0]?.code, 'asset.value.expression-limit');
assert.deepEqual(budgetRes.diagnostics[0]?.span, sp);

const [canine] = compileActors({
  canine: quadrupedSource('canine', 'quadruped', 'CanineBody').replace(
    'moves.quad_bite',
    'moves.quad_gallop',
  ),
});
for (const [name, rise, beats] of [
  ['quad_run', 0.88, '1:right@0 0:right@0.18 1:left@0.18 0:left@0.37'],
  ['quad_gallop', 0.98, '1:left@0 1:right@0.06 0:left@0.25 0:right@0.31'],
] as const) {
  const clip = Object.values(canine!.model.animations).find((c) => c.name === name)!;
  assert.equal(clip.cues?.map((c) => `${c.foot}@${c.time}`).join(' '), beats);
  const pelvis = Object.values(clip.channels).find(
    (c) => c.targetNodeId === 'pelvis' && c.property === 'position',
  )!;
  const y = pelvis.keys.map((k) => Number(k.value[1]));
  assert.ok(Math.abs(Math.max(...y) - Math.min(...y) - rise) < 0.001, name);
}

assert.ok(!canine!.hooks!.anchors.some((a) => a.id === 'stirrup_l'));
for (const [path, actions] of [
  ['creature/classic/bay_courser', ['idle', 'walk', 'trot', 'gallop']],
  ['actor/trail_scout', ['ride', 'mount', 'dismount']],
  ['folk/arcana/field_bow', ['nock', 'draw', 'aim_hold', 'release']],
] as const) {
  const name = path.split('/').at(-1)!;
  const [actor] = compileActors({ [name]: loadStdLibsCached().get(`std/asset/${path}`)! });
  const bound = Object.values(actor!.model.animations).flatMap((clip) => clip.actions);
  for (const action of actions) assert.ok(bound.includes(action), action);
  if (name === 'field_bow') {
    const parts = Object.values(actor!.model.scene.nodes);
    const grip = parts.filter((p) => p.name.includes('/grip_'));
    assert.ok(grip.length);
    const travel = Object.values(actor!.model.animations).flatMap((clip) => {
      if (clip.actions?.includes('bow_idle')) return [];
      const { keys } = Object.values(clip.channels).find((c) => c.targetNodeId === 'nock')!;
      return clip.actions?.includes('nock') ? keys.slice(-1) : keys;
    });
    assert.ok(travel.every(({ value: [x, y] }) => x === 0 && y === 0));
    const z = travel.map(({ value }) => value[2]);
    // Sweep the full draw interval, allowing contact with the shelf.
    for (const id of ['arrow_shaft', 'broadhead']) {
      const arrow = parts.find((p) => p.name.endsWith('/' + id))!;
      assert.ok(arrow.kind === 'cube' && arrow.bounds);
      const { from, to } = arrow.bounds;
      for (const wrap of grip) {
        assert.ok(wrap.kind === 'cube' && wrap.bounds);
        const box = wrap.bounds;
        assert.ok(
          from[0] >= box.to[0] ||
            to[0] <= box.from[0] ||
            from[1] >= box.to[1] ||
            to[1] <= box.from[1] ||
            from[2] + Math.min(...z) >= box.to[2] ||
            to[2] + Math.max(...z) <= box.from[2],
          `${id} crosses ${wrap.name}`,
        );
      }
    }
  }
  if (name === 'bay_courser') {
    const { anchors, colliders } = actor!.hooks!;
    const seat = colliders!.spaces!.find((space) => space.role === 'seat')!;
    assert.deepEqual(seat.origin, [0, 3 / 16, 1.5 / 16]);
    const sockets = anchors.filter((a) => a.schema === 'rig.socket' && a.bone === seat.bone);
    for (const id of ['saddle', 'stirrup_l', 'stirrup_r', 'rein_l', 'rein_r'])
      assert.ok(
        sockets.some((socket) => socket.id === id),
        id,
      );
  }
}

// Both string segments keep their length and centre line at any thickness, nothing else moves, none or less is refused.
for (const name of ['prop/shortbow', 'folk/arcana/field_bow']) {
  const source = loadStdLibsCached().get(`std/asset/${name}`)!;
  const sized = (size: string) => ({
    [name.split('/').at(-1)!]: source.replace('skin = paint;', `skin = paint; ${size}`),
  });
  const [thin, thick] = [0.45, 0.8].map((size) => {
    const [actor] = compileActors(sized(size === 0.45 ? '' : `string_size = ${size}u;`));
    const spans = Object.values(actor!.model.scene.nodes).flatMap((p) =>
      p.kind !== 'cube' || !/\/string_(top|bot)$/.test(p.name)
        ? []
        : [p.bounds!.from.map((v, i) => +(p.bounds!.to[i]! - v + 2 * p.inflate[i]!).toFixed(4))],
    );
    assert.deepEqual(spans, Array(2).fill([size, 9, size]), name);
    return [actor!.model.animations, actor!.hooks?.anchors];
  });
  assert.deepEqual(thin, thick, name);
  for (const size of ['0u', '-0.1u'])
    assert.throws(() => compileActors(sized(`string_size = ${size};`)), /geometry-inflate/, name);
}

// Bedrock keeps one inflate per cube: equal axes are written as before, unequal ones as the box.
for (const [inflate, written] of [
  ['-0.25u', [[2, 2, 2], -0.25]],
  ['(-0.25u,0u,-0.25u)', [[1.5, 2, 1.5], undefined]],
] as const) {
  const [box] = compileActors({
    box: `ashfox 1 model box{settings{density=16;forward=north;profile=prop;} resource F:rig_contract{joint root{parent=none;role=root;channels=rotation;}} skeleton B:F{bind root{parent_origin=(0,0,0);}} skeleton=B; surface C{material=opaque;texture atlas{background=a;background_alpha=255;palette{a=(#404040,#808080,#c0c0c0);}chart c{layout=box;fill=a;}}} component P{requires rig sk:F;requires surface sf:C;bind bone root to sk.root;geometry{bone root{cube c{at=(0,0,0);size=(2u,2u,2u);inflate=${inflate};surface=sf.c;}}}} use p:P{sk=F;sf=C;}}`,
  });
  const file = compiledModelToProjectDocument(box!.model);
  const options = { formatVersion: '1.12.0', identifier: 'geometry.box' } as const;
  const [bone] = buildMinecraftGeometry(file, options)['minecraft:geometry'][0]!.bones;
  assert.deepEqual([bone!.cubes![0]!.size, bone!.cubes![0]!.inflate], written, inflate);
}

// Gait-driven biped locomotion (#3438): 14 states x 5 rigs, cues, neutrality, break-once checks.
const GAIT_CLIPS =
  'idle:0,walk:2,run:2,sprint:2,crouch_idle:0,crouch_walk:2,strafe_left:2,strafe_right:2,backpedal:2,jump:0,fall:0,land:2,sit:0,dodge_roll:2'
    .split(',')
    .map((s) => s.split(':') as [string, string]);
const UPPER =
  'spine,chest,neck,head,left_arm,left_forearm,left_hand,right_arm,right_forearm,right_hand'.split(
    ',',
  );
const gaitList = `import "std/model/motion/humanoid/locomotion" as m; motions = [${GAIT_CLIPS.map(([n]) => `biped_${n} = m.biped_${n}`).join(',')}];`;
for (const skel of 'Biped,GoblinBiped,DwarfBiped,WarlordBiped,TrollBiped'
  .split(',')
  .map((s) => `${s}Skeleton`)) {
  const [prod] = compileActors({
    [skel.toLowerCase()]: bipedSource(skel, skel.toLowerCase(), gaitList),
  });
  const byName = new Map(Object.values(prod!.model.animations).map((c) => [c.name, c]));
  if (skel === 'BipedSkeleton') {
    const model = { ...prod!.model, profile: undefined };
    assert.equal(evaluateAssetQuality({ model }).profile, 'neutral');
    assert.equal(evaluateAssetQuality({ model }, { profile: 'prop' }).profile, 'prop');
    const doc = compiledModelToProjectDocument(model);
    assert.equal(evaluateProductionReadiness(doc).counts.idleClips, 3);
  }
  for (const [short, n] of GAIT_CLIPS) {
    const clip = byName.get(`biped_${short}`)!;
    assert.ok(clip && (clip.loop !== 'loop' || loopClipTransformChannelsClose(clip)), short);
    // The roll is a full body action. Every other state leaves the upper body to its own layer.
    const upper = Object.values(clip.channels).some((ch) => UPPER.includes(ch.targetNodeId));
    assert.equal(upper, short === 'dodge_roll', short);
    const cues = (clip.cues ?? []).filter((c) => c.kind === 'sound');
    assert.ok(cues.length === Number(n) && cues.every((c, i) => !i || c.time >= cues[i - 1]!.time));
    assert.ok(cues.every((c) => c.name === 'footstep_default'));
    if (skel === 'BipedSkeleton' && clip.purpose === 'stride') {
      const sample = prepareBonePoseSampler(prod!.model.scene.nodes, buildChannelLookup(clip));
      const rolling = new Set<string>();
      for (let ms = 0; ms <= Math.round(clip.durationSeconds * 1000); ms++) {
        const pose = sample(ms / 1000);
        for (const side of ['left', 'right']) {
          const foot = pose.get(side + '_foot')!;
          const heel = worldPointOf(foot, [0, -1.5, 1.8]);
          const toe = worldPointOf(foot, [0, -1.5, -2.2]);
          if (heel[1] - toe[1] > 1) rolling.add(side);
          for (const x of [-1.9, 2.1]) {
            for (const z of [-2.2, -3.25, 1.8]) {
              const [, y] = worldPointOf(foot, [side === 'left' ? -x : x, -1.5, z]);
              assert.ok(y >= -0.0002, `${short} ${side} sole at ${ms}ms: ${y}`);
            }
          }
        }
      }
      assert.equal(rolling.size, 2, `${short} should roll off the toe during swing`);
    }
  }
}
const gaitCfg = makeDirectoryConfig({
  name: 'gm',
  packageName: 'p',
  root: 'assets/models',
  entries: [{ name: 'gm', path: 'gm.ashfox' }],
});
const compileGaitDsl = (preset: string, extra: string, loop = 'loop', cues = '') => {
  const src = bipedSource(
    'BipedSkeleton',
    'gm',
    `motion m : biped.BipedRig { purpose = action; duration = 1s; fps = 24; loop = ${loop}; ${cues} layer l : ${preset} { ${extra} } } motions = [m = m];`,
  );
  return {
    src,
    res: compileDirectoryWorkspace(
      gaitCfg,
      [{ path: 'assets/models/gm.ashfox', source: src }],
      loadStdLibsCached(),
    ),
  };
};
for (const [bad, code, preset = 'biped_walk', target = bad, msgRe, loop = 'loop'] of [
  ['stance_duty = 0;', 'asset.invalid-gait-contact'],
  ['foot_l = none; foot_r = none;', 'asset.invalid-gait-contact'],
  ['arm_swing = 25deg;', 'asset.invalid-property'],
  ['counter_twist = 15deg;', 'asset.invalid-property'],
  ['arm_swing = 0deg;', 'asset.invalid-property'],
  ['speed = 1;', 'asset.invalid-property', 'biped_stand'],
  ['direction = (1, 0, 0);', 'asset.invalid-property', 'biped_stand'],
  ['stride = 4u;', 'asset.invalid-property', 'biped_stand'],
  ['lift = 5u;', 'asset.invalid-property', 'biped_jump'],
  ['stance_duty = 0.5;', 'asset.invalid-property', 'biped_jump'],
  ['phase_offset = 0.2;', 'asset.invalid-property', 'biped_jump'],
  ['lift = 5u;', 'asset.invalid-property', 'biped_fall'],
  ['bounce = 5u;', 'asset.invalid-property', 'biped_dodge_recovery'],
  ['speed = 0.4; stride = 2u;', 'asset.invalid-property', 'biped_walk', 'stride = 2u;', /speed/],
  ['stride = 2u; speed = 0.4;', 'asset.invalid-property', 'biped_walk', 'speed = 0.4;', /stride/],
  ['footstep_sound = test;', 'asset.invalid-property', 'avian_glide', undefined, /footstep_sound/],
  ['left_foot_anchor = pelvis;', 'asset.invalid-property', 'avian_glide', undefined, /left_foot/],
  ['right_foot_anchor = pelvis;', 'asset.invalid-property', 'avian_glide', undefined, /right_foot/],
  ['foot_r = leg_l;', 'asset.duplicate-ik-limb', 'biped_walk', undefined, /foot_r.*foot_l/],
  ['foot_l = leg_r;', 'asset.duplicate-ik-limb', 'biped_walk', undefined, /foot_l.*foot_r/],
  ['foot_l = leg_l; foot_r = leg_l;', 'asset.duplicate-ik-limb', , 'foot_r = leg_l;', /foot_r/],
  [
    'foot_l = none; left_foot_anchor = pelvis;',
    'asset.invalid-property',
    'biped_walk',
    'left_foot_anchor = pelvis;',
    /left_foot_anchor/,
  ],
  [
    'left_foot_anchor = pelvis;',
    'asset.invalid-property',
    'biped_jump',
    undefined,
    /left_foot_anchor/,
    'once',
  ],
] as readonly (readonly [string, string, string?, string?, RegExp?, string?])[]) {
  const { src, res } = compileGaitDsl(
    preset,
    `torso = none; arm_l = none; arm_r = none; thigh_l = none; shin_l = none; thigh_r = none; shin_r = none; ${bad}`,
    loop,
  );
  assert.ok(!res.ok && !('products' in res), `${preset}:${bad}`);
  const diag = res.diagnostics.find((d) => d.code === code);
  assert.ok(diag, `${preset}:${bad}`);
  if (code !== 'asset.invalid-gait-contact') {
    const start = src.indexOf(target);
    const span = diag.location?.span;
    const msgOk = msgRe ?? (preset === 'biped_walk' ? /layer/i : new RegExp(preset));
    assert.ok(
      span?.start.offset === start &&
        span.end.offset === start + target.length - 1 &&
        msgOk.test(diag.message),
      `${preset}:${bad}`,
    );
  }
}
const animJson = (p: string, preset = 'biped_walk') => {
  const { res } = compileGaitDsl(preset, p);
  assert.ok(res.ok && res.products[0]?.kind === 'model', p);
  return JSON.stringify(res.products[0].model.animations);
};
assert.notEqual(animJson('speed = 0.4;'), animJson('speed = 1.2;'));
assert.notEqual(animJson('stride = 2u;'), animJson('stride = 4u;'));
assert.notEqual(animJson('arm_swing = 0deg;', 'avian_glide'), animJson('', 'avian_glide'));
// Sound changes delivery, never the scheduled touchdown.
const softStep = `ashfox 1 sound soft_step { profile = foley; duration = 0.2s; seed = 1;
  voice v : noise { color = white; gain { env = ad; attack = 0ms; peak = 0.5; curve = exp; } }
  seq s { step a { voice = v; at = 0ms; duration = 80ms; } } master { peak = -1.5db; } }`;
for (const invalid of [
  '0.4s..0.4s event "blade" as hit_window',
  '0.5s..0.2s event "blade" as cancel_window',
  '0.2s event "shot" at ghost as projectile_release',
  '0.3s event "bolt" id shot',
]) {
  const cues = `cue 0s event "start" id shot; cue ${invalid};`;
  const { src, res } = compileGaitDsl('biped_walk', '', 'loop', cues);
  assert.ok(!res.ok);
  const issue = res.diagnostics.find((d) => d.code === 'asset.invalid-property');
  assert.equal(issue?.location?.span?.start.offset, src.indexOf('cue ' + invalid));
}
const bound = 'footstep_sound = soft_step;';
for (const [binding, sounds, expected] of [
  ['', [], ['contact 0:left left_foot 0.02', 'contact 0:right pelvis 0.52']],
  [bound, [], 'workspace.cue.missing_sound'],
  [bound, [softStep], ['soft_step 0:left left_foot 0.02', 'soft_step 0:right pelvis 0.52']],
] as const) {
  const { src } = compileGaitDsl('biped_walk', `${binding} right_foot_anchor = pelvis;`);
  const entries = ['models/gm', 'sounds/soft_step']
    .slice(0, 1 + sounds.length)
    .map((path) => ({ name: path.split('/')[1]!, path: `${path}.ashfox` }));
  const extra = { strictCues: true };
  const res = compileDirectoryWorkspace(
    makeDirectoryConfig({ name: 'gm', entries, extra }),
    [src, ...sounds].map((source, i) => ({ path: `assets/${entries[i]!.path}`, source })),
    loadStdLibsCached(),
  );
  const model = res.ok ? res.products.find((p) => p.kind === 'model') : undefined;
  const cues = model && Object.values(model.model.animations)[0]!.cues;
  if (res.ok)
    assert.ok(
      cues?.every((c) => c.semantic === 'footstep' && c.kind === (binding ? 'sound' : 'event')),
    );
  assert.deepEqual(
    res.ok
      ? (cues ?? []).map((c) => `${c.name} ${c.foot} ${c.anchor} ${c.time}`)
      : res.diagnostics[0]?.code,
    expected,
  );
}
assert.equal(compileGaitDsl('biped_jump', 'left_foot_anchor = pelvis;', 'loop').res.ok, true);
for (const count of [1, 2, 3, 4]) {
  const legs = Array.from({ length: count * 2 }, (_, i) => 'leg' + i);
  const groups = [0, 1].map((g) => legs.filter((_, i) => (i + Math.floor(i / 2)) % 2 === g));
  const pairs = legs.flatMap((id, i) => (i % 2 ? [] : [`(${id},${legs[i + 1]})`]));
  const chains = legs.map(
    (id) => `ik_limb ${id} { chain=(${id}a,${id}b);end_effector=${id}c;pole=(0,0,1); }`,
  );
  const src = flapAsset(
    'contact',
    [
      ['body', null, 'hips', 'position, rotation', 5],
      ['chest', 'body', 'chest', 'rotation', 1],
      ...legs.flatMap((id, i): FlapJointSpec[] => [
        [id + 'a', 'body', 'upper_limb', 'rotation', 0],
        [id + 'b', id + 'a', 'lower_limb', 'rotation', -2],
        [
          id + 'c',
          id + 'b',
          `end_limb; limb = leg; side = ${i % 2 ? 'right' : 'left'}`,
          'rotation',
          -2,
        ],
      ]),
    ],
    `layer l : indexed { torso=none; pairs=[${pairs}];groups=[(0.1,${groups[0]}),(0.6,${groups[1]})];neighbors=[(leg0,leg1)];stance_duty=0.55;stride=2u; }`,
  ).replace('  }\n  export skeleton', chains.join(' ') + ' }\n  export skeleton');
  for (const length of [2, 3]) {
    const res = compile(
      'contact',
      src
        .replaceAll('-2u, 0u); frame', `-${length}u, 0u); frame`)
        .replace('5u, 0u); frame', `${2 * length + 1}u, 0u); frame`),
    );
    assert.ok(res.ok, JSON.stringify(res.ok ? [] : res.diagnostics));
    const clip = Object.values(res.products[0]!.model.animations)[0]!;
    assert.ok(loopClipTransformChannelsClose(clip));
    assert.deepEqual(
      clip.cues?.map((c) => [c.foot, c.anchor, c.time]),
      groups.flatMap((g, j) =>
        g.map((id) => {
          const i = legs.indexOf(id);
          return [`${Math.floor(i / 2)}:${i % 2 ? 'right' : 'left'}`, id + 'c', j ? 0.6 : 0.1];
        }),
      ),
    );
  }
  if (count === 1) {
    const settings = 'phase_offset=0.25;hip_sway=3;lean=12deg;counter_twist=6deg;lift=1u;';
    const zero = 'phase_offset=0;hip_sway=0;lean=0deg;counter_twist=0deg;lift=0u;';
    const gait = (profile: string, local = '') => {
      const layer = `layer l : paw { pairs=[(leg0,leg1)]; groups=[(0,leg0),(0.5,leg1)]; stride=2u; ${local} }`;
      return compile(
        'contact',
        src
          .replace('fps = 20', 'fps = 16')
          .replace('ik_limb leg0', `profile paw : indexed { ${profile} } ik_limb leg0`)
          .replace(/layer l : indexed [^}]+}/, layer),
      );
    };
    for (const override of ['', zero]) {
      const inherited = gait(settings, override);
      const direct = gait('', override || settings);
      assert.ok(inherited.ok && direct.ok);
      const clip = Object.values(inherited.products[0]!.model.animations)[0]!;
      assert.deepEqual(
        clip.cues?.map((c) => c.time),
        override ? [0, 0.5] : [0.25, 0.75],
      );
      const initial = (id: string) =>
        Object.values(clip.channels).find((c) => c.targetNodeId === id && c.property === 'rotation')
          ?.keys[0]?.value;
      assert.deepEqual(initial('body'), override ? undefined : [0, -6, -3]);
      assert.deepEqual(initial('chest'), override ? undefined : [12, 6, 0]);
      assert.deepEqual(clip, Object.values(direct.products[0]!.model.animations)[0]);
    }
    for (const [field, code] of [
      ['lift=-1u;', 'asset.invalid-gait-contact'],
      ['arm_swing=0deg;', 'asset.invalid-property'],
    ] as const) {
      for (const bad of [gait(field), gait('', field)]) {
        assert.ok(!bad.ok && bad.diagnostics.some((d) => d.code === code), field);
      }
    }
    for (const [duration, times] of [
      [0.05, [0.005, 0.03]],
      [0.1, [0.01, 0.06]],
      [1, [0.1, 0.6]],
    ] as const) {
      for (const drive of ['stride=2u', 'speed=2']) {
        const result = compile(
          'contact',
          src
            .replace('1s; fps = 20', `${duration}s; fps = 60`)
            .replace('stride=2u', `${drive};turn=10deg`),
        );
        assert.ok(result.ok, JSON.stringify(result.ok ? [] : result.diagnostics));
        const clip = Object.values(result.products[0]!.model.animations)[0]!;
        assert.ok(loopClipTransformChannelsClose(clip));
        assert.deepEqual(
          clip.cues?.map((cue) => cue.time),
          times,
        );
        const travel = clip.travel!;
        assert.equal(travel.durationSeconds, duration);
        assert.ok(Math.abs(travel.cycle.radians - Math.PI / 18) < 1e-9);
        const distance = drive === 'stride=2u' ? 2 / 0.55 : 2 * duration;
        assert.ok(Math.abs(travel.speed * duration * 16 - distance) < 1e-9);
      }
    }
  }
  if (count === 4) {
    for (const [from, to, code] of [
      ['0.6,', '0.4,', 'asset.invalid-gait-contact'],
      ['leg0,leg1)', 'leg0,leg0)', 'asset.invalid-property'],
      ['0.1,leg0', '0.1,missing', 'asset.invalid-property'],
      ['2u; }', '80u; }', 'asset.ik-unreachable'],
    ] as const) {
      const bad = compile('contact', src.replace(from, to));
      assert.ok(!bad.ok && bad.diagnostics.some((d) => d.code === code), code);
    }
  }
}
const oneFoot = compile(
  'one_foot_no_left',
  flapAsset(
    'one_foot_no_left',
    [
      ['pelvis', null, 'hips', 'position, rotation', 4],
      ['thigh_r', 'pelvis', 'upper_limb', 'rotation', 0],
      ['shin_r', 'thigh_r', 'lower_limb', 'rotation', -2],
      ['foot_r', 'shin_r', 'end_limb', 'rotation', -2],
    ],
    'layer l : biped_walk { torso = none; arm_l = none; arm_r = none; thigh_l = none; shin_l = none; foot_l = none; foot_r = leg_r; footstep_sound = step; }',
  )
    .replaceAll(/role = (upper|lower|end)_limb;/g, 'role = $1_limb; limb = leg; side = right;')
    .replace(
      '  }\n  export skeleton S : R {',
      '  ik_limb leg_r { chain = (thigh_r, shin_r); end_effector = foot_r; pole = (0, 0, -1); }\n  }\n  export skeleton S : R {',
    ),
);
assert.equal(oneFoot.ok, true, JSON.stringify(oneFoot.ok ? [] : oneFoot.diagnostics));
assert.deepEqual(
  (Object.values(oneFoot.products[0]!.model.animations)[0]!.cues ?? []).map((c) => [
    c.name,
    c.anchor,
    c.time,
  ]),
  [['step', 'foot_r', 0.52]],
);
const jumpApex = ['4.2u', '10u'].map((b) => {
  const { res } = compileGaitDsl('biped_jump', `bounce = ${b};`, 'once');
  assert.equal(res.ok, true, b);
  const p = res.products[0];
  assert.ok(p?.kind === 'model', b);
  const anim = Object.values(p.model.animations)[0]!;
  const ch = Object.values(anim.channels).find(
    (c) => c.targetNodeId === 'pelvis' && c.property === 'position',
  )!;
  return Math.max(...ch.keys.map((k) => Number(k.value[1])));
});
assert.ok(Math.abs(jumpApex[1]! - jumpApex[0]! - 5.8) < 0.05, `${jumpApex}`);

// Ground takes the nearest used pixel: [name, used areas, x, y, expected RGBA] on a 7x5 atlas.
const GREEN = [0, 255, 0, 255];
const island = (id: string, color: string, x: number) => ({
  id,
  color,
  alpha: 255,
  x,
  y: 1,
  width: 2,
  height: 2,
});
const rect = (x: number, bits?: string) => ({ x, y: 1, width: 2, height: 2, bits });
for (const [name, used, x, y, expected] of [
  ['odd corner', [rect(1), rect(4)], 6, 4, [255, 0, 255, 255]],
  ['one pixel gap takes the earlier island', [rect(1), rect(4)], 3, 1, GREEN],
  ['painted magenta is used and kept', [rect(1), rect(4)], 4, 1, [255, 0, 255, 255]],
  ['empty coverage', [], 0, 0, [16, 32, 48, 255]],
  ['cut-out hole keeps its alpha', [rect(1, '1001')], 2, 1, [0, 255, 0, 0]],
] as const) {
  const { rgba } = rasterizeCanonicalTexture(7, 5, {
    background: '#102030',
    backgroundAlpha: 255,
    canvasDetails: [island('a', '#00ff00', 1), island('b', '#ff00ff', 4)],
    alphaMasks: name.startsWith('cut')
      ? [{ id: 'm', x: 2, y: 1, width: 1, height: 1, bits: '0' }]
      : [],
    used,
  });
  assert.deepEqual([...rgba].slice((y * 7 + x) * 4, (y * 7 + x + 1) * 4), expected, name);
}
const odd = compile(
  'wolf',
  VALID_ASSET_SOURCE.replace('atlas = (16px, 8px)', 'atlas = (19px, 9px)'),
);
assert.ok(odd.ok && odd.products[0]?.kind === 'model');
const wolfSkin = Object.values(odd.products[0].model.textures)[0]!;
assert.deepEqual(wolfSkin.raster?.used, [{ x: 0, y: 0, width: 16, height: 8 }], 'packer coverage');
