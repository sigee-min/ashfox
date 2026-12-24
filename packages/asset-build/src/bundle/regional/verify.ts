/**
 * Reads a staged generation against its own index before it may be published. It holds one line at
 * a time and the tiles that still wait for their parent.
 */
import { createHash } from 'node:crypto';
import { createReadStream, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import {
  REGIONAL_INDEX_FILE,
  REGIONAL_SECTION_ORDER,
  REGIONAL_SECTIONS,
  readRegionalHeader,
  readRegionalLine,
  regionalTileKey,
} from '../../../../library/sdk/spec/regionalIndex';
import type {
  RegionalFileRef,
  RegionalHeader,
  RegionalTileRecord,
} from '../../../../library/sdk/spec/regionalIndex';

/** As the engine names a digest. */
const sha256Of = (bytes: Uint8Array): string =>
  `sha256:${createHash('sha256').update(bytes).digest('hex')}`;

const refuse = (message: string): never => {
  throw new Error(`Regional output refused: ${message}`);
};

const readChecked = (directory: string, { path, bytes, sha256 }: RegionalFileRef): Buffer => {
  const content = readFileSync(join(directory, path));
  if (content.length !== bytes) refuse(`${path} holds ${content.length} of ${bytes} bytes`);
  if (sha256Of(content) !== sha256) refuse(`${path} does not match its digest`);
  return content;
};

/** Claims the children of a tile from those that wait, so that none is missing or spare. */
const claim = (waiting: Set<string>, { level, x, z, children }: RegionalTileRecord): void => {
  for (let child = 0; child < 4; child += 1) {
    if (!(children & (1 << child))) continue;
    const key = regionalTileKey(level - 1, 2 * x + (child & 1), 2 * z + (child >> 1));
    if (!waiting.delete(key)) refuse(`${key} is missing`);
  }
  waiting.add(regionalTileKey(level, x, z));
};

const checkTile = (
  directory: string,
  tile: RegionalTileRecord,
  { minTx, minTz, maxTx, maxTz }: RegionalHeader['bounds'],
): void => {
  const pack = readChecked(directory, tile.pack);
  const order: readonly string[] = REGIONAL_SECTION_ORDER;
  let end = 0;
  let last = -1;
  for (const [name, { offset, length, sha256 }] of Object.entries(tile.sections)) {
    const place = order.indexOf(name);
    if (place <= last) refuse(`${tile.pack.path} has its ${name} section out of order`);
    last = place;
    if (offset !== end || sha256Of(pack.subarray(offset, offset + length)) !== sha256) {
      refuse(`${tile.pack.path} has a broken ${name} section`);
    }
    end = offset + length;
  }
  if (end !== pack.length) refuse(`${tile.pack.path} holds bytes that no section names`);
  const inside = tile.x >= minTx && tile.x < maxTx && tile.z >= minTz && tile.z < maxTz;
  const sections = REGIONAL_SECTIONS[tile.level === 0 && inside ? 'finest' : 'parent'];
  const needed: string[] = [...sections];
  if (tile.placements > 0) needed.push('placements');
  const missing = needed.find((name) => !tile.sections[name]);
  if (missing) refuse(`${tile.pack.path} lacks its ${missing} section`);
};

/** Every file the header names, once; materials of a model may share a map. */
const headerFiles = ({ scene, arrays, archetypes }: RegionalHeader): RegionalFileRef[] => {
  const refs = [
    scene,
    ...Object.values(arrays).flatMap(({ base, mr, normal }) => [base, mr, normal]),
    ...archetypes.flatMap(({ files, maps = [] }) => [
      ...files,
      ...maps.flatMap((map) => Object.values(map) as RegionalFileRef[]),
    ]),
  ];
  return [...new Map(refs.map((ref) => [ref.path, ref])).values()];
};

/** Checks every file and tile; returns how many files the index names, itself included. */
export const verifyGeneration = async (directory: string): Promise<number> => {
  const lines = createInterface({
    input: createReadStream(join(directory, REGIONAL_INDEX_FILE), 'utf8'),
    crlfDelay: Infinity,
  });
  let header: RegionalHeader | null = null;
  let tiles = 0;
  let files = 1;
  let ended = false;
  const waiting = new Set<string>();
  for await (const line of lines) {
    if (ended) refuse('the index goes on after its end record');
    if (!header) {
      header = readRegionalHeader(line);
      for (const file of headerFiles(header)) readChecked(directory, file);
      files += headerFiles(header).length;
      continue;
    }
    const record = readRegionalLine(line);
    if ('end' in record) {
      if (record.end.tiles !== tiles) refuse(`${tiles} of ${record.end.tiles} tiles are indexed`);
      ended = true;
      continue;
    }
    checkTile(directory, record.tile, header.bounds);
    claim(waiting, record.tile);
    tiles += 1;
    files += 1;
  }
  if (!header || !ended) return refuse('the index is cut off');
  const { rootLevel, roots } = header;
  const expected = roots.map(([x, z]) => regionalTileKey(rootLevel, x, z));
  if (waiting.size !== expected.length || !expected.every((key) => waiting.has(key))) {
    refuse('the tiles do not add up to the roots');
  }
  return files;
};

/**
 * A world directory holds `current.json` and exactly the files the index of its generation names.
 * `files` are its paths from that directory; contents and digests are not read here.
 */
export const checkWorldFiles = (
  files: readonly string[],
  read: (path: string) => Uint8Array,
): void => {
  const textOf = (path: string): string => {
    if (!files.includes(path)) refuse(`${path} is missing`);
    return Buffer.from(read(path)).toString('utf8');
  };
  const { generation } = JSON.parse(textOf('current.json')) as { generation?: unknown };
  if (typeof generation !== 'string') refuse('current.json names no generation');
  const under = `generations/${generation}/`;
  const [head, ...records] = textOf(under + REGIONAL_INDEX_FILE)
    .trimEnd()
    .split('\n');
  const packs = records.flatMap((line) => {
    const record = readRegionalLine(line);
    return 'tile' in record ? [record.tile.pack] : [];
  });
  const refs = [...headerFiles(readRegionalHeader(head!)), ...packs];
  const named = new Set([REGIONAL_INDEX_FILE, ...refs.map(({ path }) => path)]);
  const expected = new Set(['current.json', ...[...named].map((path) => under + path)]);
  const actual = new Set(files);
  const missing = [...expected].find((path) => !actual.has(path));
  if (missing) refuse(`${missing} is missing`);
  const unlisted = files.find((path) => !expected.has(path));
  if (unlisted) refuse(`${unlisted} is not listed by the index`);
};
