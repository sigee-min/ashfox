/**
 * One ZIP of a published regional world (#3720) as it lies on disk: `current.json` and every file
 * of its generation, in parts where they lie so.
 *
 * Owner: three/core. Guarantees: every file matched its digest before it went in; the same world
 * gives the same bytes (STORE, DOS time `1980-01-01 00:00:00`).
 */
import {
  REGIONAL_INDEX_FILE,
  regionalGenerationFiles,
  regionalHeaderFiles,
  regionalPartPaths,
} from '../../spec/regionalIndex';
import { openRegionalSource } from './regionalSource';

export interface RegionalZipOptions {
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

interface ZipFileMeta {
  readonly nameBytes: Uint8Array;
  readonly crc: number;
  readonly size: number;
  readonly localOffset: number;
}

const makeLocalZipHeader = (nameBytes: Uint8Array, crc: number, size: number): Uint8Array => {
  const header = new Uint8Array(30 + nameBytes.byteLength);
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
  header.set(nameBytes, 30);
  return header;
};

const makeCentralDirRecord = (meta: ZipFileMeta): Uint8Array => {
  const rec = new Uint8Array(46 + meta.nameBytes.byteLength);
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
  rec.set(meta.nameBytes, 46);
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

const createStoreZip = (prefix: string) => {
  const chunks: Uint8Array[] = [];
  const metas: ZipFileMeta[] = [];
  let offset = 0;
  return {
    add(path: string, bytes: Uint8Array): void {
      const nameBytes = new TextEncoder().encode(`${prefix}/${path}`);
      const crc = crc32Update(0, bytes);
      const header = makeLocalZipHeader(nameBytes, crc, bytes.byteLength);
      metas.push({ nameBytes, crc, size: bytes.byteLength, localOffset: offset });
      chunks.push(header, bytes);
      offset += header.byteLength + bytes.byteLength;
    },
    close(): Blob {
      const directory = metas.map(makeCentralDirRecord);
      const size = directory.reduce((sum, record) => sum + record.byteLength, 0);
      const end = makeEndOfCentralDir(metas.length, size, offset);
      const all = [...chunks, ...directory, end] as Uint8Array<ArrayBuffer>[];
      return new Blob(all, { type: 'application/zip' });
    },
  };
};

/** `url` is the `current.json` of the published world. */
export const assembleRegionalZip = async (
  url: string,
  { fetchFn = fetch, signal, prefix, onProgress }: RegionalZipOptions,
): Promise<Blob> => {
  const source = await openRegionalSource(url, { fetchFn, signal });
  const { index, indexParts, generation } = source;
  const digests = new Map<string, string>();
  const listed = { path: REGIONAL_INDEX_FILE, sha256: `sha256:${generation}`, parts: indexParts };
  const packs = Array.from(index.tiles.values(), ({ pack }) => pack);
  for (const ref of [listed, ...regionalHeaderFiles(index.header), ...packs]) {
    regionalPartPaths(ref).forEach((path, part) =>
      digests.set(path, ref.parts?.[part] ?? ref.sha256),
    );
  }
  const files = regionalGenerationFiles(index, indexParts);
  const zip = createStoreZip(prefix);
  zip.add('current.json', source.pointer);
  for (const [done, path] of files.entries()) {
    const bytes = await source.stored(path, digests.get(path)!, signal);
    zip.add(`generations/${generation}/${path}`, bytes);
    onProgress?.((done + 1) / files.length);
  }
  signal?.throwIfAborted();
  return zip.close();
};

/** Saves the ZIP of a published world as a download of the page. */
export const downloadRegionalZip = async (
  url: string,
  { filename, ...options }: RegionalZipOptions & { readonly filename: string },
): Promise<void> => {
  const blob = await assembleRegionalZip(url, options);
  const href = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = href;
  link.download = filename;
  document.body.append(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(href), 10_000);
};
