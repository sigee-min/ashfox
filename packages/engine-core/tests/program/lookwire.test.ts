import { INDEX_PATH, INDEX_SOURCE, lookSpec } from '../support/defaults';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { AMBIENT_STAGE_BITS } from '../../../../packages/library/sdk/spec/ambient';
import {
  LOOK_ANCHOR_STAGES,
  type LookAnchorStage,
  type LookPresetId,
  type ResolvedLook,
} from '../../../../packages/library/sdk/spec/look';
import { readResolvedLook } from '../../../../packages/library/sdk/spec/lookWire';
import { isWorldTimeStage } from '../../../../packages/library/sdk/spec/timeStages';
import {
  WORLD_MANIFEST_SCHEMA_VERSION,
  WORLD_TIME_STAGES,
  readWorldManifest,
  type WorldTimeStage,
} from '../../../../packages/library/sdk/spec/worldManifest';
import { resolveWorldAtmoStage } from '../../../../packages/library/sdk/three/core/worldAtmoMath';
import {
  buildStructureGlbBytes,
  compileModelGlbBytes,
  compiledModelToProjectDocument,
  parseGlbContainer,
} from '../../src';
import { createLookDesignReader } from '../../src/compiler/look/design';
import { resolveLook } from '../../src/compiler/look/resolve';
import { deriveTimeStages } from '../../src/compiler/world/ambientDesign';
import type { GltfDocument } from '../../src/export/targets/gltf/contract';
import { withLookExtras } from '../../src/export/targets/gltf/gltfDocument';
import { buildWorldManifestJson } from '../../src/export/targets/gltf/world/worldChunk';
import { parseAssetSource } from '../../src/project/program/asset/parse';
import { parseStructureSource } from '../../src/project/structure';
import { parseWorldSource, WorldInputError } from '../../src/project/world';
import { virtualLibraryLogicalPath } from '../../src/project/stdlib/resolve';
import { compileDirectoryWorkspace } from '../support/camera';
import {
  compileWithStdLook,
  expressionFields,
  STD_LOOK_LIBRARY,
  testWorldLook,
} from '../support/look';
import { loadSlicedShowcaseWorkspace, loadStdLibsCached } from '../support/showcasecache';

const REPO_ROOT = path.resolve(__dirname, '../../../..');
const STD_LOOK_SOURCE = fs.readFileSync(
  path.join(REPO_ROOT, 'packages', virtualLibraryLogicalPath(lookSpec)),
  'utf8',
);

const buildCustomLookModule = (): string => {
  const dusk = STD_LOOK_SOURCE.slice(STD_LOOK_SOURCE.indexOf('  export design GoldenHour'))
    .split('\n  }\n')[0]!
    .replace('GoldenHour', 'StudioLook')
    .replace('zenith = #485c8c;', 'zenith = #20304a;')
    .replace('exposure_ev = 0;', 'exposure_ev = 0.75;');
  return `ashfox 1\nmodule custom_look {\n${dusk}\n  }\n}\n`;
};

const WORLD_TEMPLATE = (body: string, importLine = ''): string => `ashfox 1
world look_probe {
  ${importLine}
  terrain { size = 64u; chunk_size = 64u; seed = 2; }
  region core { landform = continent; at = (0, 0); radius = 24; elevation = 12; climate = temperate; }
  ${body}
}`;

const STRUCTURE_TEMPLATE = (body: string): string => `ashfox 1
structure look_probe {
  ${body}
  size = (3b, 3b, 3b);
  palette { a = stone; }
  box { from = (0b, 0b, 0b); to = (2b, 0b, 2b); block = a; }
}`;

const MODEL_TEMPLATE = (body: string): string => `ashfox 1
model look_probe {
  ${body}
}`;

const normalizeError = (message: string): string =>
  message.replace(/^[^\s:]+:\d+:\d+:\s*/u, '').replace(/\s+Hint:\s+run\s+'ashfox docs \w+'$/u, '');

const captureError = (fn: () => unknown): string => {
  try {
    fn();
  } catch (err) {
    return err instanceof Error ? err.message : String(err);
  }
  assert.fail('Expected function to throw.');
};

const readRepoOrExtra =
  (extra: ReadonlyMap<string, string>) =>
  (logicalPath: string): string | undefined => {
    const own = extra.get(logicalPath);
    if (own !== undefined) return own;
    if (!logicalPath.startsWith('library/std/')) return undefined;
    const file = path.join(REPO_ROOT, 'packages', logicalPath);
    return fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : undefined;
  };

const stripLookFromGltf = (doc: GltfDocument): GltfDocument => {
  const clone = JSON.parse(JSON.stringify(doc)) as {
    extras?: { ashfox?: Record<string, unknown> };
  };
  if (clone.extras?.ashfox) delete clone.extras.ashfox.look;
  return clone as GltfDocument;
};

const assertGlbLookAndInvariance = (
  withLookBytes: Uint8Array,
  withoutLookBytes: Uint8Array,
  expectedLook: ResolvedLook,
): void => {
  const withLook = parseGlbContainer<GltfDocument>(withLookBytes);
  const withoutLook = parseGlbContainer<GltfDocument>(withoutLookBytes);
  assert.ok(withLook && withoutLook);
  const decoded = readResolvedLook(withLook.gltf.extras?.ashfox?.look);
  assert.deepEqual(decoded, expectedLook);
  assert.deepEqual(stripLookFromGltf(withLook.gltf), withoutLook.gltf);
  assert.equal(Buffer.compare(withLook.binChunk, withoutLook.binChunk), 0);
};

const testDefaultLookAndGlbInvariance = async (): Promise<void> => {
  const { cfg, files } = loadSlicedShowcaseWorkspace({
    models: ['tideline_heron'],
    structures: ['tidal_observatory'],
  });
  const compiled = compileDirectoryWorkspace(cfg, files, loadStdLibsCached());
  assert.ok(compiled.ok, compiled.ok ? '' : JSON.stringify(compiled.diagnostics));
  const model = compiled.products.find((p) => p.kind === 'model');
  const structure = compiled.products.find((p) => p.kind === 'structure');
  assert.ok(model?.kind === 'model' && structure?.kind === 'structure');
  assert.equal(model.look.preset, 'sunlit_voxel');
  assert.equal(structure.look.preset, 'sunlit_voxel');

  const modelDoc = compiledModelToProjectDocument(model.model);
  const modelWithLook = await compileModelGlbBytes(modelDoc, {
    camera: model.camera,
    look: model.look,
  });
  const modelWithoutLook = await compileModelGlbBytes(modelDoc, { camera: model.camera });
  assertGlbLookAndInvariance(modelWithLook, modelWithoutLook, model.look);

  const structureWithLook = buildStructureGlbBytes(structure.structure, {
    camera: structure.camera,
    look: structure.look,
  });
  const structureWithoutLook = buildStructureGlbBytes(structure.structure, {
    camera: structure.camera,
  });
  assertGlbLookAndInvariance(structureWithLook, structureWithoutLook, structure.look);
};

const injectIntoAsset = (
  files: readonly { readonly path: string; readonly source: string }[],
  body: string,
  importLine = '',
): { readonly path: string; readonly source: string }[] =>
  files.map((file) => {
    const match = file.source.match(/((?:model tideline_heron|structure tidal_observatory)\s*\{)/u);
    if (!match) return file;
    const withImport = importLine
      ? file.source.replace(match[1]!, `${match[1]!}\n  ${importLine}`)
      : file.source;
    return { ...file, source: withImport.replace(/\}\s*$/u, `${body}\n}`) };
  });

const testEqualLookAcrossKinds = (): void => {
  const lookBlock = `look {
    preset = golden_hour;
    sun_elevation = 24deg;
    sun_azimuth = 145deg;
    fog_color = #d0bfa4;
    fog_density = 1.1%;
    clouds { altitude = 210b; coverage = 42%; }
    valley_mist { altitude = 22; density = 0.028; }
  }`;
  const worldUnit = parseWorldSource(WORLD_TEMPLATE(lookBlock), 'probe.ashfox');
  const worldLook = testWorldLook(worldUnit, 'probe.ashfox');

  const { cfg, files } = loadSlicedShowcaseWorkspace({
    models: ['tideline_heron'],
    structures: ['tidal_observatory'],
  });
  const libraries = loadStdLibsCached();
  const compiled = compileDirectoryWorkspace(cfg, injectIntoAsset(files, lookBlock), libraries);
  assert.ok(compiled.ok, compiled.ok ? '' : JSON.stringify(compiled.diagnostics));
  const model = compiled.products.find((p) => p.kind === 'model');
  const structure = compiled.products.find((p) => p.kind === 'structure');
  assert.ok(model?.kind === 'model' && structure?.kind === 'structure');
  assert.deepEqual(model.look, worldLook);
  assert.deepEqual(structure.look, worldLook);

  // Bare std preset id resolves identically to `look { preset = golden_hour; }`.
  const bareWorld = parseWorldSource(
    WORLD_TEMPLATE('look { preset = golden_hour; }'),
    'bare.ashfox',
  );
  const bareFromBlock = testWorldLook(bareWorld, 'bare.ashfox');
  const bareFromId = resolveLook('golden_hour', 'bare.ashfox', readRepoOrExtra(new Map())).look;
  assert.deepEqual(bareFromId, bareFromBlock);

  // Imported user design preset resolves identically across world, structure, and model.
  const customModule = buildCustomLookModule();
  const customImport = 'import "./custom_look.ashfox" as custom;';
  const customLookBlock = 'look { preset = custom.StudioLook; sun_elevation = 35deg; }';
  const worldCustom = parseWorldSource(
    WORLD_TEMPLATE(customLookBlock, customImport),
    'probe.ashfox',
  );
  const worldCustomLook = testWorldLook(
    worldCustom,
    'probe.ashfox',
    new Map([['custom_look.ashfox', customModule]]),
  );
  const parsedCfg = JSON.parse(cfg) as {
    packages: Array<{
      root: string;
      manifest: { entries: readonly unknown[]; modules: Array<{ subpath: string; path: string }> };
    }>;
  };
  const customCfg = JSON.stringify({
    ...parsedCfg,
    packages: parsedCfg.packages.map((pkg) =>
      pkg.manifest.entries.length === 0
        ? pkg
        : {
            ...pkg,
            manifest: {
              ...pkg.manifest,
              modules: [
                ...pkg.manifest.modules,
                { subpath: './custom_look', path: 'custom_look.ashfox' },
              ],
            },
          },
    ),
  });
  const customFiles = [
    ...injectIntoAsset(files, customLookBlock, customImport),
    ...parsedCfg.packages
      .filter((pkg) => pkg.manifest.entries.length > 0)
      .map((pkg) => ({
        path: path.posix.join(pkg.root, 'custom_look.ashfox'),
        source: customModule,
      })),
  ];
  const compiledCustom = compileDirectoryWorkspace(customCfg, customFiles, libraries);
  assert.ok(compiledCustom.ok, compiledCustom.ok ? '' : JSON.stringify(compiledCustom.diagnostics));
  const customModel = compiledCustom.products.find((p) => p.kind === 'model');
  const customStructure = compiledCustom.products.find((p) => p.kind === 'structure');
  assert.ok(customModel?.kind === 'model' && customStructure?.kind === 'structure');
  assert.deepEqual(customModel.look, worldCustomLook);
  assert.deepEqual(customStructure.look, worldCustomLook);
};

const captureAssetError = (source: string, file: string): string => {
  const parsed = parseAssetSource(source, file);
  assert.equal(parsed.unit, null);
  assert.ok(parsed.diagnostics.length > 0, 'Expected asset parse diagnostic.');
  return parsed.diagnostics[0]!.message;
};

const testErrorParity = (): void => {
  const badPresetBlock = 'look { preset = no_such_preset; }';
  const bindError = (look: Parameters<typeof resolveLook>[0], file: string) =>
    normalizeError(captureError(() => resolveLook(look, file, readRepoOrExtra(new Map()))));
  const worldPresetErr = bindError(
    parseWorldSource(WORLD_TEMPLATE(badPresetBlock), 'w.ashfox').look,
    'w.ashfox',
  );
  const structure = parseStructureSource(STRUCTURE_TEMPLATE(badPresetBlock), 's.ashfox');
  assert.ok(structure.look);
  const structPresetErr = bindError(structure.look, 's.ashfox');
  const model = parseAssetSource(MODEL_TEMPLATE(badPresetBlock), 'm.ashfox');
  assert.ok(model.unit?.kind === 'asset', JSON.stringify(model.diagnostics));
  const modelPresetErr = bindError(model.unit.look, 'm.ashfox');
  assert.match(worldPresetErr, /NoSuchPreset/);
  assert.equal(structPresetErr, worldPresetErr);
  assert.equal(modelPresetErr, worldPresetErr);

  const bareErr = normalizeError(
    captureError(() =>
      resolveLook('no_such_preset' as LookPresetId, 'b.ashfox', readRepoOrExtra(new Map())),
    ),
  );
  assert.equal(bareErr, worldPresetErr);

  const badKeyBlock = 'look { preset = sunlit_voxel; bogus_override = 1; }';
  const worldKeyErr = normalizeError(
    captureError(() => parseWorldSource(WORLD_TEMPLATE(badKeyBlock), 'w.ashfox')),
  );
  const structKeyErr = normalizeError(
    captureError(() => parseStructureSource(STRUCTURE_TEMPLATE(badKeyBlock), 's.ashfox')),
  );
  const modelKeyErr = normalizeError(captureAssetError(MODEL_TEMPLATE(badKeyBlock), 'm.ashfox'));
  assert.equal(structKeyErr, worldKeyErr);
  assert.equal(modelKeyErr, worldKeyErr);

  const validLook = resolveLook('sunlit_voxel', 'v.ashfox', readRepoOrExtra(new Map())).look;
  assert.throws(() => readResolvedLook({ ...validLook, backdrop: 'studio' }), /unknown field/);
  assert.throws(() => readResolvedLook({ ...validLook, bogus: 1 }), /unknown field/);
  assert.throws(
    () => readResolvedLook({ ...validLook, fog: { ...validLook.fog, extra: 1 } }),
    /unknown field/,
  );
  assert.throws(() => readResolvedLook({ ...validLook, preset: '' }), /preset/);
  assert.throws(() => readResolvedLook({ ...validLook, anchorStage: 'bogus' }), /anchorStage/);
  assert.throws(
    () =>
      withLookExtras(
        { asset: { version: '2.0', generator: 'test' }, scene: 0, scenes: [], nodes: [] },
        { ...validLook, backdrop: 1 } as never,
      ),
    /unknown field/,
  );
};

const walkTsFiles = (dir: string, out: string[] = []): string[] => {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) walkTsFiles(full, out);
    else if (entry.name.endsWith('.ts')) out.push(full);
  }
  return out;
};

const testSingleParserAndResolver = (): void => {
  const srcRoot = path.resolve(__dirname, '../../src');
  const files = walkTsFiles(srcRoot);
  const parsers: string[] = [];
  const resolvers: string[] = [];
  const legacy: string[] = [];
  for (const file of files) {
    const text = fs.readFileSync(file, 'utf8');
    const rel = path.relative(srcRoot, file).replace(/\\/gu, '/');
    if (/\bexport const parseLookBlock\b/u.test(text)) parsers.push(rel);
    if (/\bexport const resolveLook\b/u.test(text)) resolvers.push(rel);
    if (/\bresolveWorldLook\b/u.test(text)) legacy.push(rel);
  }
  assert.deepEqual(parsers, ['project/directory/lookDecl.ts']);
  assert.deepEqual(resolvers, ['compiler/look/resolve.ts']);
  assert.deepEqual(legacy, []);
};

testEqualLookAcrossKinds();
testErrorParity();
testSingleParserAndResolver();
globalThis.__ashfoxEngineTestPromises?.push(testDefaultLookAndGlbInvariance());

for (const [assignment, literal] of [
  ['sun_elevation = 50%;', '50%'],
  ['sun_azimuth = 2u;', '2u'],
  ['fog_density = 2u;', '2u'],
  ['fog_density = -1;', '-1'],
  ['clouds { coverage = 101%; }', '101%'],
  ['clouds { coverage = 2b; }', '2b'],
  ['clouds { altitude = 50%; }', '50%'],
  ['clouds { altitude = 3deg; }', '3deg'],
] as const) {
  const block = `look { preset = golden_hour; ${assignment} }`;
  for (const [template, parse] of [
    [WORLD_TEMPLATE, parseWorldSource],
    [STRUCTURE_TEMPLATE, parseStructureSource],
  ] as const) {
    const source = template(block);
    assert.throws(
      () => parse(source, 'probe.ashfox'),
      (error: { detail: { span: { start: { offset: number } } } }) =>
        error.detail.span.start.offset === source.indexOf(literal),
    );
  }
  const model = MODEL_TEMPLATE(block);
  assert.equal(
    parseAssetSource(model, 'probe.ashfox').diagnostics[0]?.span?.start.offset,
    model.indexOf(literal),
  );
}
for (const literal of ['0.5', '50%']) {
  const look = parseWorldSource(
    WORLD_TEMPLATE(
      `look {preset = golden_hour; sun_elevation = 0; fog_density = ${literal}; clouds { altitude = 12u; coverage = ${literal}; } }`,
    ),
    'probe.ashfox',
  ).look;
  assert.equal(look.fogDensity, 0.5);
  assert.deepEqual(look.clouds, { altitude: 12, coverage: 0.5 });
}

// Opaque hex normalization, translucent/malformed color rejection and wire/manifest guards.
{
  const file = 'probe.ashfox';
  const moduleFile = virtualLibraryLogicalPath(lookSpec);
  const preset = STD_LOOK_LIBRARY.get(lookSpec)!;
  const world = (override: string) =>
    `ashfox 1 world probe { look { preset = sunlit_voxel; ${override} } terrain { size = 64u; chunk_size = 64u; seed = 5; hydrology { rivers = 0; lakes = false; } } region core { landform = continent; at = (0, 0); radius = 24; elevation = 12; climate = temperate; } }`;
  const design = (v: string) => preset.replace('fog_color = #cfe4f7;', `fog_color = ${v};`);
  const inline = (v: string) => world(`fog_color = ${v};`);
  const resolve = (src: string, mod: string) =>
    resolveLook(parseWorldSource(src, file).look, file, (l) =>
      l === INDEX_PATH ? INDEX_SOURCE : mod,
    ).look;
  for (const v of ['#ff0000', '#FF0000ff', '"#Ff0000"', '"#ff0000Ff"']) {
    for (const look of [resolve(world(''), design(v)), resolve(inline(v), preset)]) {
      const decoded = readResolvedLook(JSON.parse(JSON.stringify(look)));
      assert.equal(decoded.fog.color, '#ff0000');
      const stage = resolveWorldAtmoStage({
        defaultStage: decoded.anchorStage,
        timeStages: deriveTimeStages(decoded),
      });
      assert.equal(stage.horizonColor, '#cfe4f7');
      assert.equal(stage.fogColor, '#f0494f');
    }
  }
  assert.deepEqual(
    resolve(world(''), preset.replace('#3f78c8', '"#01aB23FF"')).sky.zenithRgb,
    [1, 171, 35],
  );
  const reject = (src: string, mod: string, v: string, owner: string) => {
    assert.throws(
      () => resolve(src, mod),
      (err: unknown) => {
        assert.ok(
          err instanceof WorldInputError &&
            err.detail.file === owner &&
            /opaque/.test(err.detail.expected),
        );
        const s = err.detail.span!;
        assert.equal((owner === file ? src : mod).slice(s.start.offset, s.end.offset), v);
        return true;
      },
    );
  };
  for (const v of ['#123456fe', '"#12345600"', '"#12345g"']) {
    reject(inline(v), preset, v, file);
    reject(inline('#ffffff'), design(v), v, moduleFile);
    reject(world(''), preset.replace('#3f78c8', v), v, moduleFile);
  }
  const product = compileWithStdLook(parseWorldSource(inline('#FF0000FF'), file));
  const manifest = readWorldManifest(JSON.parse(buildWorldManifestJson(product, [], false, [])));
  assert.equal(manifest.atmosphere?.fogColor, '#ff0000');
  for (const color of ['#ff0000ff', 'ff0000', '#abc', '#zz0000', '']) {
    assert.throws(
      () => readResolvedLook({ ...product.look, fog: { ...product.look.fog, color } }),
      /look.fog.color/,
    );
    assert.throws(
      () =>
        readWorldManifest({ ...manifest, atmosphere: { ...manifest.atmosphere, fogColor: color } }),
      /atmosphere.fogColor/,
    );
    for (const key of ['skyColor', 'horizonColor', 'fogColor']) {
      const worldState = { timeStages: [{ stage: 'noon', [key]: color }] };
      assert.throws(() => readWorldManifest({ ...manifest, worldState }), /timeStages/);
      assert.throws(() => resolveWorldAtmoStage(worldState), /#RRGGBB/);
    }
  }
}

// Look decimal literal precision, tie-to-even rounding and finite-range checks.
{
  const readLook = createLookDesignReader();
  const file = virtualLibraryLogicalPath(lookSpec);
  const source = STD_LOOK_LIBRARY.get(lookSpec)!;
  const coverage = (lit: string) =>
    readLook(
      source.replace('cloud_coverage = 0.32;', `cloud_coverage = ${lit};`),
      file,
      'SunlitVoxel',
      (e, a) => assert.fail(`Expected ${e}, got ${a}`),
    ).num('cloud_coverage');
  const zeros = '0'.repeat(308);
  for (const [lit, expected] of [
    [`0.1${zeros}`, coverage('0.1')],
    [`0.9${zeros}`, 0.9],
    [`0.9${zeros}1`, 0.9],
    [`10.${zeros}00%`, 0.1],
    [`1.${zeros}0`, 1],
    [`0.${'0'.repeat(323)}5`, Number.MIN_VALUE],
    [`0.${'0'.repeat(323)}2`, 0],
    ['0.500000000000000055511151231257827021181583404541015625', 0.5],
    ['0.500000000000000166533453693773481063544750213623046875', 0.5000000000000002],
  ] as const) {
    assert.equal(coverage(lit), expected, lit);
  }
  for (const [lit, expected, actual] of [
    [`-0.1${zeros}`, 'in [0, 1]', '-0.1'],
    [`1.1${zeros}`, 'in [0, 1]', '1.1'],
    [String((1n << 1024n) - (1n << 971n)), 'in [0, 1]', String(Number.MAX_VALUE)],
    [String((1n << 1024n) - (1n << 970n)), 'finite number', 'Infinity'],
    [`1${zeros}0`, 'finite number', 'Infinity'],
  ] as const) {
    assert.throws(
      () => coverage(lit),
      (err: unknown) =>
        err instanceof WorldInputError &&
        err.detail.file === file &&
        err.detail.expected === `SunlitVoxel.cloud_coverage ${expected}` &&
        err.detail.actual === actual,
    );
  }
}

// Look anchor stages & world time stage contract parity.
{
  const world = parseWorldSource(
    'ashfox 1 world prism { import "./prism.ashfox" as spectrum; terrain { size = 64u; chunk_size = 64u; seed = 2; } region core { landform = continent; at = (0, 0); radius = 24; elevation = 12; climate = temperate; } look { preset = spectrum.PrismVeil; sun_elevation = 37deg; } }',
    'entry.ashfox',
  );
  const src = expressionFields(
    STD_LOOK_SOURCE.replaceAll(' : look_preset', '').replace(
      'export design SunlitVoxel',
      'export design PrismVeil',
    ),
  );
  const resolveAnchor = (name: string) =>
    testWorldLook(
      world,
      'entry.ashfox',
      new Map([
        [
          'prism.ashfox',
          src.replace('anchor_stage: string = "noon";', `anchor_stage: string = "${name}";`),
        ],
      ]),
    );
  const manifest = (defaultStage: unknown, timeStages: readonly unknown[]) => ({
    schemaVersion: WORLD_MANIFEST_SCHEMA_VERSION,
    id: 'prism',
    size: 64,
    chunkSize: 64,
    chunksPerAxis: 1,
    seaLevel: 0,
    heightMin: 0,
    heightMax: 1,
    heightBin: {
      layout: 'column_top_u16',
      samplesPerAxis: 65,
      spacing: 1,
      decodeMin: 0,
      decodeMax: 1,
    },
    chunks: [{ cx: 0, cz: 0 }],
    worldState: { defaultStage, timeStages },
  });
  const expectedStages = ['dawn', 'noon', 'golden_hour', 'night'] as const;
  const anchors: typeof expectedStages = LOOK_ANCHOR_STAGES satisfies readonly WorldTimeStage[];
  const stages: typeof expectedStages = WORLD_TIME_STAGES satisfies readonly LookAnchorStage[];
  assert.strictEqual(anchors, stages);
  assert.deepEqual(stages, expectedStages);
  assert.deepEqual(
    [AMBIENT_STAGE_BITS.day, AMBIENT_STAGE_BITS.dusk, AMBIENT_STAGE_BITS.all],
    [3, 4, 15],
  );
  assert.deepEqual(
    stages.map((n) => AMBIENT_STAGE_BITS[n]),
    [1, 2, 4, 8],
  );
  for (const [index, stage] of stages.entries()) {
    assert.ok(isWorldTimeStage(stage));
    const look = resolveAnchor(stage);
    assert.equal(look.anchorStage, stage);
    const decoded = readResolvedLook(JSON.parse(JSON.stringify(look)));
    assert.deepEqual(decoded, look);
    const cycle = deriveTimeStages(decoded);
    assert.deepEqual(
      cycle.map((e) => e.stage),
      stages,
    );
    assert.equal(cycle[index]!.sunElevationDeg, 37);
    assert.equal(cycle[index]!.fogDensity, look.fog.density);
    const doc = manifest(stage, cycle);
    assert.deepEqual(readWorldManifest(JSON.parse(JSON.stringify(doc))), doc);
  }
  const valid = resolveAnchor('night');
  for (const invalid of ['day', 'dusk', 'all', 'twilight', 'NOON', 'night ', '', null, 0]) {
    assert.equal(isWorldTimeStage(invalid), false);
    if (typeof invalid === 'string') assert.throws(() => resolveAnchor(invalid), /anchor_stage/);
    assert.throws(() => readResolvedLook({ ...valid, anchorStage: invalid }), /anchorStage/);
    assert.throws(() => readWorldManifest(manifest(invalid, [])), /defaultStage/);
    assert.throws(
      () => readWorldManifest(manifest('night', [{ stage: 'night' }, { stage: invalid }])),
      /timeStages\[1\]/,
    );
  }
}
