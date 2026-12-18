import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  BUNDLE_CATALOG,
  BUNDLE_RECEIPT,
  bundleHashOf,
} from '../../../../packages/asset-build/src/bundle/receipt';
import { verifyBundle } from '../../../../packages/asset-build/src/node/verify';
import { readJson } from '../../../../packages/asset-build/src/node/verifyIo';
import { digest, json } from '../../../../packages/asset-build/src/shared/digest';

const temp = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'ashfox-metadata-'));
const invalidSequences = [[0xff], [0x80], [0xe2, 0x28, 0xa1], [0xe2, 0x82]];
const corruptReplacement = (text: string, sequence: readonly number[]): Buffer => {
  const bytes = Buffer.from(text);
  const at = bytes.indexOf(Buffer.from('\uFFFD'));
  assert.ok(at >= 0);
  return Buffer.concat([bytes.subarray(0, at), Buffer.from(sequence), bytes.subarray(at + 3)]);
};

try {
  // Receipt UTF-8 + corruption rejection
  const directory = path.join(temp, 'bundle');
  fs.mkdirSync(directory);
  const catalog = json({ ...BUNDLE_CATALOG, assets: [] });
  fs.writeFileSync(path.join(directory, 'catalog.json'), catalog);
  const receipt = {
    ...BUNDLE_RECEIPT,
    sourceHash: '1'.repeat(64),
    requestKey: '0'.repeat(64),
    toolchain: '한글 café 🦊 \uFFFD',
    catalogHash: digest(catalog),
    files: [
      { path: 'catalog.json', sha256: digest(catalog), byteLength: Buffer.byteLength(catalog) },
    ],
  };
  const receiptFile = path.join(directory, 'receipt.json');
  fs.writeFileSync(receiptFile, json(receipt));
  assert.deepEqual(verifyBundle(directory, bundleHashOf(receipt)).receipt, receipt);
  for (const seq of invalidSequences) {
    fs.writeFileSync(receiptFile, corruptReplacement(json(receipt), seq));
    assert.throws(() => verifyBundle(directory, bundleHashOf(receipt)), {
      code: 'output.integrity',
    });
  }

  // Metadata UTF-8, BOM, trailing-newline, EOF-truncated, budget, and cache retention
  const file = path.join(temp, 'manifest.json');
  const value = { text: '한글 café 🦊 \uFFFD' };
  const readUncached = () => readJson(file);
  fs.writeFileSync(file, json(value));
  assert.deepEqual(readUncached(), value);
  for (const seq of invalidSequences) {
    fs.writeFileSync(file, corruptReplacement(json(value), seq));
    assert.throws(readUncached, { code: 'output.integrity' });
  }
  fs.writeFileSync(file, Buffer.concat([Buffer.from(json(value)), Buffer.from([0xe2, 0x82])]));
  assert.throws(readUncached, { code: 'output.integrity' });
  fs.writeFileSync(file, '\uFEFF' + json(value));
  assert.throws(readUncached);
  fs.writeFileSync(file, JSON.stringify(value));
  assert.throws(readUncached, { code: 'output.integrity' });

  const limit = 4 * 1024 * 1024;
  const cache = new Map<string, Buffer>();
  const exact = { text: 'a'.repeat(limit - Buffer.byteLength(json({ text: '' }))) };
  fs.writeFileSync(file, json(exact));
  assert.equal(fs.statSync(file).size, limit);
  assert.deepEqual(readJson(file, cache), exact);
  assert.equal(cache.size, 1);
  fs.writeFileSync(file, json({ text: exact.text + 'a' }));
  assert.throws(() => readJson(file, cache), {
    code: 'output.integrity',
    message: 'Oversized metadata',
  });
  cache.clear();
  const invalid = corruptReplacement(json({ text: '\uFFFD' }), [0xff]);
  fs.writeFileSync(file, invalid);
  assert.throws(() => readJson(file, cache), { code: 'output.integrity' });
  assert.deepEqual(cache.get(file), invalid);
  fs.writeFileSync(file, json({ text: 'valid' }));
  assert.throws(() => readJson(file, cache), { code: 'output.integrity' });
  cache.clear();
  assert.deepEqual(readJson(file, cache), { text: 'valid' });
  console.log('Bundle metadata UTF-8 tests ok');
} finally {
  fs.rmSync(temp, { recursive: true, force: true });
}
