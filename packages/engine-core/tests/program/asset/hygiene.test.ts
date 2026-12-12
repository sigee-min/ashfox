import assert from 'node:assert/strict';

import { buildAssetHir } from '../../../src/compiler/program/asset/hir';
import { resolveWorkspaceEntryCompilation } from '../../../src/project/workspace/graph';
import { workspaceFixture } from '../../project/workspace/fixtures';
import { checkAssetHygiene } from '../../../src/compiler/program/asset/hygiene';
import { parseAssetSource } from '../../../src/project/program/asset/parse';
import type { WorkspaceCompilationFile } from '../../../src/project/workspace/closure';
import { compileDirectoryWorkspace } from '../../support/camera';

const compileFiles = (entry: string, files: readonly { path: string; source: string }[]) => {
  const entryFile = files.find((f) => f.path === entry);
  const entryMatch = entryFile?.source.match(/\bmodel\s+(\S+)/u);
  const entryName = entryMatch?.[1] ?? 'hygiene';
  const cfg = JSON.stringify({
    format: 'ashfox-workspace',
    version: 2,
    name: 'hygiene',
    packages: [
      {
        name: 'hygiene',
        root: 'assets/models',
        manifest: {
          format: 'ashfox-package',
          version: 1,
          dependencies: [],
          entries: [{ name: entryName, path: entry }],
          modules: files
            .filter((f) => f.path !== entry)
            .map((f) => ({
              path: f.path,
              subpath: `./${f.path.replace(/\.ashfox$/u, '')}`,
            })),
        },
      },
    ],
    include: ['assets/**/*.ashfox'],
    ignore: [],
    build: { directory: 'dist/build' },
    exports: [],
  });
  return compileDirectoryWorkspace(
    cfg,
    files.map((f) => ({ path: `assets/models/${f.path}`, source: f.source })),
  );
};

const diagnosticCodes = (result: ReturnType<typeof compileFiles>): string[] => {
  if (result.ok) return [];
  const codes: string[] = [];
  for (const d of result.diagnostics) {
    codes.push(d.code);
    if (!d.message.startsWith('[')) continue;
    try {
      const parsed = JSON.parse(d.message) as Array<{ code?: string }>;
      for (const inner of parsed) {
        if (inner.code) codes.push(inner.code);
      }
    } catch {
      // ignore non-json message
    }
  }
  return codes;
};

const minRig = `  rig contract R {
    handedness = right;
    frame { x = (1, 0, 0); y = (0, 1, 0); z = (0, 0, 1); }
    joint root { parent = none; role = root; frame { x = (1, 0, 0); y = (0, 1, 0); z = (0, 0, 1); } channels = rotation; mirror = none; }
  }
  skeleton Skel implements R {
    bind root { parent_origin = (0u, 0u, 0u); frame { x = (1, 0, 0); y = (0, 1, 0); z = (0, 0, 1); } }
  }`;

const surfaceModule = `ashfox 1
module mat {
  export surface contract S { chart body box { coverage = opaque; } material = opaque; }
  export surface Clean: S {
    material = opaque;
    texture atlas {
      atlas = (32px, 32px);
      density = 1;
      background = base;
      background_alpha = 255;
      palette { base = (#556677, #778899, #99aabb); trim = (#445566, #778899, #aabbcc); }
      chart body box {
        fill = base;
        grain = none;
        pattern border { paint = trim; width = 1px; edges = all; }
      }
      tone painterly;
    }
  }
}`;

const rigModule = `ashfox 1
module rigmod {
  export rig contract R {
    handedness = right;
    frame { x = (1, 0, 0); y = (0, 1, 0); z = (0, 0, 1); }
    joint root { parent = none; role = root; frame { x = (1, 0, 0); y = (0, 1, 0); z = (0, 0, 1); } channels = rotation; mirror = none; }
  }
  export skeleton Skel implements R {
    bind root { parent_origin = (0u, 0u, 0u); frame { x = (1, 0, 0); y = (0, 1, 0); z = (0, 0, 1); } }
  }
}`;

const bodyModule = `ashfox 1
module geom {
  import "./mat.ashfox" as mat;
  import "./rigmod.ashfox" as rigmod;
  export component BoxPart {
    requires rig skel: rigmod.R;
    requires surface skin: mat.S;
    bind bone root to skel.root;
    geometry {
      bone root {
        cube main { origin = (-2u, 0u, -2u); size = (4u, 4u, 4u); surface = skin.body; }
      }
    }
  }
}`;

const validMain = `ashfox 1
model prop_ok {
  import "./mat.ashfox" as mat;
${minRig}
  component LocalBox {
    requires rig skel: R;
    requires surface skin: mat.S;
    bind bone root to skel.root;
    geometry {
      bone root {
        cube main { origin = (-2u, 0u, -2u); size = (4u, 4u, 4u); surface = skin.body; }
      }
    }
  }
  settings { density = 16; forward = north; profile = prop; }
    skeleton = Skel;
    use LocalBox as box { skel = R; skin = mat.Clean; }
}`;

const unusedImportMain = validMain.replace(
  '  import "./mat.ashfox" as mat;',
  '  import "./mat.ashfox" as mat;\n  import "./extra.ashfox" as extra;',
);

const unusedDeclMain = validMain.replace(
  '  component LocalBox {',
  `  surface contract UnusedContract { chart x box { coverage = opaque; } material = opaque; }\n  component LocalBox {`,
);

const unusedStampSource = `ashfox 1
model stamp_bad {
${minRig}
  surface contract S { chart c box { coverage = opaque; } material = opaque; }
  surface Stone: S {
    material = opaque;
    texture atlas {
      atlas = (64px, 64px);
      density = 1;
      background = base;
      background_alpha = 255;
      palette { base = (#444444, #666666, #888888); hi = (#555555, #888888, #bbbbbb); }
      stamp unused_mark { size = (1px, 1px); dot hi { at = (0px, 0px); fill = hi; } }
      chart c box {
        fill = base;
        grain = none;
        pattern border { paint = hi; width = 1px; edges = all; }
      }
      tone painterly;
    }
  }
  component Body {
    requires rig skel: R;
    requires surface skin: S;
    bind bone root to skel.root;
    geometry { bone root { cube c { origin = (-2u, 0u, -2u); size = (4u, 4u, 4u); surface = skin.c; } } }
  }
  settings { density = 16; forward = north; profile = block; }
    skeleton = Skel;
    use Body as body { skel = R; skin = Stone; }
}`;

const creatureCubeLines = (count: number): string =>
  Array.from(
    { length: count },
    (_, i) =>
      `        cube p${i} { origin = (-2u, ${i}u, -2u); size = (4u, 1u, 4u); surface = skin.c; }`,
  ).join('\n');

const monolithicCreatureMain = `ashfox 1
model big_creature {
${minRig}
  surface contract S { chart c box { coverage = opaque; } material = opaque; }
  surface Coat: S {
    material = opaque;
    texture atlas {
      atlas = (128px, 128px);
      density = 1;
      background = base;
      background_alpha = 255;
      palette { base = (#663311, #885533, #aa7755); hi = (#774422, #aa7744, #ddaa77); }
      chart c box { fill = base; grain = none; pattern border { paint = hi; width = 1px; edges = all; } }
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
    use Body as body { skel = R; skin = Coat; }
}`;

const mixedModule = `ashfox 1
module mixed {
  export rig contract R {
    handedness = right;
    frame { x = (1, 0, 0); y = (0, 1, 0); z = (0, 0, 1); }
    joint root { parent = none; role = root; frame { x = (1, 0, 0); y = (0, 1, 0); z = (0, 0, 1); } channels = rotation; mirror = none; }
  }
  export skeleton Skel implements R {
    bind root { parent_origin = (0u, 0u, 0u); frame { x = (1, 0, 0); y = (0, 1, 0); z = (0, 0, 1); } }
  }
  export surface contract S { chart c box { coverage = opaque; } material = opaque; }
  export surface Mat: S {
    material = opaque;
    texture atlas {
      atlas = (32px, 32px);
      density = 1;
      background = base;
      background_alpha = 255;
      palette { base = (#555555, #777777, #999999); }
      chart c box { fill = base; grain = none; }
      tone painterly;
    }
  }
  export component Part {
    requires rig skel: R;
    requires surface skin: S;
    bind bone root to skel.root;
    geometry { bone root { cube c { origin = (-2u, 0u, -2u); size = (4u, 4u, 4u); surface = skin.c; } } }
  }
}`;

const mixedEntry = `ashfox 1
model uses_mixed {
  import "./mixed.ashfox" as m;
  settings { density = 16; forward = north; profile = prop; }
    skeleton = m.Skel;
    use m.Part as p { skel = m.R; skin = m.Mat; }
}`;

const modularOk = compileFiles('main.ashfox', [
  { path: 'mat.ashfox', source: surfaceModule },
  { path: 'main.ashfox', source: validMain },
]);
assert.equal(
  modularOk.ok,
  true,
  `valid modular workspace failed: ${modularOk.ok ? '' : JSON.stringify(modularOk.diagnostics)}`,
);

// Duplicate symbols fail HIR construction, so exercise hygiene with the valid assembly's HIR.
const workspace = workspaceFixture(
  [
    { path: 'dragon/main.ashfox', source: validMain },
    { path: 'dragon/mat.ashfox', source: surfaceModule },
  ],
  {
    entries: [{ name: 'prop_ok', path: 'main.ashfox' }],
    modules: [{ subpath: './mat', path: 'mat.ashfox' }],
  },
);
const resolved = resolveWorkspaceEntryCompilation(workspace, {
  packageName: 'dragon',
  entryName: 'prop_ok',
});
assert.ok(resolved.ok, resolved.ok ? undefined : JSON.stringify(resolved.diagnostics));
const { closure } = resolved.value;
const hir = buildAssetHir(closure);
assert.ok(hir.ok);
const checkModelNameCollision = (designs: string) => {
  const source = validMain.replace('  settings {', `  ${designs}\n  settings {`);
  const { unit } = parseAssetSource(source, closure.root.identity.path);
  assert.ok(unit);
  const root = { ...closure.root, source, unit };
  const files = closure.files.map((file) =>
    file.identity.key === root.identity.key ? root : file,
  );
  const errors = checkAssetHygiene({ ...closure, root, files }, hir.hir);
  assert.deepEqual(
    errors.map((d) => [d.code, d.span]),
    unit.declarations
      .filter((d) => d.kind === 'design')
      .map((d) => ['asset.unused-declaration', d.span]),
  );
};
checkModelNameCollision('design prop_ok { size: unit = 1u; }');
checkModelNameCollision(`design Base { size: unit = 1u; }
  design prop_ok { size: unit = Base.size; }`);

const unusedImportRes = compileFiles('main.ashfox', [
  { path: 'mat.ashfox', source: surfaceModule },
  { path: 'rigmod.ashfox', source: rigModule },
  { path: 'extra.ashfox', source: bodyModule },
  { path: 'main.ashfox', source: unusedImportMain },
]);
assert.ok(diagnosticCodes(unusedImportRes).includes('asset.unused-import'));

const unusedDeclRes = compileFiles('main.ashfox', [
  { path: 'mat.ashfox', source: surfaceModule },
  { path: 'main.ashfox', source: unusedDeclMain },
]);
assert.ok(diagnosticCodes(unusedDeclRes).includes('asset.unused-declaration'));

const unusedStampRes = compileFiles('main.ashfox', [
  { path: 'main.ashfox', source: unusedStampSource },
]);
assert.ok(diagnosticCodes(unusedStampRes).includes('asset.texture.unused-stamp'));

const monolithicRes = compileFiles('main.ashfox', [
  { path: 'main.ashfox', source: monolithicCreatureMain },
]);
assert.ok(diagnosticCodes(monolithicRes).includes('asset.monolithic-entry'));

const hosts = {
  cube: 'size = (4u, 1u, 4u); face north { enabled = true; }',
  plane: 'size = (2u, 2u); u_axis = (1u,0u,0u); v_axis = (0u,1u,0u);',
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
          'chart c box { coverage',
          'chart eye flat { coverage = opaque; } chart c box { coverage',
        )
        .replace('chart c box { fill', 'chart eye flat { fill = base; } chart c box { fill')
        .replace('  component Body', '  design D { width: unit = 2u; }\n  component Body'),
    },
  ]);
const slot = (extra: string) =>
  `expression_slot eyes { size = (D.width, 2u); neutral = skin.eye; ${extra} }`;
const mixed = Object.entries(hosts)
  .map(([host, fields]) => {
    const block = `${host} shape_${host} { origin = (0u, 0u, 0u); ${fields}`;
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
const nested = `bone limb { locator tip {} ${mixed} ${slot('placement = front;')} }`;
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

const mixedModuleRes = compileFiles('main.ashfox', [
  { path: 'mixed.ashfox', source: mixedModule },
  { path: 'main.ashfox', source: mixedEntry },
]);
assert.ok(diagnosticCodes(mixedModuleRes).includes('asset.mixed-module-concerns'));

const importedDesign = (checked: boolean) =>
  compileFiles('main.ashfox', [
    {
      path: 'main.ashfox',
      source: validMain.replace(
        '  settings {',
        `
  import "./sizes.ashfox" as sizes;
  design Local {
    size: unit = sizes.Base.size;
    ${checked ? 'check positive = Local.size > 0u;' : ''}
  }
  settings {`,
      ),
    },
    { path: 'mat.ashfox', source: surfaceModule },
    {
      path: 'sizes.ashfox',
      source: `ashfox 1
module sizes {
  design Hidden { size: unit = 1u; }
  export design Base { size: unit = Hidden.size; }
}`,
    },
  ]);
const live = importedDesign(true);
assert.ok(live.ok, live.ok ? undefined : JSON.stringify(live.diagnostics));
const dead = importedDesign(false);
assert.deepEqual(
  diagnosticCodes(dead).filter((code) => code.startsWith('asset.unused-')),
  ['asset.unused-declaration', 'asset.unused-declaration'],
);

const checkDesigns = (root: WorkspaceCompilationFile) => {
  const { path, packageInstanceKey: digest } = root.identity;
  return checkAssetHygiene(
    {
      root,
      files: [root],
      imports: [],
      build: {
        packageName: 'fixture',
        entryName: root.unit.id,
        path,
        closureHash: digest,
        buildKey: digest,
        compilerFingerprint: 'fixture',
      },
    },
    {
      rootPath: path,
      modules: {},
      symbols: {},
      socketContracts: {},
      rigs: {},
      skeletons: {},
      surfaceContracts: {},
      surfaces: {},
      components: {},
      motions: {},
      assets: {},
    },
  );
};

const checkReferenceWork = (count: number) => {
  const path = 'designs.ashfox';
  const designs = Array.from(
    { length: count },
    (_, i) => `design D${i} { check positive = Base.size > 0u; }`,
  );
  const source = `ashfox 1
module designs {
  ${designs.join('\n')}
  design Base { size: unit = 1u; }
  design Dead { size: unit = 2u; }
}`;
  const { unit, diagnostics } = parseAssetSource(source, path);
  assert.deepEqual(diagnostics, []);
  assert.ok(unit?.kind === 'module');
  let reads = 0;
  let walks = 0;
  const declarations = unit.declarations.map((decl) => {
    assert.ok(decl.kind === 'design');
    return {
      ...decl,
      get id() {
        reads++;
        return decl.id;
      },
      get fields() {
        walks++;
        return decl.fields;
      },
    };
  });
  const digest = `sha256:${'0'.repeat(64)}` as const;
  const root: WorkspaceCompilationFile = {
    identity: {
      key: path,
      path,
      unitName: unit.id,
      packageName: 'fixture',
      packageInstanceKey: digest,
    },
    source,
    unit: { ...unit, declarations },
    exportedNames: [],
  };
  const errors = checkDesigns(root);
  assert.deepEqual(
    errors.map((d) => [d.code, d.span]),
    [['asset.unused-declaration', declarations[count + 1]!.span]],
  );
  assert.ok(reads <= 3 * declarations.length, `${reads} name reads for ${count} checks`);
  assert.equal(walks, declarations.length);
};

checkReferenceWork(100);
checkReferenceWork(200);
console.log('hygiene ok');
