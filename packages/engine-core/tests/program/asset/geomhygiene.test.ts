import assert from 'node:assert/strict';

import { compileFiles, diagnosticCodes, minRig } from '../../support/hygiene';

const creatureCubeLines = (count: number): string =>
  Array.from(
    { length: count },
    (_, i) =>
      `        cube p${i} { origin = (-2u, ${i}u, -2u); size = (4u, 1u, 4u); surface = skin.c; }`,
  ).join('\n');

const monolithicCreatureMain = `ashfox 1
model big_creature {
${minRig}
  resource S : surface_contract { chart c { layout = box; coverage = opaque; } material = opaque; }
  surface Coat: S {
    material = opaque;
    texture atlas {
      atlas = (128px, 128px);
      density = 1;
      background = base;
      background_alpha = 255;
      palette { base = (#663311, #885533, #aa7755); hi = (#b29778, #e2c199, #f1e0cc); }
      chart c { layout = box; fill = base; grain = none; pattern border { paint = hi; width = 1px; edges = all; } }
      tone painterly;
    }
  }
  component Body {
    requires rig skel: R;
    requires surface skin: S;
    bind bone root to skel.root;
    geometry {
      bone root {
${creatureCubeLines(20)}
      }
    }
  }
  settings { density = 16; forward = north; profile = creature; }
    skeleton = Skel;
    use body : Body { skel = R; skin = Coat; }
}`;

const monolithicRes = compileFiles('main.ashfox', [
  { path: 'main.ashfox', source: monolithicCreatureMain },
]);
assert.ok(diagnosticCodes(monolithicRes).includes('asset.monolithic-entry'));

const hosts = {
  cube: 'size = (4u, 1u, 4u); face north { enabled = true; }',
  plane: 'size = (4u, 1u); u_axis = (1u,0u,0u); v_axis = (0u,1u,0u);',
  taper: 'size = (4u, 1u, 4u); top_scale = (0.5, 0.5); axis = y;',
  wedge: 'size = (4u, 1u, 4u); slope = north;',
  cylinder: 'radius = 2u; height = 1u; axis = y;',
};
const geometryResult = (geometry: string) =>
  compileFiles('main.ashfox', [
    {
      path: 'main.ashfox',
      source: monolithicCreatureMain
        .replace(creatureCubeLines(20), geometry)
        .replace(
          'chart c { layout = box; coverage',
          'chart eye { layout = flat; coverage = opaque; } chart c { layout = box; coverage',
        )
        .replace(
          'chart c { layout = box; fill',
          'chart eye { layout = flat; fill = base; pattern border { paint = hi; width = 1px; edges = sides; } } chart c { layout = box; fill',
        )
        .replace('  component Body', '  design D { width: unit = 4u; }\n  component Body'),
    },
  ]);
const slot = (extra: string) =>
  `expression_slot eyes { size = (D.width, 1u); neutral = skin.eye; ${extra} }`;
const mixed = Object.entries(hosts)
  .map(([host, fields]) => {
    const block = `${host} shape_${host} { origin = (${host === 'cube' ? 6 : 14}u, 0u, 0u); ${fields}`;
    for (const bindings of ['', 'surface = skin.c; surface = skin.c;']) {
      const result = geometryResult(`${block} ${bindings} }`);
      assert.equal(result.ok, false);
      assert.ok(
        result.diagnostics.some(
          (d) =>
            d.code === 'asset.surface-chart-binding' &&
            d.message.includes(host) &&
            d.message.includes('exactly one'),
        ),
        JSON.stringify(result.diagnostics),
      );
    }
    return `${block} surface = skin.${host === 'plane' ? 'eye' : 'c'}; }`;
  })
  .join('\n');
const nested = `bone limb { locator tip {} ${mixed} ${slot('placement = front; origin = (10u,0u,0u); u_axis = (-1u,0u,0u); v_axis = (0u,1u,0u);')} }`;
for (const count of [19, 20]) {
  const result = geometryResult(nested + creatureCubeLines(count - 5));
  const diagnostics = result.ok ? [] : result.diagnostics;
  if (count === 19) assert.ok(result.ok, JSON.stringify(diagnostics));
  assert.equal(
    diagnostics.some(
      (d) => d.code === 'asset.monolithic-entry' && d.message.includes(`${count} primitives`),
    ),
    count === 20,
    JSON.stringify(diagnostics),
  );
  assert.ok(
    !diagnostics.some(
      (d) =>
        d.code === 'asset.surface-chart-binding' || d.code === 'asset.invalid-geometry-property',
    ),
    JSON.stringify(diagnostics),
  );
}
for (const field of [
  'placement = sideways;',
  'axis = skin.c;',
  'slope = skin.c;',
  'mirror_x = skin.c;',
]) {
  const result = geometryResult(slot(field));
  assert.equal(result.ok, false);
  assert.ok(
    result.diagnostics.some(
      (d) =>
        d.code === 'asset.invalid-geometry-property' && d.message.includes(field.split(' ')[0]!),
    ),
    JSON.stringify(result.diagnostics),
  );
}

for (const [body, detail] of [
  ['size = (2u, 2u); placement = front;', 'requires at least one variant'],
  ['size = (2u, 2u); neutral = skin.eye; surface = skin.c;', 'expression_slot cannot own'],
  ['size = (2u, 2u); neutral = D.width;', 'unknown surface chart "D.width"'],
] as const) {
  const result = geometryResult(`expression_slot eyes { ${body} }`);
  assert.equal(result.ok, false);
  assert.ok(
    result.diagnostics.some((d) => d.message.includes(detail)),
    JSON.stringify(result.diagnostics),
  );
}

const longProp = monolithicCreatureMain.replace('profile = creature', 'profile = prop');
const propLines = longProp.split('\n').filter((line) => line.trim()).length;
const atLineLimit = `${longProp}\r\n${'// padding\r\n \t\r\n'.repeat(220 - propLines)}`;
const propAtLineLimit = compileFiles('main.ashfox', [{ path: 'main.ashfox', source: atLineLimit }]);
assert.ok(
  propAtLineLimit.ok,
  propAtLineLimit.ok ? undefined : JSON.stringify(propAtLineLimit.diagnostics),
);
const propOverLineLimit = compileFiles('main.ashfox', [
  { path: 'main.ashfox', source: `${atLineLimit}// one more` },
]);
assert.ok(diagnosticCodes(propOverLineLimit).includes('asset.monolithic-entry'));
assert.equal(propOverLineLimit.ok, false);
assert.ok(propOverLineLimit.diagnostics.some((d) => d.message.includes('221 non-empty lines')));

const unseen = geometryResult(
  creatureCubeLines(1) +
    slot(
      'aurora = skin.eye; placement = front; origin = (2u,0u,-2u); u_axis = (-1u,0u,0u); v_axis = (0u,1u,0u);',
    ),
);
assert.ok(unseen.ok, unseen.ok ? '' : JSON.stringify(unseen.diagnostics));

console.log('geomhygiene ok');
