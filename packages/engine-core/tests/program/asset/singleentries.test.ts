import './assembly';
import './preview';
import './bindings';
import { ASSET_CURVES, ASSET_VALUE_TYPES } from '../../../src/project/program/asset/baseTypes';
import { LAYER_MODES } from '../../../src/animation/contract';
import { TRANSFORM_CHANNELS } from '../../../src/model/motion';
import assert from 'node:assert/strict';
import type { AssetJointLimitsDecl } from '../../../src/project/program/asset/contract';
import { readFields, schemas } from '../../../src/project/program/syntax/modelReader';
import { parseAssetSource } from '../../../src/project/program/asset/parse';

const path = 'parts.ashfox';
const source = `ashfox 1
module parts {
  component Body {
    geometry { bone root {} }
  }
  component Hand {
    geometry { bone fingers {} }
  }
  resource Rig : rig_contract {
    joint elbow {
      channels = rotation;
      limits { pitch = 0..1; yaw = 2..3; roll = 4..5; }
    }
    joint wrist {
      channels = rotation;
      limits { pitch = 6..7; }
    }
  }
}`;

const valid = parseAssetSource(source, path);
assert.deepEqual(valid.diagnostics, []);
assert.ok(valid.unit);
const [body, hand, rig] = valid.unit.declarations;
assert.ok(body?.kind === 'component');
assert.ok(hand?.kind === 'component');
assert.ok(rig?.kind === 'rig-contract');
assert.equal(body.geometry.statements.length, 1);
assert.equal(hand.geometry.statements.length, 1);

const [elbow, wrist] = rig.joints;
assert.ok(elbow?.limits);
assert.ok(wrist?.limits);
const rangeText = (range: AssetJointLimitsDecl['pitch']) =>
  range?.map(({ span }) => source.slice(span.start.offset, span.end.offset));
assert.deepEqual(rangeText(elbow.limits.pitch), ['0', '1']);
assert.deepEqual(rangeText(elbow.limits.yaw), ['2', '3']);
assert.deepEqual(rangeText(elbow.limits.roll), ['4', '5']);
assert.deepEqual(rangeText(wrist.limits.pitch), ['6', '7']);
assert.equal(wrist.limits.yaw, null);
assert.equal(wrist.limits.roll, null);

const assertDuplicate = (
  original: string,
  duplicate: string,
  token: string,
  code: string,
  message: string,
): void => {
  const invalid = source.replace(original, original + duplicate);
  const offset = source.indexOf(original) + original.length + duplicate.indexOf(token);
  const parsed = parseAssetSource(invalid, path);
  assert.equal(parsed.unit, null);
  assert.equal(parsed.diagnostics.length, 1);
  const [diagnostic] = parsed.diagnostics;
  assert.ok(diagnostic);
  assert.equal(diagnostic.code, code);
  assert.equal(diagnostic.message, message);
  assert.equal(diagnostic.path, path);
  assert.equal(diagnostic.span.start.offset, offset);
  assert.equal(diagnostic.span.end.offset, offset + token.length);
};

assertDuplicate(
  'geometry { bone root {} }',
  '\n    geometry { bone duplicate {} }',
  'geometry',
  'asset.duplicate-geometry',
  'A component may contain only one geometry block.',
);
assertDuplicate(
  'limits { pitch = 0..1; yaw = 2..3; roll = 4..5; }',
  '\n      limits { yaw = 8..9; }',
  'limits',
  'asset.duplicate-joint-limits',
  'A joint may contain only one limits block.',
);

for (const axis of ['pitch', 'yaw', 'roll']) {
  assertDuplicate(
    'roll = 4..5;',
    ` ${axis} = 8..9;`,
    axis,
    'asset.duplicate-limit-axis',
    `Joint limit axis "${axis}" may be declared only once per limits block.`,
  );
}

const parseModel = (body: string) =>
  parseAssetSource('ashfox 1 model Probe { ' + body + ' }', path);
const texture = (body: string) => 'surface Coat: Skin { texture Atlas { ' + body + ' } }';
const rigBody = (body: string) => 'resource Rig : rig_contract { ' + body + ' }';
const motion = (body: string) => 'motion Run : Rig { ' + body + ' }';
for (const body of [
  ...TRANSFORM_CHANNELS.flatMap((channel) => [
    rigBody(`joint arm { channels = ${channel}; }`),
    motion(`track arm.${channel} {}`),
  ]),
  ...ASSET_CURVES.map((curve) =>
    motion(`track arm.rotation { key 0s = (0deg,0deg,0deg) ${curve}; }`),
  ),
  ...ASSET_VALUE_TYPES.map((type) => `component A { param x: ${type}; }`),
  ...LAYER_MODES.map((mode) => motion(`layer look : ${mode} { mode = ${mode}; }`)),
  'settings { forward = north; density = 4 * 4; profile = prop; } hitzone core { bone = Root; tag = "Upper Body"; }',
  'connect body.socket -> tool.mount; variant alt { state = damaged; color = #123456; break_sound = "crack"; }',
  'component Frame { geometry { bone Root { cylinder leg { axis = z; radius = 2u; } } } }',
  rigBody(
    'joint arm { channels = [position, rotation, scale]; role=wing;limb=wing;side=none; } socket grip: Tool { joint = arm; capacity = many; }',
  ),
  'resource Skin : surface_contract { chart a { layout = flat;} material = double; }',
  texture(
    'grain none; tone painterly; chart a { layout = box; face north { fill = wool; } pattern edge { width = 1px; } }',
  ),
  motion('track arm.rotation { key 0s = (0deg,0deg,0deg) smooth; } cue 0s event "new_tag";'),
  'preview low { size = (16, 2048); fps = 1; zoom = 0.1; elevation = -89; }',
  'preview high { size = (2048, 16); fps = 30; zoom = 10; elevation = 89; }',
]) {
  const parsed = parseModel(body);
  assert.deepEqual(parsed.diagnostics, [], body);
  assert.ok(parsed.unit);
  assert.deepEqual(parsed, parseModel(body));
}
for (const [body, code] of [
  ['settings { density = 16; }', 'invalid-forward'],
  ['settings { forward = "north"; }', 'invalid-forward'],
  ['settings { forward = north; profile = prpo; }', 'invalid-profile'],
  ['settings { forward = north; constructor = 1; }', 'invalid-property'],
  ['settings { forward = east; forward = west; }', 'duplicate-property'],
  ['variant alt { state = other; }', 'invalid-damage-state'],
  ['variant alt { break_sound = fx; }', 'invalid-property'],
  ['hitzone a { tag = torso; }', 'missing-hitzone-bone'],
  ['hitzone a { bone = "root"; }', 'missing-hitzone-bone'],
  ['hitzone a { bone = arm; shape = circle; }', 'invalid-hitzone-shape'],
  ['hitzone a { bone = arm; tag = 2; }', 'invalid-property'],
  [rigBody('joint arm {}'), 'missing-joint-channels'],
  [rigBody('joint arm { channels = [rotation, bend]; }'), 'invalid-joint-channels'],
  [rigBody('socket grip: Tool { joint = arm; }'), 'missing-socket-capacity'],
  [rigBody('socket grip: Tool { joint = arm; capacity = two; }'), 'invalid-socket-capacity'],
  [rigBody('socket grip: Tool { capacity = one; }'), 'missing-socket-joint'],
  [rigBody('anchor hand { offset = 1u; }'), 'missing-anchor-joint'],
  [rigBody('handedness = left; handedness = right;'), 'duplicate-handedness'],
  ['resource Grip : socket_contract { handedness = both; }', 'invalid-handedness'],
  ['component A { requires type port: Rig; }', 'invalid-port-domain'],
  ['component A { provides socket port: Grip; }', 'missing-socket-capacity'],
  ['component A { geometry { cylinder c { axis = a; } } }', 'invalid-geometry-property'],
  ['resource S : surface_contract { chart a { layout = round; } }', 'invalid-chart-layout'],
  [
    'resource S : surface_contract { chart a { layout = box; coverage = full; } }',
    'invalid-coverage',
  ],
  ['resource S : surface_contract { material = shiny; }', 'invalid-material'],
  [texture('grain unknown;'), 'invalid-grain'],
  [texture('grain soft { seed = 1; seed = 2; }'), 'duplicate-property'],
  [texture('tone flat;'), 'invalid-tone'],
  [texture('chart a { layout = box; face upper {} }'), 'invalid-face'],
  [texture('chart a { layout = box; pattern edges {} }'), 'invalid-pattern'],
  [texture('chart a { layout = box; pattern edge { paint = red; } }'), 'invalid-property'],
  [texture('chart a { layout = flat; face north {} }'), 'invalid-scope'],
  [texture('chart a { layout = box; stamp A {} }'), 'invalid-scope'],
  [texture('chart a { layout = flat; coverage = 1; }'), 'retired-coverage'],

  [motion('layer look { mode = nonsense; }'), 'invalid-property'],
  ['component A { param x: nonsense; }', 'invalid-slot-type'],
  [motion('track arm.rotation { key 0s = (0deg,0deg,0deg) nonsense; }'), 'missing-interpolation'],
  [motion('track arm.twist {}'), 'invalid-motion-property'],
  [motion('loop = looop;'), 'invalid-motion-loop'],
  [motion('cue 0s event "test" { value = 1; value = 2; }'), 'duplicate-property'],
  [motion('layer base { gait biped_walk { strid = 1; } }'), 'invalid-property'],
  [motion('layer base { gait unknown {} }'), 'invalid-property'],
  [motion('cue 0s effect "test";'), 'invalid-property'],
  [motion('wave arm.rotation.w = breath();'), 'invalid-property'],
  [motion('ik leg { lock = 1s; }'), 'invalid-property'],
  [motion('secondary arm : bone {}'), 'invalid-property'],
  ...[
    'size = (15,16)',
    'size = (16,2049)',
    'fps = 1.5',
    'zoom = 0.09',
    'elevation = -90',
    'mode = other',
    'size = (16,16); size = (32,32)',
    'unknown = true',
  ].map((p) => ['preview { ' + p + '; }', 'invalid-declaration'] as const),
] as const) {
  const parsed = parseModel(body);
  assert.equal(parsed.unit, null, body);
  assert.deepEqual(
    parsed.diagnostics.map((d) => d.code),
    ['asset.' + code],
    body,
  );
  assert.deepEqual(parsed.diagnostics, parseModel(body).diagnostics);
  assert.equal(parsed.diagnostics[0]?.path, path);
}

for (const layer of [
  'layer base : biped_walk { stride = 1; weight = 1; }',
  'layer base { gait biped_walk { stride = 1; } weight = 1; }',
  'layer base { gait = biped_walk; stride = 1; weight = 1; }',
]) {
  const parsed = parseModel(motion(layer));
  assert.deepEqual(parsed.diagnostics, [], layer);
  const decl = parsed.unit?.declarations[0];
  assert.ok(decl?.kind === 'motion');
  const [base] = decl.layers;
  assert.equal(base?.gait?.kind, 'biped_walk');
  assert.deepEqual(
    base?.gait?.properties.map((p) => p.name),
    ['stride'],
  );
  assert.deepEqual(
    base?.properties.map((p) => p.name),
    ['weight'],
  );
}

for (const [layer, token, code] of [
  ['layer base : unknown { gait biped_walk {} }', 'unknown', 'invalid-property'],
  ['layer base { gait unknown {} gait biped_walk {} }', 'unknown', 'invalid-property'],
  ['layer base { gait = unknown; gait = biped_walk; }', 'unknown', 'invalid-property'],
  [
    'layer base { gait biped_walk { stride = 1; } gait biped_run { lift = 2; } }',
    'gait',
    'duplicate-gait',
  ],
  ['layer base { gait = biped_walk; gait = biped_walk; }', 'gait', 'duplicate-gait'],
  ['layer base : biped_walk { gait = biped_run; }', 'gait', 'duplicate-gait'],
  ['layer base { gait = biped_walk; gait unknown {} }', 'gait', 'duplicate-gait'],
  ['layer base : biped_walk { gait biped_run {} }', 'gait', 'duplicate-gait'],
  ['layer base { gait biped_walk {} gait = biped_run; }', 'gait', 'duplicate-gait'],
] as const) {
  const input = 'ashfox 1 model Probe { ' + motion(layer) + ' }';
  const parsed = parseAssetSource(input, path);
  assert.equal(parsed.unit, null, layer);
  assert.equal(parsed.diagnostics.length, 1, layer);
  const [first] = parsed.diagnostics;
  assert.ok(first);
  assert.equal(first.code, 'asset.' + code, layer);
  assert.equal(first.path, path);
  const offset = input.lastIndexOf(token);
  assert.equal(first.span.start.offset, offset, layer);
  assert.equal(first.span.end.offset, offset + token.length, layer);
}

// Reuse the same names across instances while retaining the exact argument and block ASTs.
const bindings = Array.from({ length: 128 }, (_, i) => 'p' + i + ' = ' + i + 'u;').join(' ');
const repeated = parseModel(
  'use first : Part { width = base_width + 2u; ' +
    bindings +
    ' } use second : Part { width = 3u; ' +
    bindings +
    ' }',
);
assert.deepEqual(repeated.diagnostics, []);
const assembly = repeated.unit?.declarations[0];
assert.ok(assembly?.kind === 'asset');
assert.deepEqual(
  assembly.uses.map((use) => use.parameterSets[0]?.value.kind),
  ['binary', 'number'],
);
const reader = { abort: () => assert.fail(), failSpan: () => assert.fail() };
const untouched = {
  name: 'custom',
  span: assembly.span,
  get value(): never {
    return assert.fail('Source expressions must stay in the AST.');
  },
};
for (const schema of [schemas.use, schemas.palette, schemas.variant, schemas.cuePayload]) {
  assert.deepEqual(readFields(reader, schema, [untouched], assembly.span), {});
}
for (const use of assembly.uses) {
  assert.equal(use.parameterSets.length, 129);
  assert.deepEqual(readFields(reader, schemas.use, use.parameterSets, use.span), {});
  assert.deepEqual(readFields(reader, schemas.palette, use.parameterSets, use.span), {});
}
for (const [body, token, code, message] of [
  [
    'use first : Part { a = 2; a = 3; }',
    'a = 3',
    'duplicate-parameter-set',
    'use "a": Expected unique field, got a.',
  ],
  [
    texture('palette { blue = #123456; blue = #abcdef; }'),
    'blue = #abcdef',
    'texture.duplicate-property',
    'palette "blue": Expected unique field, got blue.',
  ],
  [
    'component A { geometry { expression_slot slot { axis = 3; red = 2; } } }',
    'axis = 3',
    'invalid-geometry-property',
    'expression_slot "axis": Expected expression_slot field, got axis. Expected at | rotate | visible | pivot | size | u_axis | v_axis | offset | placement. Did you mean "u_axis"?',
  ],
] as const) {
  const parsed = parseModel(body);
  assert.equal(parsed.diagnostics.length, 1);
  const diagnostic = parsed.diagnostics[0]!;
  assert.equal(diagnostic.code, 'asset.' + code);
  assert.equal(diagnostic.message, message);
  assert.equal(
    parsed.source.slice(diagnostic.span.start.offset, diagnostic.span.end.offset),
    token,
  );
}

for (const body of ['shade voxel;', 'chart a { layout = flat; shade voxel; }']) {
  const parsed = parseModel(texture(body));
  assert.equal(parsed.diagnostics[0]?.span.start.offset, parsed.source.indexOf('shade'));
  assert.match(parsed.diagnostics[0]!.code, /(?:unknown|invalid)-property/);
}
const slotDiagnostics = (count: number, extra: string) => {
  const names = Array.from({ length: count }, (_, i) => 'custom' + i + ' = skin.eye; ').join('');
  return parseModel(
    'component A { geometry { expression_slot slot { size = (1u, 1u); ' + names + extra + ' } } }',
  );
};
assert.deepEqual(slotDiagnostics(64, '').diagnostics, []);
assert.equal(
  slotDiagnostics(64, 'custom1 = skin.eye;').diagnostics[0]?.code,
  'asset.duplicate-geometry-property',
);
const diagnosticBytes = (count: number) => {
  const parsed = slotDiagnostics(count, 'mirror_x = true; '.repeat(count));
  assert.equal(parsed.diagnostics.length, Math.min(count, 20));
  assert.equal(parsed.diagnostics[0]?.span.start.offset, parsed.source.indexOf('mirror_x'));
  for (const d of parsed.diagnostics) {
    assert.equal(d.code, 'asset.invalid-geometry-property');
    assert.doesNotMatch(d.message, /custom/);
  }
  return parsed.diagnostics.reduce((sum, d) => sum + d.message.length, 0);
};
assert.equal(diagnosticBytes(20), 2 * diagnosticBytes(10));
assert.equal(diagnosticBytes(128), diagnosticBytes(64));
