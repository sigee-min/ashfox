import { compareText } from '@ashfox/internal-contracts';
import * as fs from 'node:fs';
import * as path from 'node:path';
import {
  WORLD_HOSTED_MAX_FILE_BYTES,
  type WorldDeliveryLayout,
} from '../../../library/sdk/spec/worldDelivery';
import type { Catalog, Receipt } from '../bundle/contract';
import {
  BUNDLE_CATALOG,
  BUNDLE_CURRENT,
  BUNDLE_RECEIPT,
  bundleHashOf,
  isBundleEnvelope,
} from '../bundle/receipt';
import { digest, json } from '../shared/digest';
import { contained, noLinks } from './paths';
import { verifyCatalogAsset, verifyReceiptFiles } from './verifyAssets';
import { fail, isHash, readJson, record, sameTextList } from './verifyIo';

const readValidatedReceipt = (
  directory: string,
  hash: string,
): Readonly<Record<string, unknown>> => {
  const r = record(readJson(path.join(directory, 'receipt.json')), [
    'format',
    'version',
    'sourceHash',
    'requestKey',
    'toolchain',
    'catalogHash',
    'files',
  ]);
  if (
    !isBundleEnvelope(r, BUNDLE_RECEIPT) ||
    typeof r.sourceHash !== 'string' ||
    !isHash(r.requestKey) ||
    !isHash(r.catalogHash) ||
    typeof r.toolchain !== 'string' ||
    !Array.isArray(r.files)
  )
    fail('Invalid receipt');
  if (bundleHashOf(r) !== hash) fail('Receipt hash mismatch');
  return r;
};

export interface VerifyBundleOptions {
  readonly expectedWorldDeliveryLayout?: WorldDeliveryLayout;
}

/** Verify a bundle directory against its expected content hash, receipt, and catalog. */
export const verifyBundle = (
  directory: string,
  hash: string,
  options?: VerifyBundleOptions,
): { receipt: Receipt; catalog: Catalog } => {
  const expectedLayout = options?.expectedWorldDeliveryLayout ?? 'portable';
  noLinks(directory);
  if (!isHash(hash)) return fail('Invalid bundle hash');
  const r = readValidatedReceipt(directory, hash);
  const fileCache = new Map<string, Buffer>();
  const { names, fileRecords } = verifyReceiptFiles(directory, r.files as unknown[], fileCache);
  if (expectedLayout === 'hosted') {
    for (const file of fileRecords) {
      if (file.byteLength > WORLD_HOSTED_MAX_FILE_BYTES) {
        fail(`Hosted bundle file exceeds Pages cap: ${file.path} (${file.byteLength} bytes)`);
      }
    }
  }
  const fileByPath = new Map(fileRecords.map((file) => [file.path, file]));
  const c = record(readJson(contained(directory, 'catalog.json'), fileCache), [
    'format',
    'version',
    'assets',
  ]);
  if (
    !isBundleEnvelope(c, BUNDLE_CATALOG) ||
    !Array.isArray(c.assets) ||
    digest(json(c)) !== r.catalogHash
  )
    fail('Invalid catalog');
  const ids = new Set<string>(),
    referenced: string[] = [];
  const assets = (c.assets as unknown[]).map((raw) =>
    verifyCatalogAsset(directory, raw, fileByPath, ids, referenced, fileCache, expectedLayout),
  );
  if (
    !sameTextList(
      referenced.sort(compareText),
      names.filter((n) => n !== 'catalog.json'),
    )
  )
    fail('Catalog coverage mismatch');
  return {
    receipt: {
      ...BUNDLE_RECEIPT,
      sourceHash: r.sourceHash as string,
      requestKey: r.requestKey as string,
      toolchain: r.toolchain as string,
      catalogHash: r.catalogHash as string,
      files: fileRecords,
    },
    catalog: { ...BUNDLE_CATALOG, assets },
  };
};

/** Verify the bundle referenced by `current.json` in `output`. */
export const verifyCurrent = (output: string, options?: VerifyBundleOptions) => {
  output = path.join(fs.realpathSync(path.dirname(path.resolve(output))), path.basename(output));
  noLinks(output);
  const current = record(readJson(path.join(output, 'current.json')), [
    'format',
    'version',
    'bundleHash',
  ]);
  if (!isBundleEnvelope(current, BUNDLE_CURRENT) || !isHash(current.bundleHash))
    return fail('Invalid pointer');
  const hash = current.bundleHash as string,
    directory = path.join(output, 'bundles', hash);
  return { bundleHash: hash, bundlePath: directory, ...verifyBundle(directory, hash, options) };
};
