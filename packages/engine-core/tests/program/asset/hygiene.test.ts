import './filltone';
import assert from 'node:assert/strict';

import { buildAssetHir } from '../../../src/compiler/program/asset/hir';
import { resolveWorkspaceEntryCompilation } from '../../../src/project/workspace/graph';
import { workspaceFixture } from '../../project/workspace/fixtures';
import { checkAssetHygiene } from '../../../src/compiler/program/asset/hygiene';
import { parseAssetSource } from '../../../src/project/program/asset/parse';
import type { WorkspaceCompilationFile } from '../../../src/project/workspace/closure';
import { compileFiles, diagnosticCodes, minRig } from '../../support/hygiene';

const surfaceModule = `ashfox 1
module mat {
  export resource S : surface_contract { chart body { layout = box; coverage = opaque; } material = opaque; }
  export surface Clean: S {
    material = opaque;
    texture atlas {
      atlas = (32px, 32px);
      density = 1;
      background = base;
      background_alpha = 255;
      palette { base = (#556677, #778899, #99aabb); trim = (#445566, #778899, #aabbcc); }
      chart body { layout = box;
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
  export resource R : rig_contract {
    handedness = right;
    frame { x_axis = (1, 0, 0); y_axis = (0, 1, 0); z_axis = (0, 0, 1); }
    joint root { parent = none; role = root; frame { x_axis = (1, 0, 0); y_axis = (0, 1, 0); z_axis = (0, 0, 1); } channels = rotation; mirror = none; }
  }
  export skeleton Skel : R {
    bind root { parent_origin = (0u, 0u, 0u); frame { x_axis = (1, 0, 0); y_axis = (0, 1, 0); z_axis = (0, 0, 1); } }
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
        cube main { at = (-2u, 0u, -2u); size = (4u, 4u, 4u); surface = skin.body; }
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
        cube main { at = (-2u, 0u, -2u); size = (4u, 4u, 4u); surface = skin.body; }
      }
    }
  }
  settings { density = 16; forward = north; profile = prop; }
    skeleton = Skel;
    use box : LocalBox { skel = R; skin = mat.Clean; }
}`;

const unusedImportMain = validMain.replace(
  '  import "./mat.ashfox" as mat;',
  '  import "./mat.ashfox" as mat;\n  import "./extra.ashfox" as extra;',
);

const unusedDeclMain = validMain.replace(
  '  component LocalBox {',
  `  resource UnusedContract : surface_contract { chart x { layout = box; coverage = opaque; } material = opaque; }\n  component LocalBox {`,
);

const unusedStampSource = `ashfox 1
model stamp_bad {
${minRig}
  resource S : surface_contract { chart c { layout = box; coverage = opaque; } material = opaque; }
  surface Stone: S {
    material = opaque;
    texture atlas {
      atlas = (64px, 64px);
      density = 1;
      background = base;
      background_alpha = 255;
      palette { base = (#444444, #666666, #888888); hi = (#555555, #888888, #bbbbbb); }
      stamp unused_mark { size = (1px, 1px); dot hi { at = (0px, 0px); fill = hi; } }
      chart c { layout = box;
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
    geometry { bone root { cube c { at = (-2u, 0u, -2u); size = (4u, 4u, 4u); surface = skin.c; } } }
  }
  settings { density = 16; forward = north; profile = block; }
    skeleton = Skel;
    use body : Body { skel = R; skin = Stone; }
}`;

const mixedModule = `ashfox 1
module mixed {
  export resource R : rig_contract {
    handedness = right;
    frame { x_axis = (1, 0, 0); y_axis = (0, 1, 0); z_axis = (0, 0, 1); }
    joint root { parent = none; role = root; frame { x_axis = (1, 0, 0); y_axis = (0, 1, 0); z_axis = (0, 0, 1); } channels = rotation; mirror = none; }
  }
  export skeleton Skel : R {
    bind root { parent_origin = (0u, 0u, 0u); frame { x_axis = (1, 0, 0); y_axis = (0, 1, 0); z_axis = (0, 0, 1); } }
  }
  export resource S : surface_contract { chart c { layout = box; coverage = opaque; } material = opaque; }
  export surface Mat: S {
    material = opaque;
    texture atlas {
      atlas = (32px, 32px);
      density = 1;
      background = base;
      background_alpha = 255;
      palette { base = (#555555, #777777, #999999); }
      chart c { layout = box; fill = base; grain = none; }
      tone painterly;
    }
  }
  export component Part {
    requires rig skel: R;
    requires surface skin: S;
    bind bone root to skel.root;
    geometry { bone root { cube c { at = (-2u, 0u, -2u); size = (4u, 4u, 4u); surface = skin.c; } } }
  }
}`;

const mixedEntry = `ashfox 1
model uses_mixed {
  import "./mixed.ashfox" as m;
  settings { density = 16; forward = north; profile = prop; }
    skeleton = m.Skel;
    use p : m.Part { skel = m.R; skin = m.Mat; }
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
