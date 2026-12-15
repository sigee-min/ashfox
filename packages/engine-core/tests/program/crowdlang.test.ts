import { eyePalette, eyeStamp, eyeFace } from '../support/eyes';
import assert from 'node:assert/strict';
import {
  bakeModelCrowdBat,
  canonicalJsonString,
  openAssetProject,
  sha256Digest,
  validateProjectDocument,
} from '../../src';
import { compileDirectoryWorkspace } from '../support/camera';
import { parseAssetSource } from '../../src/project/program/asset/parse';
import { buildAssetHir } from '../../src/compiler/program/asset/hir';
import { instantiateAsset } from '../../src/compiler/program/asset/instantiate';
import { compileAssetWorkspaceEntry } from '../../src/compiler/program/asset/compile';
import { resolveWorkspaceEntryCompilation } from '../../src/project/workspace/graph';

const SIMPLE_RIGGED_MODEL = `ashfox 1
model main {
  resource R : rig_contract {
    joint root { parent = none; role = root; channels = (rotation, position); }
    joint arm { parent = root; role=upper_limb;limb=arm;side=none; channels = rotation; }
  }
  skeleton S : R {
    bind root { parent_origin = (0u, 0u, 0u); }
    bind arm { parent_origin = (0u, 8u, 0u); }
  }
  resource Skin : surface_contract {
    chart body { layout = box; coverage = opaque; }
    chart limb { layout = box; coverage = opaque; }
    material = opaque;
  }
  surface coat: Skin {
    material = opaque;
    texture tex {
      background = bg; background_alpha = 255;
      palette { ${eyePalette} bg = #222222; tone = (#445566, #667788, #8899aa); }
      ${eyeStamp} chart body { layout = box; fill = tone; ${eyeFace(0, 3)} }
      chart limb { layout = box; fill = tone; }
    }
  }
  component Body {
    requires rig skeleton: R;
    requires surface skin: Skin;
    bind bone root to skeleton.root;
    bind bone arm to skeleton.arm;
    geometry {
      bone root {
        cube torso { origin = (-2u, 0u, -2u); size = (4u, 8u, 4u); surface = skin.body; }
        bone arm {
          cube limb { origin = (2u, 4u, -1u); size = (2u, 6u, 2u); surface = skin.limb; }
        }
      }
    }
  }
  motion wave : R {
    duration = 0.5s;
    fps = 30;
    loop = loop;
    rest_relative = true;
    track arm.rotation {
      key 0s = (0deg, 0deg, 0deg) linear;
      key 0.25s = (0deg, 0deg, 45deg) linear;
      key 0.5s = (0deg, 0deg, 0deg) linear;
    }
  }
  __SETTINGS__
  skeleton = S;
  motions = [wave];
  use body : Body { skeleton = R; skin = coat; }
}`;

const makeWsConfig = (): string =>
  JSON.stringify({
    format: 'ashfox-workspace',
    version: 1,
    name: 'crowd_lang_test',
    packages: [
      {
        name: 'demo',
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

const compileSimple = (settingsLine: string) =>
  compileDirectoryWorkspace(makeWsConfig(), [
    {
      path: 'assets/models/main.ashfox',
      source: SIMPLE_RIGGED_MODEL.replace('__SETTINGS__', settingsLine),
    },
  ]);

// 1. Parser, HIR, IR, and compiled model checks for crowd = true and crowd_fps = 24.
{
  const srcOn = SIMPLE_RIGGED_MODEL.replace(
    '__SETTINGS__',
    'settings { density = 16; forward = north; profile = creature; crowd = true; crowd_fps = 24; }',
  );
  const parsed = parseAssetSource(srcOn, 'assets/models/main.ashfox');
  assert.equal(parsed.diagnostics.length, 0, JSON.stringify(parsed.diagnostics));
  const decl = parsed.unit?.declarations.find((d) => d.kind === 'asset');
  assert.ok(decl?.settings?.crowd && decl?.settings?.crowdFps);

  const compiledDir = compileDirectoryWorkspace(makeWsConfig(), [
    { path: 'assets/models/main.ashfox', source: srcOn },
  ]);
  assert.equal(compiledDir.ok, true, compiledDir.ok ? '' : JSON.stringify(compiledDir.diagnostics));
  if (compiledDir.ok && compiledDir.products[0]?.kind === 'model') {
    const prod = compiledDir.products[0];
    assert.equal(prod.model.crowd, true);
    assert.equal(prod.model.crowdFps, 24);
    const resolved = resolveWorkspaceEntryCompilation(prod.workspace, prod.entry);
    assert.equal(resolved.ok, true);
    if (resolved.ok) {
      const hir = buildAssetHir(resolved.value.closure);
      assert.equal(hir.ok, true);
      if (hir.ok) {
        const assetHir = Object.values(hir.hir.assets)[0]!;
        assert.equal(assetHir.settings.crowd, true);
        assert.equal(assetHir.settings.crowdFps, 24);
        const irRes = instantiateAsset(hir.hir);
        assert.equal(irRes.ok, true);
        if (irRes.ok) {
          assert.equal(irRes.ir.settings.crowd, true);
          assert.equal(irRes.ir.settings.crowdFps, 24);
        }
      }
    }
    const compiledEntry = compileAssetWorkspaceEntry(prod.workspace, prod.entry);
    assert.equal(compiledEntry.ok, true);
    if (compiledEntry.ok) {
      assert.equal(compiledEntry.model.crowd, true);
      assert.equal(compiledEntry.model.crowdFps, 24);
    }
  }
}

// 2. Default crowd_fps = 30 and zero-overhead invariance for non-crowd models.
{
  const resDefault = compileSimple(
    'settings { density = 16; forward = north; profile = creature; crowd = true; }',
  );
  assert.equal(resDefault.ok, true);
  if (resDefault.ok && resDefault.products[0]?.kind === 'model') {
    assert.equal(resDefault.products[0].model.crowd, true);
    assert.equal(resDefault.products[0].model.crowdFps, 30);
  }

  const resNone = compileSimple('settings { density = 16; forward = north; profile = creature; }');
  const resFalse = compileSimple(
    'settings { density = 16; forward = north; profile = creature; crowd = false; }',
  );
  assert.equal(resNone.ok && resFalse.ok, true);
  if (
    resNone.ok &&
    resFalse.ok &&
    resNone.products[0]?.kind === 'model' &&
    resFalse.products[0]?.kind === 'model'
  ) {
    assert.equal(resNone.products[0].model.crowd, undefined);
    assert.equal(resNone.products[0].model.crowdFps, undefined);
    assert.equal(
      sha256Digest(canonicalJsonString(resNone.products[0].model)),
      sha256Digest(canonicalJsonString(resFalse.products[0].model)),
    );
    const openedNone = openAssetProject({
      workspace: resNone.products[0].workspace,
      entry: resNone.products[0].entry,
      identity: { id: 'none', revision: '1', createdAt: '2026-01-01T00:00:00.000Z' },
    });
    assert.equal(openedNone.ok, true);
    if (openedNone.ok) {
      assert.equal('crowd' in openedNone.project.document.settings, false);
      assert.equal('crowdFps' in openedNone.project.document.settings, false);
      assert.equal(bakeModelCrowdBat(openedNone.project.document), null);
    }
  }
}

// 3. Invalid crowd and crowd_fps settings rejection + ProjectDocument contract validation.
{
  for (const line of [
    'settings { density = 16; forward = north; crowd = 1; }',
    'settings { density = 16; forward = north; crowd = "true"; }',
    'settings { density = 16; forward = north; crowd = true; crowd_fps = 0; }',
    'settings { density = 16; forward = north; crowd = true; crowd_fps = 121; }',
    'settings { density = 16; forward = north; crowd = true; crowd_fps = -5; }',
    'settings { density = 16; forward = north; crowd = true; crowd_fps = 24.5; }',
    'settings { density = 16; forward = north; crowd = true; crowd_fps = true; }',
  ]) {
    assert.equal(compileSimple(line).ok, false, `Expected failure for: ${line}`);
  }

  const okRes = compileSimple(
    'settings { density = 16; forward = north; profile = creature; crowd = true; crowd_fps = 30; }',
  );
  assert.equal(okRes.ok, true);
  if (okRes.ok && okRes.products[0]?.kind === 'model') {
    const opened = openAssetProject({
      workspace: okRes.products[0].workspace,
      entry: okRes.products[0].entry,
      identity: { id: 'ok', revision: '1', createdAt: '2026-01-01T00:00:00.000Z' },
    });
    assert.equal(opened.ok, true);
    if (opened.ok) {
      assert.equal(
        validateProjectDocument({
          ...opened.project.document,
          settings: { ...opened.project.document.settings, crowdFps: 999 },
        }).valid,
        false,
      );
    }
  }
}

console.log('crowd settings language and IR tests ok');
