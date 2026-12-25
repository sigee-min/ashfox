import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { verifyBundle } from '@ashfox/asset-build';
import { assertHostedBudget } from '../../src/bundle/budget';
import type { CatalogAsset, CompiledBundle } from '../../src/bundle/contract';
import { BUNDLE_CATALOG, BUNDLE_RECEIPT, bundleHashOf } from '../../src/bundle/receipt';
import { digest, json } from '../../src/shared/digest';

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
    const verify = (hosted: boolean) =>
      verifyBundle(directory, bundleHashOf(receipt), { hosted });
    // The file that no asset names fails the coverage check, which only a file in limits reaches.
    assert.throws(() => verify(false), /Catalog coverage/);
    assert.throws(() => verify(true), size > LIMIT ? /Pages cap/ : /Catalog coverage/);
  }
} finally {
  fs.rmSync(temp, { recursive: true, force: true });
}
