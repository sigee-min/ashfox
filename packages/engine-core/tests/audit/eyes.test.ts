import assert from 'node:assert/strict';
import { analyzeSceneGeometry } from '../../src/audit/model/geometry';
import { visibleTexel } from '../../src/audit/model/eyeVisibility';
import {
  IDENTITY_TRANSFORM,
  type PlaneNode,
  type CubeNode,
  type WedgeNode,
  type CylinderNode,
} from '../../src/model/scene';
import { sealCanonicalRgba } from '../../src/textures/textureRecipe/raster';
import { evaluateAssetQuality } from '../../src';
import { compileDirectoryWorkspace } from '../support/camera';

const config = JSON.stringify({
  format: 'ashfox-workspace',
  version: 1,
  name: 'eyes',
  packages: [
    {
      name: 'eyes',
      root: 'assets/models',
      manifest: {
        format: 'ashfox-package',
        version: 1,
        dependencies: [],
        entries: [{ name: 'main', path: 'main.ashfox' }],
        modules: [],
      },
    },
  ],
  include: ['assets/**/*.ashfox'],
  ignore: [],
  build: { directory: 'dist/build' },
  exports: [],
});
const compile = (source: string) =>
  compileDirectoryWorkspace(config, [{ path: 'assets/models/main.ashfox', source }]);
const source = `ashfox 1
model main {
  rig contract R { joint a { parent = none; role = root; channels = rotation; } }
  skeleton S implements R { bind a { parent_origin = (0u,0u,0u); } }
  surface contract Skin {
    material = opaque;
    chart stone box { coverage = opaque; }
    chart bead box { coverage = opaque; }
  }
  surface coat: Skin {
    material = opaque;
    texture atlas {
      density = 2; background = bg; background_alpha = 255;
      palette { bg = #151921; pale = ramp(#cebc98, warm); dark = ramp(#233140, cool); }
      stamp marks {
        size = (8px,4px);
        rect ring { x = 0px; y = 0px; width = 3px; height = 4px; mirror = x; fill = dark; }
        rect core { x = 1px; y = 1px; width = 1px; height = 2px; mirror = x; fill = pale; }
      }
      chart stone box { fill = pale; face north { stamp marks { at = (2px,4px); face_role = eye; protect = true; } } }
      chart bead box { fill = dark; }
    }
  }
  component C {
    requires rig sk: R;
    requires surface paint: Skin;
    bind bone a to sk.a;
    geometry { bone a {
      cube alpha { origin = (-3u,0u,-3u); size = (6u,6u,6u); surface = paint.stone; }
      cube beta { origin = (-2u,1u,-4u); size = (1u,1u,1u); mirror_x = gamma; surface = paint.bead; }
    } }
  }
  settings { density = 16; forward = north; profile = creature; }
  skeleton = S;
  use C as c { sk = R; paint = coat; }
}`;
const valid = compile(source);
assert.ok(valid.ok, JSON.stringify(valid.ok ? null : valid.diagnostics));
const product = valid.products[0]!;
assert.ok(product.kind === 'model');
const { model } = product;
const gate = (m: typeof model) =>
  evaluateAssetQuality({ model: m }).hardGates.find((g) => g.id === 'visible_texture_eyes')!;
assert.ok(gate(model).passed);
const unrelated = source.replace('face_role = eye;', '');
for (const invalid of [
  unrelated,
  source.replace('at = (2px,4px)', 'at = (2px,0px)'),
  source.replace(
    'face_role = eye; protect = true;',
    'face_role = eye; protect = false; } stamp marks { at = (2px,4px);',
  ),
  source.replace('fill = pale; }\n      }', 'fill = dark; }\n      }'),
  source.replace('dark = ramp(#233140, cool)', 'dark = ramp(#00ff00, cool)'),
  source.replace(
    'cube beta { origin = (-2u,1u,-4u); size = (1u,1u,1u); mirror_x = gamma;',
    'cube cover { origin = (-3u,1u,-5u); size = (6u,4u,2u);',
  ),
  source.replace(
    'cube beta { origin = (-2u,1u,-4u); size = (1u,1u,1u);',
    'cube beta { origin = (-2u,2u,-5u); size = (2u,2u,2u);',
  ),
  unrelated.replace('beta', 'magic_eye').replace('gamma', 'neon_eye'),
  source.replace('face north', 'face south'),
  source.replace('cube alpha {', 'cube alpha { visible = false;'),
]) {
  const result = compile(invalid);
  assert.ok(!result.ok);
  assert.ok(
    result.diagnostics.some((d) => d.code === 'asset.missing-visible-eyes'),
    JSON.stringify(result.diagnostics),
  );
}
assert.ok(compile(unrelated.replace('profile = creature', 'profile = prop')).ok);
assert.equal(gate({ ...model, faceRig: undefined }).passed, false);
assert.equal(
  gate({
    ...model,
    faceRig: {
      ...model.faceRig!,
      eyes: model.faceRig!.eyes.map((e) => ({ ...e, pixels: e.pixels.slice(0, 1) })),
    },
  }).passed,
  false,
);

const nonCreature = unrelated.replace('profile = creature', 'profile = prop');
assert.ok(compile(nonCreature.replace('profile = prop', 'profile = block')).ok);
const character = nonCreature.replace('role = root', 'role = head');
const noFace = compile(character);
assert.ok(
  !noFace.ok && noFace.diagnostics.some((d) => d.code === 'asset.missing-visible-eyes'),
  JSON.stringify(noFace.ok ? null : noFace.diagnostics),
);
const invalidRole = compile(source.replace('face_role = eye', 'face_role = marking'));
assert.ok(
  !invalidRole.ok &&
    invalidRole.diagnostics.some((d) => d.code === 'asset.texture.invalid-face-role'),
);
const texture = Object.values(model.textures)[0]!;
const { width, height } = texture;
const erased = {
  ...texture,
  raster: {
    ...texture.raster!,
    alphaMasks: [{ id: 'erase', x: 0, y: 0, width, height, bits: '0'.repeat(width * height) }],
  },
};
assert.equal(gate({ ...model, textures: { [texture.id]: erased } }).passed, false);

// A quarter turn moves the left iris out of the readable height band.

const head = Object.values(model.scene.nodes).find(
  (n) => n.kind === 'cube' && n.id.endsWith('/alpha'),
);
assert.ok(head?.kind === 'cube');
for (const rotation of [0, 90, 180, 270] as const) {
  const north = { ...head.faces.north, rotation };
  const rotated = { ...head, faces: { ...head.faces, north } };
  const shifted: typeof model = {
    ...model,
    faceRig: {
      ...model.faceRig!,
      eyes: model.faceRig!.eyes.map((e) => ({
        ...e,
        pixels: e.pixels.filter((i) => i % width < head.faces.north.uv![0] + 6),
      })),
    },
    scene: { ...model.scene, nodes: { ...model.scene.nodes, [head.id]: rotated } },
  };
  assert.equal(gate(shifted).passed, rotation === 0 || rotation === 180);
}

const accepted = (input: string) => {
  const result = compile(input);
  assert.ok(result.ok, JSON.stringify(result.ok ? null : result.diagnostics));
  const product = result.products[0]!;
  assert.ok(product.kind === 'model');
  assert.ok(gate(product.model).passed);
  return product.model;
};
const rejected = (input: string) => {
  const result = compile(input);
  assert.ok(
    !result.ok && result.diagnostics.some((d) => d.code === 'asset.missing-visible-eyes'),
    JSON.stringify(result.ok ? 'unexpected success' : result.diagnostics),
  );
};

const visor = (mask: string) =>
  source
    .replaceAll('material = opaque;', 'material = cutout;')
    .replace('background_alpha = 255', 'background_alpha = 0')
    .replace(
      'chart bead box { coverage',
      'chart shield flat { coverage = binary; } chart bead box { coverage',
    )
    .replace(
      'chart bead box { fill',
      `chart shield flat { mask { ${mask} } fill = dark; } chart bead box { fill`,
    )
    .replace(
      'cube alpha',
      `plane visor { origin = (3u,0u,-5u); size = (6u,6u); u_axis = (-1u,0u,0u); v_axis = (0u,1u,0u); surface = paint.shield; }
  cube alpha`,
    );
const open = accepted(
  visor(`
  rect top { x = 0px; y = 0px; width = 6px; height = 2px; mirror = y; }
  rect bridge { x = 2.5px; y = 2px; width = 1px; height = 2px; }
`),
);
const visorNode = open.scene.nodes['c/a/visor'];
assert.ok(visorNode?.kind === 'plane');
for (const rotation of [90, 180, 270] as const) {
  const faces = { ...visorNode.faces, front: { ...visorNode.faces.front, rotation } };
  const nodes: typeof open.scene.nodes = {
    ...open.scene.nodes,
    [visorNode.id]: { ...visorNode, faces },
  };
  assert.equal(gate({ ...open, scene: { ...open.scene, nodes } }).passed, rotation === 180);
}
const cover = visor(`
  rect top { x = 0.5px; y = 0px; width = 5.5px; height = 0.5px; }
  rect rest { x = 0px; y = 0.5px; width = 6px; height = 5.5px; }
`);
const shield = Object.values(open.textures).find((t) => t.raster?.alphaMasks?.length)!;
const closed = {
  ...shield,
  raster: {
    ...shield.raster!,
    alphaMasks: shield.raster!.alphaMasks!.map((m) => ({
      ...m,
      bits: '0' + '1'.repeat(m.width * m.height - 1),
    })),
  },
};
assert.equal(gate({ ...open, textures: { ...open.textures, [shield.id]: closed } }).passed, false);
rejected(cover);

const portrait = source
  .replace('role = root', 'role = head')
  .replace(
    /cube beta .*}/,
    'cube skull { origin = (-6u,0u,-2u); size = (12u,12u,6u); surface = paint.bead; }',
  )
  .replace('(-3u,0u,-3u); size = (6u,6u,6u)', '(-3u,3u,-3u); size = (6u,6u,1u)');
const broad = portrait.replace('width = 3px; height = 4px;', 'width = 4px; height = 4px;');
const panel = accepted(broad);
accepted(
  broad
    .replace(/cube skull .*}/, '')
    .replace(/chart bead box .*/g, '')
    .replace('(-3u,3u,-3u); size = (6u,6u,1u)', '(-6u,0u,-3u); size = (12u,12u,6u)')
    .replace('at = (2px,4px)', 'at = (8px,10px)'),
);
const ornament = portrait
  .replace('(-3u,3u,-3u); size = (6u,6u,1u)', '(-1u,12u,-3u); size = (2u,2u,1u)')
  .replace('size = (8px,4px)', 'size = (4px,4px)')
  .replace('width = 3px;', 'width = 2px;')
  .replace('at = (2px,4px)', 'at = (0px,0px)');
rejected(ornament);

rejected(ornament.replace('12u,-3u)', '5u,-3u)'));
rejected(broad.replace('3u,3u,-3u)', '3u,12u,-3u)'));

const small = accepted(
  ornament
    .replace('12u,-3u)', '3u,-3u)')
    .replace('(-6u,0u,-2u); size = (12u,12u,6u)', '(-4u,0u,-2u); size = (8u,8u,6u)'),
);

for (const [sample, bounds] of [
  [small, { from: [-1, 12, -3], to: [1, 14, -2] }],
  [small, { from: [-1, 5, -3], to: [1, 7, -2] }],
  [panel, { from: [-3, 12, -3], to: [3, 18, -2] }],
] as const) {
  const receiver = sample.scene.nodes['c/a/alpha'];
  assert.ok(receiver?.kind === 'cube' && receiver.geometryMode === 'axis-box');
  const skull = sample.scene.nodes['c/a/skull'];
  assert.ok(skull?.kind === 'cube' && skull.geometryMode === 'axis-box');
  const nodes = {
    ...sample.scene.nodes,
    [receiver.id]: { ...receiver, bounds },
    [skull.id]: { ...skull, bounds: { from: [-6, 0, -2], to: [6, 12, 4] } as const },
  };
  assert.equal(gate({ ...sample, scene: { ...sample.scene, nodes } }).passed, false);
}

// Probe individual north-face rays against a 4x4 chart with one asymmetric hole.
const probe = (
  blocker: CubeNode | PlaneNode | WedgeNode | CylinderNode,
  hole: number | 'clear' | 'solid',
) => {
  const nodes = { ...model.scene.nodes, [blocker.id]: blocker };
  const scene = { ...model.scene, nodes };
  const geometry = analyzeSceneGeometry(scene, model.textures);
  const box = geometry.obbs.find((o) => o.nodeId === head.id)!;
  const binding = geometry.enabledFaces.find(
    (f) => f.nodeId === head.id && f.direction === 'north',
  )!;
  const bytes = new Uint8Array(64).fill(hole === 'clear' ? 0 : 255);
  if (typeof hole === 'number') bytes[hole * 4 + 3] = 0;
  const raster = { width: 4, height: 4, rgba: sealCanonicalRgba(bytes) };
  return visibleTexel(box, binding, { ...model, scene }, geometry, () => raster)!.visible;
};
const chart = { enabled: true, textureId: texture.id, uv: [0, 0, 4, 4] as const };
const base = {
  id: 'c/a/beta',
  name: 'obstacle',
  parentId: head.parentId,
  visible: true,
  transform: IDENTITY_TRANSFORM,
};
// At world (2.25,3.75), the front spans right to left and the back spans left to right.
for (const [side, rotation, x, y] of [
  ['front', 90, 1, 3],
  ['back', 90, 2, 3],
  ['front', 270, 2, 0],
  ['back', 270, 1, 0],
] as const) {
  for (const orientation of ['normal', 'mirror-u', 'mirror-v'] as const) {
    const sign = side === 'front' ? -1 : 1;
    const face = { ...chart, rotation };
    const blocker: PlaneNode = {
      ...visorNode,
      ...base,
      sidedness: 'double',
      transform: { ...IDENTITY_TRANSFORM, position: [-3 * sign, 0, -5] },
      basis: { uAxis: [sign, 0, 0], vAxis: [0, 1, 0], normal: [0, 0, sign], orientation },
      faces: { front: face, back: face },
    };
    const hole =
      (orientation === 'mirror-u' ? 3 - x : x) + 4 * (orientation === 'mirror-v' ? 3 - y : y);
    assert.notEqual(
      probe(blocker, hole)(0.125, 0.375),
      undefined,
      [side, rotation, orientation].join(' '),
    );
    assert.equal(probe(blocker, 15 - hole)(0.125, 0.375), undefined);
  }
}
const faces = { north: chart, south: chart, up: chart, down: chart, east: chart, west: chart };
const wedge: WedgeNode = {
  ...base,
  kind: 'wedge',
  faces,
  slope: 'east',
  inflate: 0,
  mirror: false,
  bounds: { from: [-3, 0, -6], to: [3, 6, -4] },
};
const cylinder: CylinderNode = {
  ...base,
  kind: 'cylinder',
  faces,
  axis: 'z',
  origin: [0, 3, -6],
  height: 2,
  radius: 3,
  radiusTop: 3,
  sides: 8,
};
for (const blocker of [wedge, cylinder]) {
  const visible = probe(blocker, 'solid');
  assert.equal(visible(0.625, 0.625), undefined);
  assert.notEqual(visible(0.125, 0.125), undefined, 'empty corner inside the bounding box');
  assert.notEqual(probe(blocker, 'clear')(0.625, 0.625), undefined);
}

// The two 2u-wide masks share a local height and sit 2u either side of the skull center.
for (const [x, mirror, offset] of [
  [0, '', 2],
  [4, '', -2],
  [0, 'mirror = x;', 0],
] as const) {
  const face = accepted(
    source
      .replace('role = root', 'role = head')
      .replaceAll('material = opaque;', 'material = cutout;')
      .replace('background_alpha = 255', 'background_alpha = 0')
      .replace('size = (8px,4px)', 'size = (12px,4px)')
      .replace(/face north { stamp marks .*} }/, '}')
      .replace('chart bead box { coverage = opaque;', 'chart eyes flat { coverage = binary;')
      .replace(
        'chart bead box { fill = dark; }',
        `chart eyes flat {
        mask { rect iris { x = ${x}px; y = 2px; width = 2px; height = 2px; ${mirror} } }
        fill = dark; stamp marks { at = (0px,4px); }
      }`,
      )
      .replace(
        /cube beta .*}/,
        `expression_slot eyes {
        origin = (3u,0u,-3u); size = (6u,6u);
        u_axis = (-1u,0u,0u); v_axis = (0u,1u,0u); neutral = paint.eyes;
      }`,
      ),
  );
  const bone = face.scene.nodes[face.faceRig!.heads[0]!];
  assert.ok(bone?.kind === 'bone');
  for (const roll of [55, -55]) {
    const rotation = [0, 0, roll] as const;
    const nodes: typeof model.scene.nodes = {
      ...face.scene.nodes,
      [bone.id]: { ...bone, transform: { ...bone.transform, rotation } },
    };
    const rolled: typeof model = { ...face, scene: { ...face.scene, nodes } };
    const angle = (roll * Math.PI) / 180;
    const skullHeight = 6 * (Math.abs(Math.sin(angle)) + Math.cos(angle));
    const ratio = 0.5 + (offset * Math.sin(angle)) / skullHeight;
    assert.equal(
      gate(rolled).passed,
      ratio >= 0.3 && ratio <= 0.68,
      JSON.stringify({ roll, offset, ratio }),
    );
  }
}

// The central ray travels north. A Y turn swaps the intersected pair of faces.
const off = { ...chart, enabled: false };
const roof = { north: off, south: off, east: off, west: off, down: off, up: chart };
for (const angle of [0, 90, 180, 270]) {
  const cube: CubeNode = {
    ...base,
    kind: 'cube',
    geometryMode: 'axis-box',
    inflate: 0,
    mirror: false,
    boxUv: false,
    bounds: { from: [-2, -2, -2], to: [2, 2, 2] },
    transform: { ...IDENTITY_TRANSFORM, position: [0, 3, -7], rotation: [0, angle, 0] },
    faces: roof,
  };
  const clear = (node: CubeNode) => probe(node, 'solid')(0.5, 0.5) !== undefined;
  assert.ok(clear(cube));
  assert.ok(!clear({ ...cube, faces }));
  for (const side of ['north', 'south', 'east', 'west'] as const) {
    const intersects =
      angle % 180 === 0 ? side === 'north' || side === 'south' : side === 'east' || side === 'west';
    const partial: CubeNode = { ...cube, faces: { ...roof, [side]: chart } };
    assert.equal(clear(partial), !intersects, `${angle} ${side}`);
    assert.notEqual(probe(partial, 'clear')(0.5, 0.5), undefined);
  }
}
