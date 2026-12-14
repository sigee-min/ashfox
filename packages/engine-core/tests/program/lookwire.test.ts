import { lookSpec } from '../support/defaults';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { type LookPresetId, type ResolvedLook } from '../../../../packages/library/sdk/spec/look';
import { readResolvedLook } from '../../../../packages/library/sdk/spec/lookWire';
import {
  buildStructureGlbBytes,
  compileModelGlbBytes,
  compiledModelToProjectDocument,
  parseGlbContainer,
} from '../../src';
import { resolveLook } from '../../src/compiler/look/resolve';
import type { GltfDocument } from '../../src/export/targets/gltf/contract';
import { withLookExtras } from '../../src/export/targets/gltf/lookExtras';
import { parseAssetSource } from '../../src/project/program/asset/parse';
import { parseStructureSource } from '../../src/project/structure';
import { parseWorldSource } from '../../src/project/world';
import { virtualLibraryLogicalPath } from '../../src/project/stdlib/resolve';
import { compileDirectoryWorkspace } from '../support/camera';
import { testWorldLook } from '../support/look';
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
  palette { a = "minecraft:stone"; }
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
