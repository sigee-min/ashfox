import './filltone';
import assert from 'node:assert/strict';

import * as sample from '../../../src/animation/layerSample';
import { lowerAssetRigAndMotions } from '../../../src/compiler/program/asset/canonicalRig';
import { compileAssetWorkspaceEntry } from '../../../src/compiler/program/asset/compile';
import { buildAssetHir } from '../../../src/compiler/program/asset/hir';
import { checkAssetHygiene } from '../../../src/compiler/program/asset/hygiene';
import * as plan from '../../../src/compiler/program/asset/instantiate';
import { INSTANTIATION_LIMITS } from '../../../src/compiler/program/asset/instantiatePlan';
import { parseAssetSource } from '../../../src/project/program/asset/parse';
import type { WorkspaceCompilationFile } from '../../../src/project/workspace/closure';
import { resolveWorkspaceEntryCompilation } from '../../../src/project/workspace/graph';
import { observe } from '../../audit/namecapture';
import { workspaceFixture } from '../../project/workspace/fixtures';
import { compileFiles, diagnosticCodes, minRig } from '../../support/hygiene';
import { IDENTITY_FRAME } from './fixture';
import {
  compileWorkspace,
  rig as fixtureRig,
  root as fixtureRoot,
  workspaceFor,
} from './parserfixture';

const surfaceModule = `ashfox 1
module mat {
  export resource S : surface_contract { chart body { layout = box; coverage = opaque; } material = opaque; }
  export surface Clean: S {
    material = opaque;
    texture atlas {
      atlas = (32px, 32px); density = 1; background = base; background_alpha = 255;
      palette { base = (#556677, #778899, #99aabb); trim = (#445566, #778899, #aabbcc); }
      chart body { layout = box; fill = base; grain = none; pattern border { paint = trim; width = 1px; edges = all; } }
      tone painterly;
    }
  }
}`;

const rigModule = `ashfox 1
module rigmod {
  export resource R : rig_contract { handedness = right; ${IDENTITY_FRAME} joint root { parent = none; role = root; ${IDENTITY_FRAME} channels = rotation; mirror = none; } }
  export skeleton Skel : R { bind root { parent_origin = (0u, 0u, 0u); ${IDENTITY_FRAME} } }
}`;

const bodyModule = `ashfox 1
module geom {
  import "./mat.ashfox" as mat; import "./rigmod.ashfox" as rigmod;
  export component BoxPart {
    requires rig skel: rigmod.R; requires surface skin: mat.S; bind bone root to skel.root;
    geometry { bone root { cube main { at = (-2u, 0u, -2u); size = (4u, 4u, 4u); surface = skin.body; } } }
  }
}`;

const validMain = `ashfox 1
model prop_ok {
  import "./mat.ashfox" as mat;
${minRig}
  component LocalBox {
    requires rig skel: R; requires surface skin: mat.S; bind bone root to skel.root;
    geometry { bone root { cube main { at = (-2u, 0u, -2u); size = (4u, 4u, 4u); surface = skin.body; } } }
  }
  settings { density = 16; forward = north; profile = prop; } skeleton = Skel; use box : LocalBox { skel = R; skin = mat.Clean; }
}`;

const unusedStampSource = `ashfox 1
model stamp_bad {
${minRig}
  resource S : surface_contract { chart c { layout = box; coverage = opaque; } material = opaque; }
  surface Stone: S {
    material = opaque;
    texture atlas {
      atlas = (64px, 64px); density = 1; background = base; background_alpha = 255;
      palette { base = (#444444, #666666, #888888); hi = (#555555, #888888, #bbbbbb); }
      stamp unused_mark { size = (1px, 1px); dot hi { at = (0px, 0px); fill = hi; } }
      chart c { layout = box; fill = base; grain = none; pattern border { paint = hi; width = 1px; edges = all; } }
      tone painterly;
    }
  }
  component Body { requires rig skel: R; requires surface skin: S; bind bone root to skel.root; geometry { bone root { cube c { at = (-2u, 0u, -2u); size = (4u, 4u, 4u); surface = skin.c; } } } }
  settings { density = 16; forward = north; profile = block; } skeleton = Skel; use body : Body { skel = R; skin = Stone; }
}`;

const modularOk = compileFiles('main.ashfox', [
  { path: 'mat.ashfox', source: surfaceModule },
  { path: 'main.ashfox', source: validMain },
]);
assert.equal(modularOk.ok, true, modularOk.ok ? '' : JSON.stringify(modularOk.diagnostics));

// Model name collision & unused declaration/import/stamp hygiene.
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
assert.ok(resolved.ok);
const { closure } = resolved.value;
const hir = buildAssetHir(closure);
assert.ok(hir.ok);
for (const designs of [
  'design prop_ok { size: unit = 1u; }',
  'design Base { size: unit = 1u; }\n  design prop_ok { size: unit = Base.size; }',
]) {
  const source = validMain.replace('  settings {', `  ${designs}\n  settings {`);
  const { unit } = parseAssetSource(source, closure.root.identity.path);
  assert.ok(unit);
  const root = { ...closure.root, source, unit };
  const files = closure.files.map((f) => (f.identity.key === root.identity.key ? root : f));
  assert.deepEqual(
    checkAssetHygiene({ ...closure, root, files }, hir.hir).map((d) => [d.code, d.span]),
    unit.declarations
      .filter((d) => d.kind === 'design')
      .map((d) => ['asset.unused-declaration', d.span]),
  );
}

for (const [files, code] of [
  [
    [
      { path: 'mat.ashfox', source: surfaceModule },
      { path: 'rigmod.ashfox', source: rigModule },
      { path: 'extra.ashfox', source: bodyModule },
      {
        path: 'main.ashfox',
        source: validMain.replace(
          'import "./mat.ashfox" as mat;',
          'import "./mat.ashfox" as mat;\n  import "./extra.ashfox" as extra;',
        ),
      },
    ],
    'asset.unused-import',
  ],
  [
    [
      { path: 'mat.ashfox', source: surfaceModule },
      {
        path: 'main.ashfox',
        source: validMain.replace(
          'component LocalBox {',
          'resource UnusedContract : surface_contract { chart x { layout = box; coverage = opaque; } material = opaque; }\n  component LocalBox {',
        ),
      },
    ],
    'asset.unused-declaration',
  ],
  [[{ path: 'main.ashfox', source: unusedStampSource }], 'asset.texture.unused-stamp'],
] as const) {
  assert.ok(diagnosticCodes(compileFiles('main.ashfox', [...files])).includes(code));
}

const importedDesign = (checked: boolean) =>
  compileFiles('main.ashfox', [
    {
      path: 'main.ashfox',
      source: validMain.replace(
        '  settings {',
        `import "./sizes.ashfox" as sizes; design Local { size: unit = sizes.Base.size; ${checked ? 'check positive = Local.size > 0u;' : ''} }\n  settings {`,
      ),
    },
    { path: 'mat.ashfox', source: surfaceModule },
    {
      path: 'sizes.ashfox',
      source:
        'ashfox 1\nmodule sizes { design Hidden { size: unit = 1u; } export design Base { size: unit = Hidden.size; } }',
    },
  ]);
assert.ok(importedDesign(true).ok);
assert.deepEqual(
  diagnosticCodes(importedDesign(false)).filter((c) => c.startsWith('asset.unused-')),
  ['asset.unused-declaration', 'asset.unused-declaration'],
);

// Linear reference-work complexity on large design modules.
const checkReferenceWork = (count: number) => {
  const path = 'designs.ashfox';
  const designs = Array.from(
    { length: count },
    (_, i) => `design D${i} { check positive = Base.size > 0u; }`,
  );
  const source = `ashfox 1\nmodule designs {\n  ${designs.join('\n')}\n  design Base { size: unit = 1u; }\n  design Dead { size: unit = 2u; }\n}`;
  const { unit, diagnostics } = parseAssetSource(source, path);
  assert.deepEqual(diagnostics, []);
  assert.ok(unit?.kind === 'module');
  let [reads, walks] = [0, 0];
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
  const errors = checkAssetHygiene(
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

// Pose curve hygiene (unused declaration & unused import on direct and layered pose keys).
{
  const checkPose = (layered: boolean, curve: string) => {
    const keys = `at 0s pose kestrel ${curve}; at 1s pose kestrel step;`;
    const source = fixtureRig
      .replace(
        'module rig {',
        'module rig {\n      import "./glide.ashfox" as glide;\n      design Drift { bend: ratio = 0.2; }',
      )
      .replace(
        '    track chest.rotation',
        `\n    pose kestrel { root.rotation = (0deg, 0deg, 2deg); }\n    ${layered ? `layer wind : additive { ${keys} }` : keys}\n    track chest.rotation`,
      );
    const ws = workspaceFor(fixtureRoot, { rig: source }, [
      {
        path: 'dragon/glide.ashfox',
        source: 'ashfox 1\nmodule glide { export design Sweep { rise: ratio = 0.8; } }',
      },
    ]);
    const res = resolveWorkspaceEntryCompilation(ws, { packageName: 'dragon', entryName: 'boss' });
    assert.ok(res.ok);
    const h = buildAssetHir(res.value.closure);
    assert.ok(h.ok);
    return checkAssetHygiene(res.value.closure, h.hir).map((d) => d.code);
  };
  for (const layered of [false, true]) {
    assert.deepEqual(checkPose(layered, 'cubic(Drift.bend, 0, 1, glide.Sweep.rise)'), []);
    assert.deepEqual(checkPose(layered, 'cubic(0.2, 0, 1, glide.Sweep.rise)'), [
      'asset.unused-declaration',
    ]);
    assert.deepEqual(checkPose(layered, 'cubic(Drift.bend, 0, 1, 0.8)'), ['asset.unused-import']);
  }
}

// Pose key instantiation budget and zero-sampler-allocation fail-closed check.
{
  const source = fixtureRig.replace(
    'track chest.rotation',
    `pose wide { root.rotation = (0deg, 5deg, 0deg); chest.rotation = (0deg, 0deg, 10deg); }
    pose single { root.rotation = (0deg, 0deg, 0deg); }
    pose unused { chest.rotation = (0deg, 0deg, 0deg); }
    at 0s pose wide smooth;
    layer accent { mode = additive; weight = 0.5; at 0s pose wide smooth; at 1s pose single smooth; }
    track chest.rotation`,
  );
  const compiled = compileWorkspace(fixtureRoot, { rig: source });
  assert.ok(compiled.ok);
  const { hir: h } = compiled;
  const motion = Object.values(h.motions)[0]!;
  const layer = motion.layers[0]!;
  const [wide, single] = layer.poseKeys;
  const limit = INSTANTIATION_LIMITS.motionKeys;
  const repeated = Array.from({ length: (limit - 4) / 2 }, () => wide!);
  const fixture = (poseKeys: typeof layer.poseKeys) => ({
    ...h,
    motions: { [motion.symbol.key]: { ...motion, layers: [{ ...layer, poseKeys }] } },
  });
  const small = plan.instantiateAsset(h);
  assert.ok(small.ok && small.ir.budget.used.motionKeys === 7);
  const exact = plan.instantiateAsset(fixture(repeated));
  assert.ok(exact.ok && exact.ir.budget.used.motionKeys === limit);
  const excessive = fixture([...repeated, single!]);
  const rejected = plan.instantiateAsset(excessive);
  assert.ok(!rejected.ok && rejected.diagnostics[0]?.code === 'asset.instantiation-limit');
  assert.match(rejected.diagnostics[0]!.message, /motionKeys/);
  assert.equal(rejected.diagnostics[0]?.path, 'dragon/rig.ashfox');
  assert.deepEqual(rejected.diagnostics[0]?.span, single!.span);
  let allocations = 0;
  const observeSamplers = <T>(run: () => T) =>
    observe(
      sample,
      'preparePoseChannels',
      (orig) =>
        (...args) => {
          allocations++;
          return orig(...args);
        },
      run,
    );
  assert.ok(observeSamplers(() => lowerAssetRigAndMotions(small.ir)).ok && allocations > 0);
  allocations = 0;
  const result = observeSamplers(() =>
    observe(
      plan,
      'instantiateAsset',
      (orig) => () => orig(excessive),
      () =>
        compileAssetWorkspaceEntry(workspaceFor(fixtureRoot, { rig: source }), {
          packageName: 'dragon',
          entryName: 'boss',
        }),
    ),
  );
  assert.ok(!result.ok && result.diagnostics[0]?.code === 'asset.instantiation-limit');
  assert.equal(allocations, 0);
}
