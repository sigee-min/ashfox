import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { compileNodeBundle, readSnapshot, type CompiledBundle } from '@ashfox/asset-build';
import {
  CACHE_SCHEMA_VERSION,
  validateSpriteEntry,
  type BlobLayout,
} from '../../../../packages/asset-build/src/node/cacheSchema';
import { cacheShape } from '../../../../packages/asset-build/src/node/cacheShape';
import { writeCacheBinary } from '../../../../packages/asset-build/src/node/diskCache';

const TOOLCHAIN = 'sprite-cache-test:1';

const HOOKS_MODULE = `ashfox 1
module hooks_rules {
  export schema UiSlot : anchor {
    field slot : string;
  }
}
`;

const PANEL_SPRITE = `ashfox 1
sprite ui_panel {
  import "std/sprite/ui/panel" as ui;
  import "../module/hooks_rules.ashfox" as hr;
  profile = ui_9slice;
  canvas = (128px, 128px);
  slice = (24px, 24px, 24px, 24px);
  rect outer { x = 4px; y = 4px; width = 120px; height = 120px; radius = 8px; material = ui.scifi_bezel; shade { form = bevel; model = ui_9slice; light = top_left; contrast = 2; bevel_width = 10px; axis = [(4px, 4px), (124px, 124px)]; } }
  rect inner { x = 16px; y = 16px; width = 96px; height = 96px; radius = 4px; material = ui.scifi_slate; shade { form = flat; } }
  circle rivet { cx = 12px; cy = 12px; radius = 4px; material = ui.hud_cyan; shade { form = round; model = emboss; light = top_left; contrast = 2; specular = 2; } mirror = xy; }
  outline edge { mode = sel_out; strength = 2; inner_rim = true; }
  anchor badge : hr.UiSlot { at = (64px, 64px); slot = "center"; }
}
`;

const createWorkspace = (directory: string, targetNames: readonly string[]) => {
  fs.mkdirSync(path.join(directory, 'assets/sprites'), { recursive: true });
  fs.mkdirSync(path.join(directory, 'assets/module'), { recursive: true });
  fs.writeFileSync(path.join(directory, 'assets/module/hooks_rules.ashfox'), HOOKS_MODULE);
  fs.writeFileSync(path.join(directory, 'assets/sprites/ui_panel.ashfox'), PANEL_SPRITE);
  const configPath = path.join(directory, '.ashfoxworkspace');
  fs.writeFileSync(
    configPath,
    JSON.stringify({
      format: 'ashfox-workspace',
      version: 2,
      name: 'sprite-cache-test',
      packages: [
        {
          name: 'sprites',
          root: 'assets/sprites',
          manifest: {
            format: 'ashfox-package',
            version: 1,
            entries: [{ name: 'ui_panel', path: 'ui_panel.ashfox' }],
            modules: [],
            dependencies: [{ name: 'rules' }],
          },
        },
        {
          name: 'rules',
          root: 'assets/module',
          manifest: {
            format: 'ashfox-package',
            version: 1,
            entries: [],
            modules: [{ subpath: './hooks_rules', path: 'hooks_rules.ashfox' }],
            dependencies: [],
          },
        },
      ],
      include: ['assets/**/*.ashfox'],
      ignore: [],
      build: { directory: 'dist/build' },
      exports: targetNames.map((name) => ({
        name,
        entry: { packageName: 'sprites', entryName: 'ui_panel' },
        format: 'png',
        directory: `dist/${name}`,
      })),
    }),
  );
  return readSnapshot(configPath);
};

interface SpriteEnvelope {
  readonly file: string;
  readonly key: string;
  readonly meta: Readonly<Record<string, unknown>>;
  readonly blobs: readonly Uint8Array[];
  readonly bytes: Buffer;
}

const decodeBin = (cacheDir: string, name: string): SpriteEnvelope => {
  const file = path.join(cacheDir, name);
  const bytes = fs.readFileSync(file);
  assert.equal(bytes.toString('ascii', 0, 8), 'ASHFCAC1');
  const metaLen = bytes.readUInt32LE(8);
  const blobCount = bytes.readUInt32LE(12);
  const header = 16 + blobCount * 4;
  let offset = header + metaLen;
  const meta: unknown = JSON.parse(bytes.toString('utf8', header, offset));
  assert.ok(cacheShape.object(meta));
  const blobs = Array.from({ length: blobCount }, (_, idx) => {
    const end = offset + bytes.readUInt32LE(16 + idx * 4);
    const slice = bytes.subarray(offset, end);
    offset = end;
    return slice;
  });
  assert.equal(offset, bytes.length);
  return { file, key: path.basename(name, '.bin'), meta, blobs, bytes };
};

const readSpriteEnvelope = (cacheDir: string): SpriteEnvelope => {
  const sprites = fs
    .readdirSync(cacheDir)
    .filter((name) => name.endsWith('.bin'))
    .map((name) => decodeBin(cacheDir, name))
    .filter((env) => env.meta.productKind === 'sprite');
  assert.equal(sprites.length, 1, `expected 1 sprite cache envelope, found ${sprites.length}`);
  return sprites[0]!;
};

const assertBundleParity = (actual: CompiledBundle, expected: CompiledBundle): void => {
  assert.equal(actual.bundleHash, expected.bundleHash);
  assert.equal(actual.artifacts.length, expected.artifacts.length);
  for (let i = 0; i < actual.artifacts.length; i++) {
    assert.equal(actual.artifacts[i]!.path, expected.artifacts[i]!.path);
    assert.equal(
      Buffer.compare(actual.artifacts[i]!.bytes, expected.artifacts[i]!.bytes),
      0,
      actual.artifacts[i]!.path,
    );
  }
};

const assertTargetArtifacts = (bundle: CompiledBundle, targetNames: readonly string[]): void => {
  const byPath = new Map(bundle.artifacts.map((a) => [a.path, a.bytes]));
  const first = targetNames[0]!;
  for (const suffix of ['.png', '.sprite.json', '.hooks.json'] as const) {
    const reference = byPath.get(`assets/${first}/${first}${suffix}`);
    assert.ok(reference && reference.byteLength > 0, `missing reference ${suffix}`);
    for (const name of targetNames) {
      const actual = byPath.get(`assets/${name}/${name}${suffix}`);
      assert.ok(actual, `missing assets/${name}/${name}${suffix}`);
      assert.equal(Buffer.compare(actual, reference), 0, `${name}${suffix} byte mismatch`);
    }
  }
};

const makeLayout = (blobs: readonly Uint8Array[]): BlobLayout => ({
  count: blobs.length,
  byteLength: (i) => blobs[i]!.byteLength,
  readBlobs: () => blobs,
});

const assertValidatorBoundaries = (envelope: SpriteEnvelope): void => {
  const revision = /^ashfox-disk-cache:v([1-9][0-9]*)$/.exec(CACHE_SCHEMA_VERSION);
  assert.ok(revision);
  assert.equal(Number(revision[1]), 4);
  const layout = makeLayout(envelope.blobs);
  assert.equal(validateSpriteEntry(envelope.meta, layout), true);
  assert.ok(cacheShape.array(cacheShape.object)(envelope.meta.files));
  const files = envelope.meta.files;
  const dup = [files[0]!, files[0]!];
  const badSuffix = [{ ...files[0]!, suffix: '.webp' }, ...files.slice(1)];
  const withoutPng = files.filter((f) => f.suffix !== '.png');
  const withoutSlice = files.filter((f) => f.suffix !== '.sprite.json');
  const zeroBytes = [{ ...files[0]!, byteCount: 0 }, ...files.slice(1)];
  for (const [meta, blobs] of [
    [{ ...envelope.meta, extra: 1 }, envelope.blobs],
    [{ ...envelope.meta, files: [] }, []],
    [{ ...envelope.meta, files: dup }, [envelope.blobs[0]!, envelope.blobs[0]!]],
    [{ ...envelope.meta, files: badSuffix }, envelope.blobs],
    [{ ...envelope.meta, files: withoutPng }, envelope.blobs.slice(1)],
    [{ ...envelope.meta, files: withoutSlice }, [envelope.blobs[0]!, envelope.blobs[2]!]],
    [{ ...envelope.meta, files: zeroBytes }, [new Uint8Array(0), ...envelope.blobs.slice(1)]],
    [envelope.meta, [...envelope.blobs, new Uint8Array([1])]],
  ] as const) {
    assert.equal(validateSpriteEntry(meta, makeLayout(blobs)), false);
  }
};

const assertLegacyRebuild = async (
  snapshot: ReturnType<typeof createWorkspace>,
  cacheDir: string,
  baseline: CompiledBundle,
  canonical: SpriteEnvelope,
  targetNames: readonly string[],
): Promise<void> => {
  const rawFiles = canonical.meta.files;
  assert.ok(cacheShape.array(cacheShape.object)(rawFiles));
  const legacyTargets = targetNames.map((targetName) => ({
    targetName,
    files: rawFiles.map((f) => ({
      path: `${targetName}${String(f.suffix)}`,
      byteCount: f.byteCount,
      sha256: f.sha256,
    })),
  }));
  const legacyBlobs = targetNames.flatMap(() => [...canonical.blobs]);
  const legacyMeta = {
    productKind: 'sprite',
    metadata: canonical.meta.metadata,
    targets: legacyTargets,
  };
  assert.equal(validateSpriteEntry(legacyMeta, makeLayout(legacyBlobs)), false);
  writeCacheBinary(
    { enabled: true, directory: cacheDir, fingerprint: 'unused' },
    canonical.key,
    legacyMeta,
    legacyBlobs,
  );
  const rebuilt = await compileNodeBundle(snapshot, TOOLCHAIN, undefined, { cacheDir });
  assertBundleParity(rebuilt, baseline);
  const restored = readSpriteEnvelope(cacheDir);
  assert.equal(restored.blobs.length, 3);
  assert.equal(Buffer.compare(restored.bytes, canonical.bytes), 0);
};

const main = async (): Promise<void> => {
  const temp = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'ashfox-sprite-cache-'));
  try {
    const singleTargets = ['panel_one'];
    const multiTargets = ['panel_a', 'panel_b', 'panel_c', 'panel_d'];
    const renamedTargets = ['hud_left', 'hud_right'];

    const singleCache = path.join(temp, 'cache-single');
    const multiCache = path.join(temp, 'cache-multi');
    const singleSnap = createWorkspace(path.join(temp, 'ws-single'), singleTargets);
    const multiSnap = createWorkspace(path.join(temp, 'ws-multi'), multiTargets);

    const singleCold = await compileNodeBundle(singleSnap, TOOLCHAIN, undefined, {
      cacheDir: singleCache,
    });
    const multiCold = await compileNodeBundle(multiSnap, TOOLCHAIN, undefined, {
      cacheDir: multiCache,
    });
    assertTargetArtifacts(singleCold, singleTargets);
    assertTargetArtifacts(multiCold, multiTargets);

    const singleEnv = readSpriteEnvelope(singleCache);
    const multiEnv = readSpriteEnvelope(multiCache);
    assert.equal(singleEnv.blobs.length, 3);
    assert.equal(multiEnv.blobs.length, singleEnv.blobs.length);
    assert.equal(multiEnv.bytes.byteLength, singleEnv.bytes.byteLength);
    assert.equal(Buffer.compare(multiEnv.bytes, singleEnv.bytes), 0);
    assert.equal('targets' in multiEnv.meta, false);

    const mtimeBefore = fs.statSync(multiEnv.file).mtimeMs;
    const multiWarm = await compileNodeBundle(multiSnap, TOOLCHAIN, undefined, {
      cacheDir: multiCache,
    });
    assert.equal(fs.statSync(multiEnv.file).mtimeMs, mtimeBefore, 'warm read must not rewrite');
    assertBundleParity(multiWarm, multiCold);
    assertTargetArtifacts(multiWarm, multiTargets);

    const renamedSnap = createWorkspace(path.join(temp, 'ws-renamed'), renamedTargets);
    const renamedWarm = await compileNodeBundle(renamedSnap, TOOLCHAIN, undefined, {
      cacheDir: multiCache,
    });
    assert.equal(fs.statSync(multiEnv.file).mtimeMs, mtimeBefore, 'renamed targets must hit cache');
    assertTargetArtifacts(renamedWarm, renamedTargets);

    assertValidatorBoundaries(multiEnv);
    await assertLegacyRebuild(multiSnap, multiCache, multiCold, multiEnv, multiTargets);
    console.log('sprite disk cache deduplication, warm parity, and legacy rebuild ok');
  } finally {
    fs.rmSync(temp, { recursive: true, force: true });
  }
};

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
