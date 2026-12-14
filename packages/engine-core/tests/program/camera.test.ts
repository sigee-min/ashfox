import { lookSpec, cameraSpec, STD_INDEX, INDEX_PATH, INDEX_SOURCE } from '../support/defaults';
import { parsePreviewTokens } from '../../src/project/program/asset/preview';
import { lexProgramSource } from '../../src/project/program/syntax/lex';
import { mock } from 'node:test';
const sourceLexer: typeof import('../../src/project/source/lexer') = require('../../src/project/source/lexer');
import {
  compileModelGlbBytes,
  compiledModelToProjectDocument,
  buildStructureGlbBytes,
  parseGlbContainer,
} from '../../src';
import type { GltfDocument } from '../../src/export/targets/gltf/contract';
import {
  loadShowcaseWorkspaceCached,
  loadSlicedShowcaseWorkspace,
  loadStdLibsCached,
} from '../support/showcasecache';
import assert from 'node:assert/strict';
import path from 'node:path';
import {
  CAMERA_PRESET_IDS,
  readCameraOverrides,
  readResolvedCamera,
} from '../../../../packages/library/sdk/spec/camera';
import { LOOK_QUALITY_TIERS } from '../../../../packages/library/sdk/spec/look';
import { readWorldManifest } from '../../../../packages/library/sdk/spec/worldManifest';
import { createCameraLookup } from '../../src/compiler/directory/resources';
import { resolveLook } from '../../src/compiler/look/resolve';
import { createCameraResolver } from '../../src/compiler/camera/resolve';
import { resolveCameraViews, resolveWorldCameraViews } from '../../src/compiler/camera/views';
import { buildWorldManifestJson } from '../../src/export/targets/gltf/world/worldChunk';
import { parseWorldSource } from '../../src/project/world';
import { inspectNativeSource } from '../../src/project/directory/source';
import { readDirectoryWorkspace } from '../../src/project/directory/read';
import { parseAssetSource } from '../../src/project/program/asset/parse';
import { parseStructureSource } from '../../src/project/structure';
import { SourceFailureError } from '../../src/project/source/failure';
import {
  virtualLibraryLogicalPath,
  virtualLibrarySpecifierFromPath,
} from '../../src/project/stdlib/resolve';
import { validateSinglePreview } from '../../src/project/directory/previewDecl';
import { compileWithStdLook, testWorldContext } from '../support/look';
import {
  compileEntries,
  countResolvers,
  getCameraStdSource,
  testCameraResolver,
  compileDirectoryWorkspace,
} from '../support/camera';
const resolver = testCameraResolver();
const world = (body: string) => `ashfox 1
world camera_probe {
  terrain { size = 64u; chunk_size = 64u; seed = 2; }
  region core { landform = continent; at = (0, 0); radius = 24; elevation = 12; climate = temperate; }
  ${body}
}`;
for (const preset of CAMERA_PRESET_IDS) {
  const camera = resolver.resolve('world_spawn', 1.25, { preset });
  assert.equal(camera.preset, preset);
  assert.equal(camera.viewKind, 'world_spawn');
  assert.equal(camera.exposure.exposureEv, 1.25);
  assert.ok(camera.maxCocPx <= 12);
  assert.deepEqual(readResolvedCamera(JSON.parse(JSON.stringify(camera))), camera);
}
assert.equal(
  resolver.resolve('world_spawn', 0, { preset: 'fixed_exposure' }).exposure.mode,
  'manual',
);
assert.equal(resolver.resolve('world_spawn', 0).exposure.mode, 'auto');
assert.deepEqual(
  Object.values(LOOK_QUALITY_TIERS).map((tier) => [
    tier.dofScale,
    tier.dofTaps,
    tier.exposureMeterScale,
  ]),
  [
    [0.5, 48, 1 / 16],
    [0.5, 32, 1 / 16],
    [0.25, 16, 1 / 32],
    [0, 0, 1 / 32],
  ],
);
{
  const source = getCameraStdSource();
  const file = virtualLibraryLogicalPath(cameraSpec);
  const reject = (input: string, message: string, start: number, end: number) => {
    assert.throws(
      () => createCameraResolver(input, file),
      (error: unknown) => {
        assert.ok(error instanceof SourceFailureError);
        const diagnostic = error.diagnostics[0];
        assert.equal(diagnostic.file, file);
        assert.equal(diagnostic.message, message);
        const span = diagnostic.location?.span;
        assert.equal(span?.start.offset, start);
        assert.equal(span?.end.offset, end);
        return true;
      },
    );
  };
  const offset = source.length;
  reject(source + '\u0001\u0002', 'Unexpected character "\u0001".', offset, offset + 1);
  // The 20,000-code-unit guard normally fires before the parser can see 32,001 tokens.
  const lengthGuard = mock.getter(sourceLexer, 'sourceLengthDiagnostic', () => () => null);
  try {
    const input = ';'.repeat(32_000); // Plus EOF.
    reject(input, 'Source contains too many tokens.', 0, input.length);
  } finally {
    lengthGuard.mock.restore();
  }
}
const testCameraValidation = (): void => {
  assert.throws(
    () =>
      createCameraResolver(
        getCameraStdSource().replace('max_coc_px: ratio = 0;', 'max_coc_px: ratio = 12.01;'),
        virtualLibraryLogicalPath(cameraSpec),
      ),
    /maxCocPx/,
  );
  const edge = createCameraResolver(
    getCameraStdSource().replace('max_coc_px: ratio = 0;', 'max_coc_px: ratio = 12;'),
    virtualLibraryLogicalPath(cameraSpec),
  );
  assert.equal(edge.resolve('world_spawn', 0).maxCocPx, 12);
  assert.throws(
    () =>
      createCameraResolver(
        getCameraStdSource().replace('max_coc_px:', 'unknown_key:'),
        virtualLibraryLogicalPath(cameraSpec),
      ),
    /Unknown camera field/,
  );
  assert.throws(
    () => parseWorldSource(world('preview bad { fov = 64; }'), 'legacy.ashfox'),
    /camera \{ fov =/,
  );
  assert.throws(
    () => parseWorldSource(world('camera { bogus = 1; }'), 'bad.ashfox'),
    /Unknown camera field/,
  );
  assert.throws(() => parseWorldSource(world('camera { fov = 111; }'), 'bad.ashfox'), /fov/);
  assert.throws(() => parseWorldSource(world('camera { fov = 14; }'), 'bad.ashfox'), /fov/);
  assert.throws(
    () => parseWorldSource(world('camera { focus = subject; focus = distance; }'), 'bad.ashfox'),
    /Duplicate camera field/,
  );
  assert.throws(() => parseWorldSource(world('camera {} camera {}'), 'bad.ashfox'), /duplicate/i);
  assert.throws(
    () =>
      validateSinglePreview(
        'world',
        { name: 'bad', properties: { fov: 64 } },
        new Set(),
        'legacy.ashfox',
      ),
    /camera \{ fov =/,
  );
  const record = resolver.resolve('model', -2, { ev_compensation: 0.5 });
  assert.throws(() => readResolvedCamera({ ...record, invalid: 1 }), /unknown field/);
  assert.throws(
    () => readResolvedCamera({ ...record, exposure: { ...record.exposure, invalid: 1 } }),
    /unknown field/,
  );
  assert.throws(
    () => readResolvedCamera({ ...record, exposure: { ...record.exposure, targetEv: 10 } }),
    /targetEv/,
  );
};
testCameraValidation();
for (const ev of [1024, -1024, Number.MAX_VALUE, -Number.MAX_VALUE]) {
  assert.throws(() => readCameraOverrides({ ev_compensation: ev }), /camera.ev_compensation/);
  assert.throws(() => resolver.resolve('world_spawn', ev), /targetEv/);
  const camera = resolver.resolve('world_spawn', 0);
  const exposure = { ...camera.exposure, evCompensation: ev, targetEv: ev };
  assert.throws(() => readResolvedCamera({ ...camera, exposure }), /targetEv/);
  assert.throws(() => resolver.resolve('world_spawn', 0, { min_ev: ev, max_ev: ev }), /targetEv/);
}
for (const [base, sign] of [
  [126, 1],
  [-125, -1],
] as const) {
  const fixed = { preset: 'fixed_exposure', ev_compensation: sign } as const;
  const camera = resolver.resolve('world_spawn', base, fixed);
  assert.equal(camera.exposure.targetEv, base + sign);
  assert.deepEqual(readResolvedCamera(JSON.parse(JSON.stringify(camera))), camera);
  assert.throws(() => resolver.resolve('world_spawn', base + sign * 0.01, fixed), /targetEv/);
  const auto = { min_ev: -0.5, max_ev: 0.5, ev_compensation: sign * 0.5 };
  const adapted = resolver.resolve('world_spawn', base, auto);
  assert.equal(adapted.exposure.targetEv, base + sign * 0.5);
  assert.throws(
    () => resolver.resolve('world_spawn', base + sign * 0.01, auto),
    sign > 0 ? /maxEv/ : /minEv/,
  );
}
const testWorldRecords = (): void => {
  const unit = parseWorldSource(
    world(`
    camera { preset = fixed_exposure; ev_compensation = -0.5; fov = 15; }
    preview low { camera { fov = 110; focus = distance; distance = 10; } }
    preview high { camera { preset = cinematic_vista; } }
  `),
    'test.ashfox',
  );
  const product = compileWithStdLook(unit);
  const views = product.cameraViews;
  assert.equal(views.camera.fov, 15);
  assert.equal(views.camera.exposure.mode, 'manual');
  assert.equal(views.camera.exposure.exposureEv, product.look.exposureEv);
  assert.equal(views.camera.exposure.targetEv, product.look.exposureEv - 0.5);
  assert.equal(views.previews[0]?.camera.fov, 110);
  assert.equal(views.previews[0]?.camera.viewKind, 'world_preview');
  assert.equal(views.previews[0]?.camera.focus, 'distance');
  assert.equal(views.previews[1]?.camera.preset, 'cinematic_vista');
  const json = buildWorldManifestJson(product, [], false, []);
  assert.equal(buildWorldManifestJson(product, [], false, []), json);
  const manifest = JSON.parse(json);
  assert.deepEqual(manifest.cameraSpawn.camera, views.camera);
  assert.equal(manifest.cameraSpawn.fovDeg, 15);
  assert.deepEqual(readWorldManifest(manifest).previews, views.previews);
  assert.throws(
    () =>
      readWorldManifest({
        ...manifest,
        cameraSpawn: { ...manifest.cameraSpawn, camera: { ...views.camera, invalid: 1 } },
      }),
    /unknown field/,
  );
};
testWorldRecords();
const testShowcaseViews = (): void => {
  const { cfg: config, files } = loadShowcaseWorkspaceCached();
  const cfg = readDirectoryWorkspace(config);
  const sources = new Map(files.map(({ path, source }) => [path, source]));
  const libraries = loadStdLibsCached();
  const readSource = (path: string) => {
    const spec = virtualLibrarySpecifierFromPath(path);
    return spec ? libraries.get(spec) : sources.get(path);
  };
  const presets = { world: 'natural_eye', model: 'product_studio', structure: 'street_level' };
  const counts = new Map<string, number>();
  for (const pkg of cfg.packages) {
    for (const entry of pkg.manifest.entries) {
      const file = path.posix.join(pkg.root, entry.path);
      const source = sources.get(file);
      assert.ok(source, file);
      const meta = inspectNativeSource(source, file);
      if (meta.kind !== 'world' && meta.kind !== 'model' && meta.kind !== 'structure') continue;
      assert.ok(meta.imports.includes(STD_INDEX), file);
      const unit =
        meta.kind === 'world'
          ? parseWorldSource(source, file)
          : meta.kind === 'structure'
            ? parseStructureSource(source, file)
            : parseAssetSource(source, file).unit;
      assert.ok(unit && 'previews' in unit, file);
      const kind = unit.kind === 'structure' ? 'structure' : 'model';
      const views =
        unit.kind === 'world'
          ? resolveWorldCameraViews(unit, testWorldContext(unit, file))
          : resolveCameraViews(
              resolver,
              kind,
              resolveLook(unit.look!, file, readSource).look,
              unit.previews,
              file,
            );
      assert.equal(views.camera.preset, presets[meta.kind], file);
      assert.equal(views.previews.length, unit.previews.length, file);
      for (const preview of views.previews) readResolvedCamera(preview.camera);
      counts.set(meta.kind, (counts.get(meta.kind) ?? 0) + 1);
    }
  }
  for (const kind of ['world', 'model', 'structure']) assert.ok((counts.get(kind) ?? 0) >= 2, kind);
};
testShowcaseViews();

const testDirectoryCameras = () => {
  const structures = ['hall', 'shed'].map((name) => ({
    name,
    folder: 'structures',
    source: `ashfox 1
structure ${name} {
  size = (8b, 6b, 4b);
  data_version = 3955;
  palette { stone = "minecraft:stone_bricks"; }
  box { from = (0b, 0b, 0b); to = (7b, 0b, 3b); block = stone; }
}`,
  }));
  const worlds = ['isle', 'vale'].map((name) => ({
    name,
    folder: 'worlds',
    source: world('').replace('camera_probe', name),
  }));
  const libraries = new Map(loadStdLibsCached());
  const entries = [...structures, ...worlds];
  const compiled = countResolvers(() => compileEntries(entries, libraries), 1);
  assert.ok(compiled.ok, compiled.ok ? '' : JSON.stringify(compiled.diagnostics));
  assert.equal(compiled.products.length, 4);
  libraries.set(cameraSpec, getCameraStdSource() + '\n');
  const edited = countResolvers(() => compileEntries(structures, libraries), 1);
  assert.ok(edited.ok, edited.ok ? '' : JSON.stringify(edited.diagnostics));
  const byPath = new Map(compiled.products.map((entry) => [entry.sourcePath, entry]));
  for (const product of edited.products) {
    const previous = byPath.get(product.sourcePath);
    assert.ok(previous?.kind === 'structure' && product.kind === 'structure');
    assert.notEqual(product.closureHash, previous.closureHash);
    assert.deepEqual(product.camera, previous.camera);
  }
  libraries.delete(cameraSpec);
  const missing = compileEntries(structures, libraries);
  assert.ok(!missing.ok);
  assert.equal(missing.diagnostics[0]!.file, virtualLibraryLogicalPath(cameraSpec));
  assert.match(missing.diagnostics[0]!.message, /Missing implicit camera module/);
  const sprite = {
    name: 'grass',
    folder: 'sprites',
    source: `ashfox 1
sprite grass {
  export material leaf { ramp { mode = auto; base = #509a44; preset = organic; } }
  profile = tile; canvas = (64px, 64px);
  export material grass { ramp { mode = auto; base = #419a4a; preset = organic; } }
  fill base { material = grass; pattern dither { mode = bayer; density = 0.5; to_material = leaf; } }
}`,
  };
  const noCamera = countResolvers(() => compileEntries([sprite], libraries), 0);
  assert.ok(noCamera.ok, noCamera.ok ? '' : JSON.stringify(noCamera.diagnostics));
};
testDirectoryCameras();

countResolvers(() => {
  const lookup = createCameraLookup();
  const original = getCameraStdSource();
  const changed = original.replace('max_coc_px: ratio = 0;', 'max_coc_px: ratio = 12;');
  const files = (source: string) => {
    const path = virtualLibraryLogicalPath(cameraSpec);
    return new Map([
      [path, { path, source }],
      [INDEX_PATH, { path: INDEX_PATH, source: INDEX_SOURCE }],
    ]);
  };
  const first = lookup(files(original));
  assert.equal(first.resolve('world_spawn', 0).maxCocPx, 0);
  assert.equal(lookup(files(changed)).resolve('world_spawn', 0).maxCocPx, 12);
  assert.equal(lookup(files(original)), first);
  assert.notEqual(createCameraLookup()(files(original)), first);
}, 3);

const testWorldExposure = (body: string, libraries: ReadonlyMap<string, string>, ev: number) => {
  const worlds = compileEntries(
    [{ name: 'camera_probe', folder: 'worlds', source: world(body) }],
    libraries,
  );
  assert.ok(worlds.ok, worlds.ok ? '' : JSON.stringify(worlds.diagnostics));
  const product = worlds.products[0];
  assert.ok(product?.kind === 'world');
  const { cameraViews } = product.world;
  assert.equal(product.world.look.exposureEv, ev);
  assert.equal(cameraViews.camera.exposure.targetEv, ev);
  assert.equal(cameraViews.previews[0]?.camera.exposure.targetEv, ev + 0.25);
};

const cameraWorkspace = loadSlicedShowcaseWorkspace({
  models: ['tideline_heron'],
  structures: ['tidal_observatory'],
});
const testAssetGlbs = async (preset: string, ev: number): Promise<void> => {
  const look = `look { preset = ${preset}; }`;
  const probe = 'preview camera_probe { camera { fov = 60; ev_compensation = 0.25; } }';
  const libraries = new Map(loadStdLibsCached());
  if (ev < 0)
    libraries.set(
      lookSpec,
      libraries.get(lookSpec)!.replace('exposure_ev: ratio = 0.6;', 'exposure_ev: ratio = -0.6;'),
    );
  testWorldExposure(look + probe, libraries, ev);
  const { cfg, files } = cameraWorkspace;
  const withPreview = files.map((file) => ({
    ...file,
    source: /(?:model tideline_heron|structure tidal_observatory)\s*\{/.test(file.source)
      ? file.source.replace(/\}\s*$/, `${look}\n${probe}\n}`)
      : file.source,
  }));
  const compiled = countResolvers(() => compileDirectoryWorkspace(cfg, withPreview, libraries), 1);
  assert.ok(compiled.ok, compiled.ok ? '' : JSON.stringify(compiled.diagnostics));
  const model = compiled.products.find((product) => product.kind === 'model');
  const structure = compiled.products.find((product) => product.kind === 'structure');
  assert.ok(model?.kind === 'model' && structure?.kind === 'structure');
  assert.equal(model.camera.viewKind, 'model');
  assert.equal(structure.camera.viewKind, 'structure');
  for (const asset of [model, structure]) {
    assert.equal(asset.look.exposureEv, ev);
    assert.equal(asset.camera.exposure.exposureEv, ev);
    assert.equal(asset.camera.exposure.targetEv, ev);
    const previews = asset.declarations.previews;
    assert.ok(previews.some((p) => p.name === 'camera_probe'));
    for (const { name, resolvedCamera } of previews) {
      assert.equal(resolvedCamera?.exposure.exposureEv, ev);
      assert.equal(resolvedCamera?.exposure.targetEv, name === 'camera_probe' ? ev + 0.25 : ev);
      if (name === 'camera_probe') assert.equal(resolvedCamera?.fov, 60);
    }
  }
  const modelGlb = await compileModelGlbBytes(compiledModelToProjectDocument(model.model), {
    camera: model.camera,
    look: model.look,
  });
  const structureGlb = buildStructureGlbBytes(structure.structure, {
    camera: structure.camera,
    look: structure.look,
  });
  for (const [bytes, expected] of [
    [modelGlb, model],
    [structureGlb, structure],
  ] as const) {
    const parsed = parseGlbContainer<GltfDocument>(bytes);
    assert.ok(parsed);
    assert.deepEqual(readResolvedCamera(parsed.gltf.extras?.ashfox?.camera), expected.camera);
    assert.deepEqual(parsed.gltf.extras?.ashfox?.look, expected.look);
  }
};
const testCameraExposure = async () => {
  const { cfg, files } = cameraWorkspace;
  const libraries = loadStdLibsCached();
  const invalid = compileDirectoryWorkspace(
    cfg,
    files,
    new Map([
      ...libraries,
      [
        cameraSpec,
        getCameraStdSource().replace('max_coc_px: ratio = 0;', 'max_coc_px: ratio = 13;'),
      ],
    ]),
  );
  assert.equal(invalid.ok, false);
  assert.match(JSON.stringify(invalid), /maxCocPx/);
  await testAssetGlbs('moonlit_lantern', 0.6);
  await testAssetGlbs('sunlit_voxel', 0);
  await testAssetGlbs('moonlit_lantern', -0.6);
};
globalThis.__ashfoxEngineTestPromises?.push(testCameraExposure());

{
  const parse = (source: string) =>
    parsePreviewTokens(lexProgramSource(source).tokens, 1, 'preview.ashfox').preview;
  for (const block of ['preview { width = 16; }', 'preview named { camera { fov = 60; } }']) {
    for (const match of block.matchAll(/[{}=;]/g)) {
      const index = match.index;
      const broken = block.slice(0, index) + '"' + match[0] + '"' + block.slice(index + 1);
      assert.throws(
        () => parse(broken),
        (err: unknown) =>
          err instanceof SourceFailureError &&
          err.diagnostics[0]?.location?.span?.start.offset === index,
        broken,
      );
    }
  }
  const valid = parse('preview { clip = ";"; camera { fov = 60; } }');
  assert.equal(valid.properties.clip, ';');
  assert.equal(valid.camera?.fov, 60);
}

for (const camera of [
  { fov: 40 },
  { aperture: 8 },
  { distance: 4 },
  { focus: 'subject' as const },
  { max_coc_px: 3 },
]) {
  assert.throws(
    () =>
      validateSinglePreview(
        'world',
        { name: 'top', properties: { camera: 'top' }, camera },
        new Set(),
        'map.ashfox',
      ),
    /Top-down maps/,
  );
}

{
  for (const bad of ['15', '2049', '16.00000000000000001']) {
    const text = `preview { width = ${bad}; }`;
    assert.throws(
      () => parsePreviewTokens(lexProgramSource(text).tokens, 1, 'bad.ashfox'),
      (err: unknown) =>
        err instanceof SourceFailureError &&
        err.diagnostics[0]?.location?.span?.start.offset === text.indexOf(bad),
    );
  }
}
