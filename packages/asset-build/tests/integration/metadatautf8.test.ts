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

const verifyReceiptEncoding = (): void => {
  const directory = path.join(temp, 'bundle');
  fs.mkdirSync(directory);
  const catalog = json({ ...BUNDLE_CATALOG, assets: [] });
  fs.writeFileSync(path.join(directory, 'catalog.json'), catalog);
  for (const toolchain of ['한글 café 🦊 \uFFFD', '日本語 λ \uFFFD']) {
    const receipt = {
      ...BUNDLE_RECEIPT,
      sourceHash: '1'.repeat(64),
      requestKey: '0'.repeat(64),
      toolchain,
      catalogHash: digest(catalog),
      files: [
        { path: 'catalog.json', sha256: digest(catalog), byteLength: Buffer.byteLength(catalog) },
      ],
    };
    const file = path.join(directory, 'receipt.json');
    fs.writeFileSync(file, json(receipt));
    assert.deepEqual(verifyBundle(directory, bundleHashOf(receipt)).receipt, receipt);
    for (const sequence of invalidSequences) {
      fs.writeFileSync(file, corruptReplacement(json(receipt), sequence));
      assert.throws(() => verifyBundle(directory, bundleHashOf(receipt)), {
        code: 'output.integrity',
      });
    }
    fs.writeFileSync(file, json(receipt));
    assert.deepEqual(verifyBundle(directory, bundleHashOf(receipt)).receipt, receipt);
  }
};

const verifyMetadataEncoding = (): void => {
  for (const name of ['receipt.json', 'manifest.json']) {
    const file = path.join(temp, name);
    for (const cached of [false, true]) {
      const value = { text: '한글 café 🦊 \uFFFD' };
      const read = () => readJson(file, cached ? new Map<string, Buffer>() : undefined);
      fs.writeFileSync(file, json(value));
      assert.deepEqual(read(), value);
      for (const sequence of invalidSequences) {
        fs.writeFileSync(file, corruptReplacement(json(value), sequence));
        assert.throws(read, { code: 'output.integrity' });
      }
      // An incomplete sequence at EOF must also fail before JSON parsing.
      fs.writeFileSync(file, Buffer.concat([Buffer.from(json(value)), Buffer.from([0xe2, 0x82])]));
      assert.throws(read, { code: 'output.integrity' });
      fs.writeFileSync(file, '\uFEFF' + json(value));
      assert.throws(read);
      fs.writeFileSync(file, JSON.stringify(value));
      assert.throws(read, { code: 'output.integrity' });
      fs.writeFileSync(file, json(value));
      assert.deepEqual(read(), value);
    }
  }
};

const verifyBudgetsAndCache = (): void => {
  const limit = 4 * 1024 * 1024;
  for (const name of ['receipt.json', 'manifest.json']) {
    const file = path.join(temp, name);
    for (const cached of [false, true]) {
      const cache = cached ? new Map<string, Buffer>() : undefined;
      const value = { text: 'a'.repeat(limit - Buffer.byteLength(json({ text: '' }))) };
      fs.writeFileSync(file, json(value));
      assert.equal(fs.statSync(file).size, limit);
      assert.deepEqual(readJson(file, cache), value);
      const retained = cache?.get(file);
      assert.equal(cache?.size ?? 0, cached && name === 'manifest.json' ? 1 : 0);
      fs.writeFileSync(file, json({ text: 'changed' }));
      assert.deepEqual(readJson(file, cache), retained ? value : { text: 'changed' });
      assert.equal(cache?.get(file), retained);
      fs.writeFileSync(file, json({ text: value.text + 'a' }));
      assert.equal(fs.statSync(file).size, limit + 1);
      assert.throws(() => readJson(file, cache), {
        code: 'output.integrity',
        message: 'Oversized metadata',
      });
    }
  }
  const file = path.join(temp, 'manifest.json');
  const invalid = corruptReplacement(json({ text: '\uFFFD' }), [0xff]);
  fs.writeFileSync(file, invalid);
  const cache = new Map<string, Buffer>();
  assert.throws(() => readJson(file, cache), { code: 'output.integrity' });
  const retained = cache.get(file);
  assert.deepEqual(retained, invalid);
  fs.writeFileSync(file, json({ text: 'valid' }));
  assert.throws(() => readJson(file, cache), { code: 'output.integrity' });
  assert.equal(cache.get(file), retained);
  cache.clear();
  assert.deepEqual(readJson(file, cache), { text: 'valid' });
};

try {
  verifyReceiptEncoding();
  verifyMetadataEncoding();
  verifyBudgetsAndCache();
  console.log('Bundle metadata UTF-8 tests ok');
} finally {
  fs.rmSync(temp, { recursive: true, force: true });
}
