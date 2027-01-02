import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  compileNodeBundle,
  publishBundle,
  readSnapshot,
  verifyBundle,
  verifyCurrent,
} from '@ashfox/asset-build';
import { unzipSync } from 'fflate';
import { assertAssetArtifactBudget, assertHostedBudget } from '../../src/bundle/budget';
import type { CatalogAsset, CompiledBundle } from '../../src/bundle/contract';
import { BUNDLE_CATALOG, BUNDLE_RECEIPT, bundleHashOf } from '../../src/bundle/receipt';
import { archivePack } from '../../src/packs/archive';
import { digest, json } from '../../src/shared/digest';
import * as ws from './support/workspace';

/** The public host takes no file over 25 MiB. A world is published in small parts of its own. */
const LIMIT = 25 * 1024 * 1024;

const asset = (kind: 'world' | 'sound', size: number): CompiledBundle => {
  const file = { path: 'assets/a/a.bin', sha256: '0'.repeat(64), byteLength: size };
  return {
    catalog: {
      ...BUNDLE_CATALOG,
      assets: [{ id: 'a', kind, directory: 'a', files: [file] } as unknown as CatalogAsset],
    },
    artifacts: [{ path: file.path, bytes: new Uint8Array(size) }],
  } as unknown as CompiledBundle;
};

assert.doesNotThrow(() => assertHostedBudget(asset('sound', LIMIT)));
assert.doesNotThrow(() => assertHostedBudget(asset('world', LIMIT + 1)));
assert.throws(() => assertHostedBudget(asset('sound', LIMIT + 1)), { code: 'output.budget' });
assert.throws(
  () =>
    assertHostedBudget({
      ...asset('sound', 1),
      artifacts: [{ path: 'catalog.json', bytes: new Uint8Array(LIMIT + 1) }],
    }),
  { code: 'output.budget' },
);

// A published bundle is held to the same limit when its verifier is told that it is hosted.
const temp = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'ashfox-hosted-'));
try {
  for (const size of [LIMIT, LIMIT + 1]) {
    const directory = path.join(temp, String(size));
    const written = [
      ['catalog.json', Buffer.from(json({ ...BUNDLE_CATALOG, assets: [] }))],
      ['large.bin', Buffer.alloc(size)],
    ] as const;
    fs.mkdirSync(directory);
    for (const [name, bytes] of written) fs.writeFileSync(path.join(directory, name), bytes);
    const receipt = {
      ...BUNDLE_RECEIPT,
      sourceHash: '1'.repeat(64),
      requestKey: '0'.repeat(64),
      toolchain: 'hosted-limit',
      catalogHash: digest(written[0][1]),
      files: written.map(([name, bytes]) => ({
        path: name,
        sha256: digest(bytes),
        byteLength: bytes.length,
      })),
    };
    fs.writeFileSync(path.join(directory, 'receipt.json'), json(receipt));
    const verify = (hosted: boolean) => verifyBundle(directory, bundleHashOf(receipt), { hosted });
    // The file that no asset names fails the coverage check, which only a file in limits reaches.
    assert.throws(() => verify(false), /Catalog coverage/);
    assert.throws(() => verify(true), size > LIMIT ? /Pages cap/ : /Catalog coverage/);
  }
} finally {
  fs.rmSync(temp, { recursive: true, force: true });
}

// A miss reserves the archive, a hit holds it among its files; catalog and receipt count in both.
const tiny = { path: 'a', bytes: new Uint8Array(0) };
for (const total of [8192, 8193, 12526, 65535, 65536, 131071, 131072, 131073]) {
  for (const [files, archive] of [[[tiny], 1] as const, [[tiny, tiny], 0] as const]) {
    const admit = () => assertAssetArtifactBudget(files, total - 4, archive, 'pack');
    if (total > 131072) assert.throws(admit, { code: 'output.budget' });
    else assert.doesNotThrow(admit);
  }
}
// From 65,535 entries the counts of the ordinary end record hand over to the Zip64 records.
for (const count of [65534, 65535]) {
  const files = Array.from({ length: count }, (_, i) => ({ path: `f/${i}`, bytes: tiny.bytes }));
  const zip = Buffer.from(archivePack('big', 'root', true, files, 0).at(-1)!.bytes);
  const end = zip.length - 22;
  assert.equal(zip.readUInt16LE(end + 10), Math.min(count, 0xffff));
  assert.equal(zip.readUInt32LE(end - 20) === 0x07064b50, count >= 0xffff);
  assert.equal(Object.keys(unzipSync(zip)).length, count);
}
const world = (name: string) => `ashfox 1 world ${name} { import "./kit.ashfox" as k; seed = 7;
  block = 1m; eye_above = 32m; travel = (64m, 64m); projection_scale = 107;
  terrain ground { preset = k.land; size = (64m, 64m); }
  preview gate { at = (20m, 20m, 20m); target = (0m, 8m, 0m); } }`;
const kit = (relief: number) => `ashfox 1 module kit { import "std/world/surface/terrain" as ground;
  export terrain land { base = 7m; relief = ${relief}m; sea = 0m; top = ground.GrassTopSurface; } }`;
const names = ['near', 'far'];
const bound = names.map((id) => ({ id, source: id, path: id }));
const twoWorlds = ws.workspaceConfig(
  'two_worlds',
  [ws.pkgSpec('worlds', 'assets/worlds', names, [{ subpath: './kit', path: 'kit.ashfox' }])],
  {
    include: ['assets/worlds/*.ashfox'],
    exports: names.map((name) => ws.exportSpec(name, 'worlds', name, 'glb')),
    packs: [ws.gamePackSpec('both', bound, { archive: true })],
  },
);

const run = async (): Promise<void> => {
  const root = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'ashfox-two-worlds-'));
  try {
    ws.writeFiles(root, {
      '.ashfoxworkspace': JSON.stringify(twoWorlds),
      'assets/worlds/kit.ashfox': kit(2),
      'assets/worlds/near.ashfox': world('near'),
      'assets/worlds/far.ashfox': world('far'),
    });
    const snapshot = () => readSnapshot(path.join(root, '.ashfoxworkspace'));
    const build = () => compileNodeBundle(snapshot(), 'two-worlds');
    const cold = await build();
    assert.equal((await build()).bundleHash, cold.bundleHash, 'a cached rebuild');
    ws.writeFiles(root, { 'assets/worlds/kit.ashfox': kit(3) });
    const published = await publishBundle(snapshot(), build);
    assert.notEqual(published.bundleHash, cold.bundleHash);
    const output = path.join(root, 'dist/build');
    const { receipt } = verifyCurrent(output);
    const at = (file: string) => path.join(published.bundlePath, file);
    const zip = unzipSync(fs.readFileSync(at('assets/both/both.zip')));
    for (const name of names) assert.ok(zip[`${name}/current.json`], name);
    const [late, bytes] = Object.entries(zip).at(-1)!;
    assert.deepEqual(Buffer.from(bytes), fs.readFileSync(at('assets/both/game-assets/' + late)));
    // A bundle of one file too many replaces nothing; the receipt is the file that crosses.
    await assert.rejects(
      publishBundle(snapshot(), async () => {
        const over = await build();
        return { ...over, artifacts: Array<typeof tiny>(131072).fill(tiny) };
      }),
      { code: 'output.budget' },
    );
    assert.equal(verifyCurrent(output).bundleHash, published.bundleHash);
    const file = receipt.files.at(-1)!;
    const original = fs.readFileSync(at(file.path));
    const refused = (damage: () => void, code = 'output.integrity') => {
      damage();
      assert.throws(() => verifyCurrent(output), { code });
      fs.writeFileSync(at(file.path), original);
    };
    refused(() => fs.rmSync(at(file.path)), 'ENOENT');
    refused(() => fs.writeFileSync(at(file.path), Buffer.from(original).fill(0, 0, 1)));
    refused(() => fs.truncateSync(at(file.path), 128 * 1024 * 1024 + 1));
    const twice = { ...receipt, files: [...receipt.files, file] };
    fs.writeFileSync(at('receipt.json'), json(twice));
    assert.throws(() => verifyBundle(published.bundlePath, bundleHashOf(twice)), /Duplicate/);
    const badRoot = path.join(root, 'bad-struct');
    const badCfg = ws.workspaceConfig(
      'bad_struct',
      [
        ws.pkgSpec(
          'w',
          'assets',
          ['broken'],
          ['pack', 'good', 'bad'].map((n) => ({ subpath: `./${n}`, path: `${n}.ashfox` })),
        ),
      ],
      { include: ['assets/*.ashfox'], exports: [ws.exportSpec('broken', 'w', 'broken', 'glb')] },
    );
    ws.writeFiles(badRoot, {
      '.ashfoxworkspace': JSON.stringify(badCfg),
      'assets/good.ashfox': `ashfox 1 structure good { block = 1m; grid = (1, 1, 1); palette { a = "std/world/surface/masonry.StoneBlock"; } fill a (0,0,0)..(0,0,0); }`,
      'assets/bad.ashfox': `ashfox 1 structure bad { block = 1m; unknown_field = 1; }`,
      'assets/pack.ashfox': `ashfox 1 module pack { import "std/world/surface/terrain" as g; import "./good.ashfox" as a; import "./bad.ashfox" as b; export terrain land { base = 7m; relief = 1m; sea = 0m; top = g.GrassTopSurface; } export structure s1 { source = a; } export structure s2 { source = b; } }`,
      'assets/broken.ashfox': `ashfox 1 world broken { import "./pack.ashfox" as p; seed = 1; block = 1m; eye_above = 32m; travel = (64m, 64m); projection_scale = 107; terrain ground { preset = p.land; size = (64m, 64m); } at p1 { use = p.s1; at = (0b, 0b); } at p2 { use = p.s2; at = (4b, 0b); } }`,
    });
    const failWith = async (jobs: string) => {
      const prev = process.env.ASHFOX_JOBS;
      process.env.ASHFOX_JOBS = jobs;
      try {
        await compileNodeBundle(
          readSnapshot(path.join(badRoot, '.ashfoxworkspace')),
          'bad-struct',
          undefined,
          { noCache: true },
        );
        assert.fail(`expected failure for jobs=${jobs}`);
      } catch (err: unknown) {
        const { code, message, diagnostics } = err as {
          code?: string;
          message?: string;
          diagnostics?: unknown;
        };
        return { code, message, diagnostics };
      } finally {
        if (prev === undefined) delete process.env.ASHFOX_JOBS;
        else process.env.ASHFOX_JOBS = prev;
      }
    };
    assert.deepEqual(await failWith('4'), await failWith('1'));
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
};

run().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
