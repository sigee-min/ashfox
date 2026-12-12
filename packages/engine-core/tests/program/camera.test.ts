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
import { CAMERA_PRESET_IDS, readResolvedCamera } from '../../../../library/sdk/spec/camera';
import { LOOK_QUALITY_TIERS } from '../../../../library/sdk/spec/look';
import { readWorldManifest } from '../../../../library/sdk/spec/worldManifest';
import { createCameraResolver } from '../../src/compiler/camera/resolve';
import { resolveCameraViews } from '../../src/compiler/camera/views';
import { buildWorldManifestJson } from '../../src/export/targets/gltf/world/worldChunk';
import { parseWorldSource } from '../../src/project/world';
import { inspectNativeSource } from '../../src/project/directory/source';
import { readDirectoryWorkspace } from '../../src/project/directory/read';
import { parseAssetSource } from '../../src/project/program/asset/parse';
import { parseStructureSource } from '../../src/project/structure';
import { SourceFailureError } from '../../src/project/source/failure';
import { CAMERA_STD_MODULE, virtualLibraryLogicalPath } from '../../src/project/stdlib/resolve';
import { validateSinglePreview } from '../../src/project/directory/previewDecl';
import { compileWithStdLook } from '../support/look';
import {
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
  const file = virtualLibraryLogicalPath(CAMERA_STD_MODULE);
  const reject = (input: string, message: string, start: number, end: number) => {
    assert.throws(
      () => createCameraResolver(input),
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
      ),
    /maxCocPx/,
  );
  const edge = createCameraResolver(
    getCameraStdSource().replace('max_coc_px: ratio = 0;', 'max_coc_px: ratio = 12;'),
  );
  assert.equal(edge.resolve('world_spawn', 0).maxCocPx, 12);
  assert.throws(
    () => createCameraResolver(getCameraStdSource().replace('max_coc_px:', 'unknown_key:')),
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
  const counts = new Map<string, number>();
  for (const pkg of cfg.packages) {
    for (const entry of pkg.manifest.entries) {
      const file = path.posix.join(pkg.root, entry.path);
      const source = sources.get(file);
      assert.ok(source, file);
      const meta = inspectNativeSource(source, file);
      if (meta.kind !== 'world' && meta.kind !== 'model' && meta.kind !== 'structure') continue;
      assert.ok(meta.imports.includes(CAMERA_STD_MODULE), file);
      const unit =
        meta.kind === 'world'
          ? parseWorldSource(source, file)
          : meta.kind === 'structure'
            ? parseStructureSource(source, file)
            : parseAssetSource(source, file).unit;
      assert.ok(unit && 'previews' in unit, file);
      const overrides = unit.kind === 'world' ? unit.camera : undefined;
      const views = resolveCameraViews(resolver, meta.kind, 0, unit.previews, file, overrides);
      const expected = { world: 'natural_eye', model: 'product_studio', structure: 'street_level' }[
        meta.kind
      ];
      assert.equal(views.camera.preset, expected, file);
      assert.equal(views.previews.length, unit.previews.length, file);
      for (const preview of views.previews) readResolvedCamera(preview.camera);
      counts.set(meta.kind, (counts.get(meta.kind) ?? 0) + 1);
    }
  }
  for (const kind of ['world', 'model', 'structure']) assert.ok((counts.get(kind) ?? 0) >= 2, kind);
};
testShowcaseViews();

const testAssetGlbs = async (): Promise<void> => {
  const { cfg, files } = loadSlicedShowcaseWorkspace({
    models: ['treasure_chest'],
    structures: ['dungeon_gate'],
  });
  const libraries = loadStdLibsCached();
  const withPreview = files.map((file) => ({
    ...file,
    source: /(?:model treasure_chest|structure dungeon_gate)\s*\{/.test(file.source)
      ? file.source.replace(
          /\}\s*$/,
          'preview camera_probe { camera = perspective; camera { fov = 60; } }\n}',
        )
      : file.source,
  }));
  const compiled = compileDirectoryWorkspace(cfg, withPreview, libraries);
  assert.ok(compiled.ok, compiled.ok ? '' : JSON.stringify(compiled.diagnostics));
  const invalid = compileDirectoryWorkspace(
    cfg,
    files,
    new Map([
      ...libraries,
      [
        CAMERA_STD_MODULE,
        getCameraStdSource().replace('max_coc_px: ratio = 0;', 'max_coc_px: ratio = 13;'),
      ],
    ]),
  );
  assert.equal(invalid.ok, false);
  assert.match(JSON.stringify(invalid), /maxCocPx/);
  const model = compiled.products.find((product) => product.kind === 'model');
  const structure = compiled.products.find((product) => product.kind === 'structure');
  assert.ok(model?.kind === 'model' && structure?.kind === 'structure');
  assert.equal(model.camera.viewKind, 'model');
  assert.equal(structure.camera.viewKind, 'structure');
  assert.equal(
    model.declarations.previews.find((p) => p.name === 'camera_probe')?.resolvedCamera?.fov,
    60,
  );
  assert.equal(
    structure.declarations.previews.find((p) => p.name === 'camera_probe')?.resolvedCamera?.fov,
    60,
  );
  const modelGlb = await compileModelGlbBytes(compiledModelToProjectDocument(model.model), {
    camera: model.camera,
  });
  const structureGlb = buildStructureGlbBytes(structure.structure, { camera: structure.camera });
  for (const [bytes, expected] of [
    [modelGlb, model.camera],
    [structureGlb, structure.camera],
  ] as const) {
    const parsed = parseGlbContainer<GltfDocument>(bytes);
    assert.ok(parsed);
    assert.deepEqual(readResolvedCamera(parsed.gltf.extras?.ashfox?.camera), expected);
  }
};
globalThis.__ashfoxEngineTestPromises?.push(testAssetGlbs());
