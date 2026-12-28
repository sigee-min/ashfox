/**
 * What a world directory holds, by name alone. Every build that carries files of a world asks
 * this, so it loads nothing of the world producer; `verify.ts` reads the contents.
 */
import {
  regionalIndexFile,
  regionalPartPaths,
  joinRegionalFile,
  readRegionalIndex,
  regionalGenerationFiles,
} from '../../../../library/sdk/spec/regionalIndex';
import type { RegionalPointer } from '../../../../library/sdk/spec/regionalIndex';

export const refuse = (message: string): never => {
  throw new Error(`Regional output refused: ${message}`);
};

/**
 * A world directory holds `current.json` and exactly the files the index of its generation names,
 * in parts where they lie so.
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
  const pointer = JSON.parse(textOf('current.json')) as RegionalPointer;
  const { generation } = pointer;
  if (typeof generation !== 'string') refuse('current.json names no generation');
  const under = `generations/${generation}/`;
  const index = regionalIndexFile(pointer);
  const joined = joinRegionalFile(index, (path) => {
    if (!files.includes(under + path)) refuse(`${under}${path} is missing`);
    return read(under + path);
  });
  const listed = readRegionalIndex(new TextDecoder().decode(joined));
  const named = regionalGenerationFiles(listed, pointer).flatMap(regionalPartPaths);
  const expected = new Set(['current.json', ...named.map((path) => under + path)]);
  const actual = new Set(files);
  const missing = [...expected].find((path) => !actual.has(path));
  if (missing) refuse(`${missing} is missing`);
  const unlisted = files.find((path) => !expected.has(path));
  if (unlisted) refuse(`${unlisted} is not listed by the index`);
};
