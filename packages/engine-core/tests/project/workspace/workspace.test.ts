import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {
  ASHFOX_PACKAGE_FORMAT,
  ASHFOX_PACKAGE_VERSION,
  DEFAULT_WORKSPACE_LIMITS,
  resolveWorkspaceEntry,
  type AuthoredAssetWorkspace,
  type WorkspaceFile,
} from '../../../src/project/workspace';
import { sha256ByteDigest } from '../../../src/provenance/digest';
import { compileAssetWorkspaceEntry, openAssetProject } from '../../../src';
import { compileDirectoryWorkspace } from '../../../src/exports/workspace';

import { readDirectoryWorkspace } from '../../../src/project/directory/read';
import { buildStandaloneWorkspace } from '../../../src/project/directory/slice';
import { SpriteInputError } from '../../../src/project/sprite/contract';
import {
  DEFAULT_ASHFOX_SETTINGS,
  SettingsInputError,
  resolveSettings,
  validateSettingsLayer,
  type AshfoxSettingsOverride,
} from '../../../src/settings';
import { loadStdLibsCached } from '../../support/showcasecache';
import { inputDiagnostic, workspacePackages } from '../../../src/project/workspace/contract';
import type { WorkspaceReadResult } from '../../../src/project/workspace/diagnostic';
import {
  prepareCompilationSnapshot,
  resolveWorkspaceEntryCompilation,
} from '../../../src/project/workspace/graph';
import {
  MAX_DIRECTORY_CONFIG_BYTES,
  withWorkspaceLimits,
  type WorkspaceLimitsOverride,
} from '../../../src/project/workspace/limits';
import { normalizeLogicalPath } from '../../../src/project/workspace/path';
import { validAssetWorkspace } from '../../program/asset/fixture';
import { assetSource, moduleSource, packagesFixture, workspaceFixture } from './fixtures';

const expectFail = <T>(result: WorkspaceReadResult<T>, code: string, label: string): void => {
  assert.equal(result.ok, false, `${label}: expected rejection`);
  if (!result.ok) assert.equal(result.diagnostics[0]?.code, code, `${label}: unexpected code`);
};

const trappedArray = (length: number): { readonly list: unknown[]; reads: () => number } => {
  let count = 0;
  const list = new Array<unknown>(length);
  for (let i = 0; i < length; i += 1) {
    Object.defineProperty(list, i, {
      enumerable: true,
      configurable: true,
      get() {
        count += 1;
        return { invalid: true };
      },
    });
  }
  return { list, reads: () => count };
};

const pkgManifest = (entries: unknown, modules: unknown = [], dependencies: unknown = []) => ({
  format: ASHFOX_PACKAGE_FORMAT,
  version: ASHFOX_PACKAGE_VERSION,
  entries,
  modules,
  dependencies,
});
const wsPkg = (name: string, manifest: Record<string, unknown>) => ({ name, root: name, manifest });
const checkPackages = (packages: unknown, override?: WorkspaceLimitsOverride) => {
  try {
    return { ok: true as const, value: workspacePackages(packages, withWorkspaceLimits(override)) };
  } catch (error) {
    return { ok: false as const, diagnostics: [inputDiagnostic(error)] };
  }
};
const df = (name: string, source: string): WorkspaceFile => ({
  path: `dragon/${name}.ashfox`,
  source,
});
const dmod = (name: string) => ({ subpath: `./${name}`, path: `${name}.ashfox` });
const sel = (entryName = 'main', packageName = 'dragon') => ({ packageName, entryName });

// 1. Path traversal, closed-contract, limits, and pre-read budget guards.
{
  const source = assetSource('main');
  const ws = workspaceFixture([df('main', source)]);
  const opened = prepareCompilationSnapshot(ws);
  assert.ok(opened.ok && Object.isFrozen(opened.value));

  for (const invalid of [
    { ...ws, manifest: { ...ws.manifest, extra: true } },
    { ...ws, lock: {} },
    { ...ws, files: [df('main', 'bad\uD800')] },
    { ...ws, files: [df('main', source), { path: 'dragon/MAIN.ashfox', source }] },
  ]) {
    assert.equal(prepareCompilationSnapshot(invalid).ok, false);
  }
  for (const badPath of [
    '../escape.ashfox',
    '/absolute.ashfox',
    'a//b.ashfox',
    'a/../b.ashfox',
    'a\\b.ashfox',
    'a%2Fb.ashfox',
    'e\u0301.ashfox',
    'bad\uD800.ashfox',
  ]) {
    assert.throws(() => normalizeLogicalPath(badPath), badPath);
  }
  for (const limits of [
    { maxSourceBytes: source.length - 1 },
    { maxSourceCodeUnits: source.length - 1 },
    { maxPathCodeUnits: 5 },
  ]) {
    assert.equal(prepareCompilationSnapshot(ws, { limits }).ok, false);
  }
  for (const bad of [{ maxFiles: Number.NaN }, { maxFiles: 0 }, { maxDependencies: 0 }]) {
    assert.throws(() => withWorkspaceLimits(bad));
  }
  expectFail(
    prepareCompilationSnapshot({}, { limits: { maxPackages: 0 } }),
    'workspace.budget.invalid',
    'invalid limits',
  );

  for (const [label, build, limits, code, size] of [
    ['packages', (l: unknown[]) => l, { maxPackages: 2 }, 'workspace.budget.packages', 3],
    [
      'entries',
      (l: unknown[]) => [wsPkg('a', pkgManifest(l))],
      { maxEntries: 3 },
      'workspace.budget.entries',
      4,
    ],
    [
      'modules',
      (l: unknown[]) => [wsPkg('a', pkgManifest([], l))],
      { maxModules: 2 },
      'workspace.budget.modules',
      3,
    ],
    [
      'deps',
      (l: unknown[]) => [wsPkg('a', pkgManifest([], [], l))],
      { maxDependencies: 2 },
      'workspace.budget.dependencies',
      3,
    ],
  ] as const) {
    const trapped = trappedArray(size);
    expectFail(checkPackages(build(trapped.list), limits), code, label);
    assert.equal(trapped.reads(), 0, `${label}: zero reads`);
  }
  assert.equal(DEFAULT_WORKSPACE_LIMITS.maxDependencies, 64);

  const unreadable = new Proxy([], {
    get(target, key, receiver) {
      if (key === 'length') throw new Error('Array length unavailable');
      return Reflect.get(target, key, receiver);
    },
  });
  expectFail(checkPackages(unreadable), 'workspace.contract.array', 'unreadable packages');
}

// 2. Graph cycles, import depth/edges, package root overlap, and openAssetProject fail-closed.
{
  const abMods = { modules: [dmod('a'), dmod('b')] };
  const cycle = workspaceFixture(
    [
      df('main', assetSource('main', ['./a.ashfox'])),
      df('a', moduleSource('a', ['./b.ashfox'])),
      df('b', moduleSource('b', ['./a.ashfox'])),
    ],
    abMods,
  );
  expectFail(resolveWorkspaceEntry(cycle, sel()), 'workspace.import.cycle', 'cycle');

  const deep = workspaceFixture(
    [
      df('main', assetSource('main', ['./a.ashfox'])),
      df('a', moduleSource('a', ['./b.ashfox'])),
      df('b', moduleSource('b')),
    ],
    abMods,
  );
  expectFail(
    resolveWorkspaceEntry(deep, sel(), { limits: { maxImportDepth: 1 } }),
    'workspace.budget.import_depth',
    'maxImportDepth',
  );
  expectFail(
    resolveWorkspaceEntryCompilation(deep, sel(), { limits: { maxImportEdges: 1 } }),
    'workspace.budget.import_edges',
    'maxImportEdges',
  );

  const sameRoot = packagesFixture([
    {
      name: 'first',
      root: 'shared',
      entries: [{ name: 'first', path: 'first.ashfox' }],
      modules: [],
      files: [{ path: 'shared/first.ashfox', source: assetSource('first') }],
    },
    {
      name: 'second',
      root: 'shared',
      entries: [{ name: 'second', path: 'second.ashfox' }],
      modules: [],
      files: [{ path: 'shared/second.ashfox', source: assetSource('second') }],
    },
  ]);
  expectFail(prepareCompilationSnapshot(sameRoot), 'workspace.package.overlap', 'overlap');

  const wolfWs = validAssetWorkspace();
  const wolfEntry = { packageName: 'wolf', entryName: 'wolf' };
  const id = { id: 'project:cmd', revision: 'rev:1', createdAt: '2026-01-01T08:09:10.123Z' };
  const opened = openAssetProject({ workspace: wolfWs, entry: wolfEntry, identity: id });
  assert.ok(opened.ok && Object.isFrozen(opened.project.document));
  assert.ok(compileAssetWorkspaceEntry(wolfWs, wolfEntry).ok);
  for (const badId of [
    { ...id, extra: true },
    { ...id, revision: '' },
    { ...id, createdAt: '2026-01-01T08:09:10Z' },
  ]) {
    const fail = openAssetProject({ workspace: wolfWs, entry: wolfEntry, identity: badId });
    assert.ok(!fail.ok && fail.diagnostics[0]?.code === 'asset-project.invalid-identity');
  }
  const badWs = openAssetProject({
    workspace: validAssetWorkspace('ashfox 1\nmodel wolf {'),
    entry: wolfEntry,
    identity: id,
  });
  assert.ok(!badWs.ok);
}

// 3. Hostile settings and directory workspace diagnostics.
{
  let conversions = 0;
  const hostile = {
    toString() {
      conversions += 1;
      throw new Error('toString must not run');
    },
    [Symbol.toPrimitive]() {
      conversions += 1;
      throw new Error('toPrimitive must not run');
    },
  };
  for (const leaf of [{ toString: 0 }, Object.create(null), hostile]) {
    assert.throws(
      () => validateSettingsLayer({ blocks: { maxColors: leaf } }),
      (error: unknown) =>
        error instanceof SettingsInputError && error.pointer === '/blocks/maxColors',
    );
  }
  assert.equal(conversions, 0);
  assert.equal(resolveSettings({ blocks: { maxColors: 4 } }).blocks.maxColors, 4);

  const showcaseConfig = JSON.parse(
    fs.readFileSync(
      path.resolve(__dirname, '../../../../../docs/showcase/.ashfoxworkspace'),
      'utf8',
    ),
  ) as Record<string, unknown>;
  const { maxEntries } = DEFAULT_WORKSPACE_LIMITS;
  const entries = Array.from({ length: maxEntries + 1 }, (_, i) => ({
    name: 'e' + i,
    path: `e${i}.ashfox`,
  }));
  const catalog = (count: number) =>
    buildStandaloneWorkspace({
      entries: entries.slice(0, count),
      filePaths: [],
    }).configJson;
  const exact = catalog(maxEntries).padEnd(MAX_DIRECTORY_CONFIG_BYTES);
  assert.equal(readDirectoryWorkspace(exact).packages[0]!.manifest.entries.length, maxEntries);
  assert.throws(() => readDirectoryWorkspace(exact + ' '), /bytes/);
  assert.throws(() => readDirectoryWorkspace(catalog(maxEntries + 1)), /entries/);
  assert.throws(
    () =>
      readDirectoryWorkspace(
        JSON.stringify({ ...showcaseConfig, settings: { blocks: { maxColors: {} } } }),
      ),
    (error: unknown) =>
      error instanceof SpriteInputError && error.diagnostics[0]?.code === 'workspace.config',
  );
}

// 4. Invalid combat axes and crowd_fps are diagnosed before lowering defaults.
{
  const wolfEntry = { packageName: 'wolf', entryName: 'wolf' };
  const compileWolf = (settings: string, motion?: string) => {
    const source = validAssetWorkspace().files[0]!.source.replace(
      'settings { density = 16; forward = north; }',
      `settings { density = 16; forward = north;${settings ? ` ${settings}` : ''} }${
        motion
          ? `\n  motion strike : CreatureRig { purpose = action;\n    duration = 0.5s; fps = 20; loop = once;\n    ${motion}\n  }\n  motions = [strike = strike];`
          : ''
      }`,
    );
    return { source, result: compileAssetWorkspaceEntry(validAssetWorkspace(source), wolfEntry) };
  };
  const sliceAt = (source: string, range: { start: { offset: number }; end: { offset: number } }) =>
    source.slice(range.start.offset, range.end.offset);
  const expectValueDiag = (
    settings: string,
    motion: string | undefined,
    expectedValue: string,
    label: string,
  ) => {
    const { source, result } = compileWolf(settings, motion);
    assert.equal(result.ok, false, `${label}: expected compile failure`);
    if (!result.ok) {
      assert.ok(
        result.diagnostics.some(
          (d) => d.source !== undefined && sliceAt(source, d.source) === expectedValue,
        ),
        `${label}: expected diagnostic spanning "${expectedValue}", got ${JSON.stringify(
          result.diagnostics.map((d) => ({
            code: d.code,
            message: d.message,
            span: d.source ? sliceAt(source, d.source) : null,
          })),
        )}`,
      );
    }
  };
  const combatOp = (kind: 'squash' | 'smear', axis?: string) =>
    `${kind} root { ${kind === 'smear' ? 'range = 0.1s..0.3s;' : 'at = 0.2s;'} ${
      axis === undefined ? '' : `axis = ${axis};`
    } }`;

  for (const kind of ['squash', 'smear'] as const) {
    for (const bad of ['diagonal', '99']) {
      expectValueDiag('', combatOp(kind, bad), bad, `${kind} axis=${bad}`);
    }
    const omitted = compileWolf('', combatOp(kind)).result;
    assert.equal(omitted.ok, true, `${kind} omitted axis`);
    for (const axis of ['x', 'y', 'z'] as const) {
      const valid = compileWolf('', combatOp(kind, axis)).result;
      assert.equal(valid.ok, true, `${kind} axis=${axis}`);
      if (omitted.ok && valid.ok) {
        if (axis === 'y')
          assert.deepEqual(
            valid.model.animations,
            omitted.model.animations,
            `${kind} omitted axis matches axis=y`,
          );
        else
          assert.notDeepEqual(
            valid.model.animations,
            omitted.model.animations,
            `${kind} axis=${axis} differs from default y`,
          );
      }
    }
  }

  for (const crowd of ['', 'crowd = false;', 'crowd = true;'] as const) {
    const crowdLabel = crowd || 'crowd omitted';
    const crowdOn = crowd === 'crowd = true;';
    for (const bad of ['0', '121', '15.5', 'fast', 'true']) {
      expectValueDiag(
        `${crowd} crowd_fps = ${bad};`,
        undefined,
        bad,
        `${crowdLabel} crowd_fps=${bad}`,
      );
    }
    for (const fps of [undefined, '1', '120'] as const) {
      const settings = `${crowd}${fps === undefined ? '' : ` crowd_fps = ${fps};`}`;
      const compiled = compileWolf(settings).result;
      assert.equal(compiled.ok, true, `${crowdLabel} crowd_fps=${fps ?? 'omitted'}`);
      if (compiled.ok) {
        if (crowdOn) {
          assert.equal(compiled.model.crowd, true, `${crowdLabel} crowd_fps=${fps ?? 'omitted'}`);
          assert.equal(
            compiled.model.crowdFps,
            fps === undefined ? 30 : Number(fps),
            `${crowdLabel} crowd_fps=${fps ?? 'omitted'}`,
          );
        } else {
          assert.equal(
            compiled.model.crowd,
            undefined,
            `${crowdLabel} stays disabled (${fps ?? 'omitted'})`,
          );
          assert.equal(
            compiled.model.crowdFps,
            undefined,
            `${crowdLabel} omits crowdFps (${fps ?? 'omitted'})`,
          );
        }
      }
    }
  }
}

// 5. Directory build identity projects output-affecting settings canonically.
{
  const stdLibs = loadStdLibsCached();
  const showcaseDir = path.resolve(__dirname, '../../../../../docs/showcase');
  const showcaseConfig = JSON.parse(
    fs.readFileSync(path.join(showcaseDir, '.ashfoxworkspace'), 'utf8'),
  ) as Record<string, unknown>;
  const makeConfig = (
    name: string,
    pkg: string,
    entry: string,
    settings?: AshfoxSettingsOverride,
  ) =>
    JSON.stringify({
      format: showcaseConfig.format,
      libraries: showcaseConfig.libraries,
      version: showcaseConfig.version,
      name,
      include: ['assets/**/*.ashfox'],
      ignore: [],
      build: { directory: 'dist/build' },
      ...(settings ? { settings } : {}),
      packages: [
        {
          name: pkg,
          root: `assets/${pkg}`,
          manifest: {
            format: ASHFOX_PACKAGE_FORMAT,
            version: ASHFOX_PACKAGE_VERSION,
            entries: [{ name: entry, path: `${entry}.ashfox` }],
            modules: [],
            dependencies: [],
          },
        },
      ],
      exports: [
        {
          name: entry,
          entry: { packageName: pkg, entryName: entry },
          format: 'glb',
          directory: `exports/${entry}`,
        },
      ],
    });
  const arch = `ashfox 1 structure arch {
    import "std/structure/block/solids" as s;
    enclosure = open; size = (13b, 4b, 1b); palette { beam = s.block_oak_planks; }
    box { from = (0b,0b,0b); to = (0b,2b,0b); block = beam; }
    box { from = (12b,0b,0b); to = (12b,2b,0b); block = beam; }
    box { from = (0b,3b,0b); to = (12b,3b,0b); block = beam; }
  }`;
  const shell = 'std/structure/style/shell';
  const wood = 'contact = wood;';
  const config = makeConfig('span', 'structures', 'arch');
  const clean = stdLibs.get(shell)!.replace(/  export design reach_.*\n/g, '');
  for (const [first, a, second, b, expected, local = ''] of [
    [wood, 5, wood, 6, 'wood'],
    [wood, 5, wood, 6, 'wood', 'support { wood = 32; }'],
    [wood, 6, wood, 5, 'wood'],
    ['', 5, '', 6, 'default'],
    [wood, 6, wood, 6, ''],
    ['', 6, '', 6, ''],
    [wood, 0, '', 6, 'structure.unsupported'],
    ['', 5, wood, 6, ''],
    ['contact = stone;', 6, 'contact = glass;', 6, 'structure.unsupported'],
  ] as const) {
    const libs = new Map(stdLibs);
    const rules = `export design alpha : support_rule { ${first} reach = ${a}; }
      export design omega : support_rule { ${second} reach = ${b}; }`;
    libs.set(shell, clean.replace(/}\s*$/, rules + '}'));
    const span = [
      { path: 'assets/structures/arch.ashfox', source: arch.replace(/}$/, local + '}') },
    ];
    const result = compileDirectoryWorkspace(config, span, libs);
    const issue = result.ok ? undefined : result.diagnostics[0];
    if (expected === 'wood' || expected === 'default') {
      assert.equal(issue?.code, 'structure.conflicting-support-reach');
      assert.match(issue.message, new RegExp(expected + '.*alpha.*omega'));
    } else assert.equal(issue?.code ?? '', expected, issue?.message);
  }

  const kilnSrc = fs
    .readFileSync(path.join(showcaseDir, 'assets/structures/kiln_hall.ashfox'), 'utf8')
    .replace(/  (?:import .* as quay;|place quay\.QuayBeacon .*})\n/g, '');
  const kilnFile = { path: 'assets/structures/kiln_hall.ashfox', source: kilnSrc };
  const compileStruct = (
    wsSettings: AshfoxSettingsOverride | undefined,
    override?: AshfoxSettingsOverride,
  ) => {
    const res = compileDirectoryWorkspace(
      makeConfig('id_struct', 'structures', 'kiln_hall', wsSettings),
      [kilnFile],
      stdLibs,
      override,
    );
    assert.ok(res.ok, res.ok ? undefined : JSON.stringify(res.diagnostics));
    const p = res.products[0]!;
    assert.equal(p.kind, 'structure');
    const atlas = p.structure.bakedMesh.textures.struct_atlas_opaque!;
    return {
      sourceHash: res.sourceHash,
      buildKey: res.buildKey,
      atlasPixels: atlas.source.contentHash,
    };
  };

  // Structure: repeatability, explicit defaults, normalized equivalents, irrelevant overrides, and atlas diff.
  const sA = compileStruct(undefined);
  const sARepeat = compileStruct(undefined);
  const sDefault = compileStruct(undefined, { blocks: { maxColors: 6 } });
  const sFew = compileStruct(undefined, { blocks: { maxColors: 4 } });
  const sWater = compileStruct(undefined, { water: { flowSpeed: 2 } });
  const sWorld = compileStruct(undefined, { world: { floraDensity: 0.2 } });
  const sAudit = compileStruct(undefined, { audit: { spriteColorLimit: 4 } });
  assert.deepEqual(sARepeat, sA);
  assert.deepEqual(sDefault, sA);
  assert.deepEqual(sWater, sA);
  assert.deepEqual(sWorld, sA);
  assert.deepEqual(sAudit, sA);
  assert.equal(sFew.sourceHash, sA.sourceHash);
  assert.notEqual(sFew.atlasPixels, sA.atlasPixels);
  assert.notEqual(sFew.buildKey, sA.buildKey);

  // Workspace vs caller precedence on unchanged workspace config and sources.
  const wsFew = compileStruct({ blocks: { maxColors: 4 } });
  const wsFewSame = compileStruct({ blocks: { maxColors: 4 } }, { blocks: { maxColors: 4 } });
  const wsTo3 = compileStruct({ blocks: { maxColors: 4 } }, { blocks: { maxColors: 3 } });
  const wsTo6 = compileStruct({ blocks: { maxColors: 4 } }, { blocks: { maxColors: 6 } });
  assert.equal(wsFewSame.buildKey, wsFew.buildKey);
  assert.equal(wsTo3.sourceHash, wsFew.sourceHash);
  assert.equal(wsTo6.sourceHash, wsFew.sourceHash);
  assert.equal(new Set([wsFew.buildKey, wsTo3.buildKey, wsTo6.buildKey]).size, 3);
  assert.notEqual(wsTo3.atlasPixels, wsFew.atlasPixels);
  assert.notEqual(wsTo6.atlasPixels, wsTo3.atlasPixels);

  // World: water, blocks and world settings affect buildKey; audit does not.
  const worldFiles = [
    {
      path: 'assets/worlds/land.ashfox',
      source: `ashfox 1 module land { import "std/world/surface/terrain" as ground;
import "std/asset/furniture/hinge_creak" as hinge;
export terrain flat { base = 4m; relief = 0m; sea = 0m; top = ground.GrassTopSurface; } }`,
    },
    {
      path: 'assets/worlds/wet_probe.ashfox',
      source: `ashfox 1 world wet_probe { import "./land.ashfox" as land; seed = 7; block = 1m; eye_above = 32m; travel = (64m, 64m); projection_scale = 107;
terrain ground { preset = land.flat; size = (64m, 64m); }
preview gate { at = (20m, 20m, 20m); target = (0m, 8m, 0m); } }`,
    },
  ];
  const worldConfig = JSON.parse(makeConfig('id_world', 'worlds', 'wet_probe'));
  worldConfig.packages[0].manifest.modules.push({ subpath: './land', path: 'land.ashfox' });
  const compileWet = (override?: AshfoxSettingsOverride) => {
    const res = compileDirectoryWorkspace(
      JSON.stringify(worldConfig),
      worldFiles,
      stdLibs,
      override,
    );
    assert.ok(res.ok, res.ok ? undefined : JSON.stringify(res.diagnostics));
    assert.equal(res.products[0]!.kind, 'world');
    return { sourceHash: res.sourceHash, buildKey: res.buildKey };
  };
  const wA = compileWet();
  const sprites = new Map(stdLibs);
  sprites.set('std/asset/furniture/hinge_creak', 'ashfox 1 sprite icon {}');
  const rejected = compileDirectoryWorkspace(JSON.stringify(worldConfig), worldFiles, sprites);
  assert.ok(!rejected.ok);
  assert.match(rejected.diagnostics[0]!.message, /layout\.module-only/);
  const wDefault = compileWet({
    blocks: { maxColors: 6 },
    world: { floraDensity: DEFAULT_ASHFOX_SETTINGS.world.floraDensity },
  });
  const wAudit = compileWet({ audit: { spriteColorLimit: 4 } });
  const wClarity = compileWet({ water: { clarity: 0.2 } });
  const wFlow = compileWet({ water: { flowSpeed: 2 } });
  const wColors = compileWet({ blocks: { maxColors: 4 } });
  const wFlora = compileWet({ world: { floraDensity: 0.2 } });
  assert.equal(wDefault.buildKey, wA.buildKey);
  // A water field that is stated overrides the presets, so it counts even at its usual value.
  assert.notEqual(compileWet({ water: { flowSpeed: 1 } }).buildKey, wA.buildKey);
  assert.equal(wAudit.buildKey, wA.buildKey);
  assert.equal(wClarity.sourceHash, wA.sourceHash);
  assert.equal(wFlow.sourceHash, wA.sourceHash);
  assert.equal(wColors.sourceHash, wA.sourceHash);
  assert.equal(wFlora.sourceHash, wA.sourceHash);
  assert.equal(
    new Set([wA.buildKey, wClarity.buildKey, wFlow.buildKey, wColors.buildKey, wFlora.buildKey])
      .size,
    5,
  );
}

// 6. PBR asset containment, missing map diagnostics, and byte-level cache invalidation.
{
  const makeTexWs = (
    maps: Record<string, string>,
    assets?: readonly { path: string; bytes: Uint8Array }[],
  ) =>
    workspaceFixture(
      [
        df('main', assetSource('main', ['./tex.ashfox'])),
        df(
          'tex',
          `ashfox 1 module tex { export design t : surface_texture { source = pbr_maps; size = 16px; seed = 1; ramp = [#222222, #888888]; layers = [{ kernel = fbm; scale = 4; amount = 1; }]; roughness = { base = 0.8; }; maps = { albedo = "${maps.albedo}"; normal = "${maps.normal}"; height = "${maps.height}"; orm = "${maps.orm}"; }; } }`,
        ),
      ],
      { modules: [dmod('tex')] },
    );
  const b = (v: number) => new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10, v]);
  const baseMaps = {
    albedo: 'textures/a.png',
    normal: 'textures/n.png',
    height: 'textures/h.png',
    orm: 'textures/o.png',
  };
  const assets = (v: number, extra?: { path: string; bytes: Uint8Array }) => [
    { path: baseMaps.albedo, bytes: b(v) },
    { path: baseMaps.normal, bytes: b(2) },
    { path: baseMaps.height, bytes: b(3) },
    { path: baseMaps.orm, bytes: b(4) },
    ...(extra ? [extra] : []),
  ];
  const withAssets = (
    list: readonly { path: string; bytes: Uint8Array }[],
    maps = baseMaps,
  ): AuthoredAssetWorkspace => ({
    ...makeTexWs(maps),
    assets: list.map((a) => ({ ...a, sha256: sha256ByteDigest(a.bytes) as `sha256:${string}` })),
  });
  // Containment & missing asset failures.
  for (const bad of ['../escape.png', '/abs.png', 'https://host/a.png', 'textures/a.jpg']) {
    const res = resolveWorkspaceEntry(withAssets(assets(1), { ...baseMaps, albedo: bad }), sel());
    assert.equal(res.ok, false, bad);
  }
  expectFail(
    resolveWorkspaceEntry(withAssets([]), sel()),
    'workspace.asset.missing',
    'missing png',
  );
  assert.equal(
    prepareCompilationSnapshot(withAssets([...assets(1), { path: baseMaps.albedo, bytes: b(9) }]))
      .ok,
    false,
  );
  // Byte edit in referenced PNG invalidates both workspaceHash and closureHash; unreferenced does not.
  const s1 = prepareCompilationSnapshot(withAssets(assets(1)));
  const s2 = prepareCompilationSnapshot(withAssets(assets(2)));
  const s3 = prepareCompilationSnapshot(
    withAssets(assets(1, { path: 'textures/unused.png', bytes: b(7) })),
  );
  assert.ok(s1.ok && s2.ok && s3.ok);
  assert.notEqual(s1.value.workspaceHash, s2.value.workspaceHash);
  assert.notEqual(s1.value.workspaceHash, s3.value.workspaceHash);
  const r1 = resolveWorkspaceEntry(withAssets(assets(1)), sel());
  const r2 = resolveWorkspaceEntry(withAssets(assets(2)), sel());
  const r3 = resolveWorkspaceEntry(
    withAssets(assets(1, { path: 'textures/unused.png', bytes: b(7) })),
    sel(),
  );
  assert.ok(r1.ok && r2.ok && r3.ok);
  assert.notEqual(r1.value.closureHash, r2.value.closureHash);
  assert.equal(r1.value.closureHash, r3.value.closureHash);
  assert.equal(r1.value.buildKey, r3.value.buildKey);
}

// 8. A directory sound reads the replaced defaults and its own imports, and a bank edit rebuilds.
{
  const std = path.resolve(__dirname, '../../../../library/std/sound/bank/standard.ashfox');
  const source = fs.readFileSync(std, 'utf8').replace('scoring impact', 'scoring rap');
  const plank = (q: number) =>
    `ashfox 1 module banks { export instrument membrane { damping = 0.4; stiffness = 0.3; brightness = 0.6; burst_ms = 4ms; coupling = 0.5; } export modal plank { ratios = [1, 2.4]; q = ${q}; high_damping = 0.5; inharmonicity = 0; strike_noise = 0.3; scrape_noise = 0; compression = 0; mode_spacing = 1; } }`;
  // The second voice keeps the alias in use, so a bare name is judged on its own lookup.
  const voice = (id: string, material: string) =>
    `voice ${id} : material { material = ${material}; pitch = 220hz; gain { env = ad; attack = 1ms; } }`;
  const build = (q = 90, material = 'b.plank', profile = 'rap', selection = {}) => {
    const files = Object.entries({
      'e.ashfox': `ashfox 1 sound e { import "./banks.ashfox" as b; profile = ${profile}; duration = 0.3s; seed = 1; ${voice('a', material)} voice z : waveguide { model = b.membrane; pitch = 220hz; gain { env = ad; attack = 1ms; } } seq s { step x { voice = a; at = 0s; duration = 250ms; } step y { voice = z; at = 0s; duration = 250ms; } } master { gain = -6db; peak = -1db; limit = true; } }`,
      'banks.ashfox': plank(q),
      'library/instrument/banks.ashfox': source,
    }).map(([path, source]) => ({ path, source }));
    const workspace = buildStandaloneWorkspace({
      entries: [{ name: 'e', path: 'e.ashfox' }],
      filePaths: files.map((file) => file.path),
    });
    const provider = {
      name: 'instrument',
      root: 'library/instrument',
      manifest: {
        format: 'ashfox-package',
        version: 1,
        entries: [],
        dependencies: [],
        modules: [{ subpath: './bank', path: 'banks.ashfox' }],
        defaults: { sound: './bank' },
      },
    };
    const config = {
      ...workspace.directoryWorkspace,
      packages: [...workspace.packages, provider],
      libraries: [{ name: 'instrument', as: 'audio' }],
      ...selection,
    };
    const result = compileDirectoryWorkspace(JSON.stringify(config), files);
    if (!result.ok) return { error: result.diagnostics[0]!.message };
    assert.ok(result.products[0]!.kind === 'sound');
    return { key: result.buildKey, wav: result.products[0]!.sounds[0]!.wav };
  };
  const libraries = [{ name: 'std' }, { name: 'instrument', as: 'audio' }];
  const select = (selection: object) => build(90, 'b.plank', 'rap', selection);
  assert.match(select({ libraries }).error!, /Ambiguous default sound/);
  assert.match(select({ libraries: [] }).error!, /capability sound.*e.ashfox/);
  assert.match(
    select({ libraries, defaults: { sound: 'instrument' } }).error!,
    /Unselected provider/,
  );
  const first = build();
  assert.deepEqual(select({ libraries, defaults: { sound: 'audio' } }).wav, first.wav);
  assert.notDeepEqual(build(400).wav, first.wav);
  assert.notEqual(build(400).key, first.key);
  assert.deepEqual(build(), first);
  assert.match(build(90, 'plank').error!, /unknown modal bank "plank"/);
  assert.match(build(90, 'b.plank.x').error!, /unknown modal bank "b\.plank\.x"/);
  assert.match(build(90, 'b.plank', 'impact').error!, /Unknown scoring bank "impact"/);
}

console.log('workspace contract, budget, graph, openAssetProject and settings checks ok');
