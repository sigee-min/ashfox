/**
 * Archive `current.json` and every file in its generation as published, preserving parts.
 *
 * Each file must match its digest. Identical input produces identical ZIP bytes
 * (STORE, DOS time `1980-01-01 00:00:00`).
 */
import { regionalGenerationFiles, regionalPartPaths } from '../spec/regionalIndex';
import { openRegionalSource } from './core/regionalSource';

interface RegionalZipOptions {
  readonly fetchFn?: typeof fetch;
  readonly signal?: AbortSignal;
  /** The directory the entries lie under, as the pages that serve the world name it. */
  readonly prefix: string;
  readonly onProgress?: (fraction: number) => void;
}

const CRC32_TABLE = new Uint32Array(256);
for (let i = 0; i < 256; i += 1) {
  let c = i;
  for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  CRC32_TABLE[i] = c >>> 0;
}

const crc32Update = (crc: number, bytes: Uint8Array): number => {
  let c = crc ^ 0xffffffff;
  for (let i = 0; i < bytes.byteLength; i += 1) {
    c = CRC32_TABLE[(c ^ bytes[i]!) & 0xff]! ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
};

const LOCAL_HEADER_BYTES = 30;
const CENTRAL_RECORD_BYTES = 46;

interface ZipFileMeta {
  readonly nameBytes: Uint8Array;
  readonly crc: number;
  readonly size: number;
  readonly localOffset: number;
}

const makeLocalZipHeader = (nameBytes: Uint8Array, crc: number, size: number): Uint8Array => {
  const header = new Uint8Array(LOCAL_HEADER_BYTES + nameBytes.byteLength);
  const view = new DataView(header.buffer);
  view.setUint32(0, 0x04034b50, true); // Local file header signature
  view.setUint16(4, 20, true); // Version needed to extract
  view.setUint16(6, 0x0800, true); // UTF-8 filename flag
  view.setUint16(8, 0, true); // STORE (uncompressed)
  view.setUint16(10, 0x0000, true); // DOS time 00:00:00
  view.setUint16(12, 0x0021, true); // DOS date 1980-01-01
  view.setUint32(14, crc, true);
  view.setUint32(18, size, true);
  view.setUint32(22, size, true);
  view.setUint16(26, nameBytes.byteLength, true);
  view.setUint16(28, 0, true);
  header.set(nameBytes, LOCAL_HEADER_BYTES);
  return header;
};

const makeCentralDirRecord = (meta: ZipFileMeta): Uint8Array => {
  const rec = new Uint8Array(CENTRAL_RECORD_BYTES + meta.nameBytes.byteLength);
  const view = new DataView(rec.buffer);
  view.setUint32(0, 0x02014b50, true);
  view.setUint16(4, 20, true);
  view.setUint16(6, 20, true);
  view.setUint16(8, 0x0800, true); // UTF-8
  view.setUint16(10, 0, true); // STORE
  view.setUint16(12, 0x0000, true);
  view.setUint16(14, 0x0021, true);
  view.setUint32(16, meta.crc, true);
  view.setUint32(20, meta.size, true);
  view.setUint32(24, meta.size, true);
  view.setUint16(28, meta.nameBytes.byteLength, true);
  view.setUint32(42, meta.localOffset, true);
  rec.set(meta.nameBytes, CENTRAL_RECORD_BYTES);
  return rec;
};

const makeEndOfCentralDir = (count: number, cdSize: number, cdOffset: number): Uint8Array => {
  const eocd = new Uint8Array(22);
  const view = new DataView(eocd.buffer);
  view.setUint32(0, 0x06054b50, true);
  view.setUint16(8, count, true);
  view.setUint16(10, count, true);
  view.setUint32(12, cdSize, true);
  view.setUint32(16, cdOffset, true);
  return eocd;
};

const zipField = (value: number, field: string, max = 0xffffffff): number => {
  if (!Number.isSafeInteger(value) || value < 0 || value > max)
    throw new RangeError(`Regional ZIP ${field} exceeds the limit of ${max}`);
  return value;
};

/** `url` is the `current.json` of the published world. */
export const assembleRegionalZip = async (
  url: string,
  { fetchFn = fetch, signal, prefix, onProgress }: RegionalZipOptions,
): Promise<Blob> => {
  const encoder = new TextEncoder();
  const prefixSize = encoder.encode(`${prefix}/`).length;
  let directorySize = 0;
  let localSize = 0;
  const plan = (name: string) => {
    const length = zipField(prefixSize + encoder.encode(name).length, 'name length', 0xffff);
    directorySize = zipField(directorySize + CENTRAL_RECORD_BYTES + length, 'directory size');
    localSize = zipField(localSize + LOCAL_HEADER_BYTES + length, 'directory offset');
  };
  plan('current.json');
  const source = await openRegionalSource(url, { fetchFn, signal }, 'directory');
  const indexSize = source.pages.reduce((sum, page) => sum + page.length, 0);
  zipField(1 + (source.indexParts?.length ?? 1), 'entry count', 0xffff);
  zipField(indexSize, 'index size');
  localSize = zipField(localSize + source.pointer.length + indexSize, 'directory offset');
  const { index } = await source.all();
  const refs = regionalGenerationFiles(index, source);
  const count = refs.reduce((sum, ref) => sum + (ref.parts?.length ?? 1), 1);
  zipField(count, 'entry count', 0xffff);
  const files = refs.flatMap((ref) => {
    if ('bytes' in ref)
      localSize = zipField(localSize + zipField(ref.bytes, 'file size'), 'directory offset');
    return regionalPartPaths(ref).map((path, part) => {
      const name = `generations/${source.generation}/${path}`;
      plan(name);
      return { name, path, sha256: ref.parts?.[part] ?? ref.sha256 };
    });
  });

  const chunks: Uint8Array[] = [];
  const directory: Uint8Array[] = [];
  let offset = 0;
  const add = (name: string, bytes: Uint8Array) => {
    const nameBytes = encoder.encode(`${prefix}/${name}`);
    const size = zipField(bytes.byteLength, 'file size');
    const localOffset = offset;
    offset = zipField(offset + LOCAL_HEADER_BYTES + nameBytes.length + size, 'directory offset');
    const crc = crc32Update(0, bytes);
    chunks.push(makeLocalZipHeader(nameBytes, crc, size), bytes);
    directory.push(makeCentralDirRecord({ nameBytes, crc, size, localOffset }));
  };
  add('current.json', source.pointer);
  for (const [done, { name, path, sha256 }] of files.entries()) {
    add(name, await source.stored(path, sha256, signal));
    onProgress?.((done + 1) / files.length);
  }
  signal?.throwIfAborted();
  const end = makeEndOfCentralDir(count, directorySize, offset);
  const all = [...chunks, ...directory, end] as Uint8Array<ArrayBuffer>[];
  return new Blob(all, { type: 'application/zip' });
};
