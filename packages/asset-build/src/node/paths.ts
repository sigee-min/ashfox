import { isDeliveryPath } from '@ashfox/engine-core/exports/nonWorld';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { assertBundleFileCount } from '../bundle/budget';
import { BuildFailure } from '../bundle/contract';
export const contained = (root: string, relative: string): string => {
  if (!isDeliveryPath(relative))
    throw new BuildFailure('path.invalid', `Invalid relative path: ${relative}`, 2);
  const target = path.resolve(root, relative),
    relation = path.relative(root, target);
  if (relation === '..' || relation.startsWith(`..${path.sep}`) || path.isAbsolute(relation))
    throw new BuildFailure('path.escape', relative, 2);
  return target;
};
/**
 * Require each existing component of `relative` below `root` to match its directory entry exactly,
 * so case-insensitive hosts (macOS, Windows) reject the spellings a case-sensitive host cannot open.
 * A missing component is left to the reader, which reports it.
 */
export const assertExactPathCase = (root: string, relative: string, code: string): void => {
  let current = root;
  for (const part of relative.split('/')) {
    const next = path.join(current, part);
    if (!fs.existsSync(next)) return;
    const names = fs.readdirSync(current);
    if (!names.includes(part)) {
      const found = names.find((name) => name.toLowerCase() === part.toLowerCase()) ?? part;
      throw new BuildFailure(
        code,
        `Path case does not match the file on disk: ${relative} (${found})`,
      );
    }
    current = next;
  }
};
/** Inspect every existing component, including ancestors of the project root. */
export const noLinks = (target: string): void => {
  const absolute = path.resolve(target),
    parts = absolute.slice(path.parse(absolute).root.length).split(path.sep);
  let current = path.parse(absolute).root;
  for (const part of parts) {
    current = path.join(current, part);
    if (!fs.existsSync(current)) {
      try {
        if (fs.lstatSync(current).isSymbolicLink())
          throw new BuildFailure('path.symlink', current, 3);
      } catch (error) {
        if (error instanceof BuildFailure) throw error;
      }
      continue;
    }
    if (fs.lstatSync(current).isSymbolicLink()) throw new BuildFailure('path.symlink', current, 3);
  }
};
const collectDirectoryFiles = (directory: string, relative: string, found: string[]): void => {
  for (const entry of fs.readdirSync(path.join(directory, relative), { withFileTypes: true })) {
    const next = relative ? `${relative}/${entry.name}` : entry.name;
    if (!isDeliveryPath(next) || entry.isSymbolicLink())
      throw new BuildFailure('output.path', next, 3);
    if (entry.isDirectory()) collectDirectoryFiles(directory, next, found);
    else if (entry.isFile()) found.push(next);
    else throw new BuildFailure('output.special-file', next, 3);
    assertBundleFileCount(found.length, directory);
  }
};

export const listFiles = (directory: string): readonly string[] => {
  const found: string[] = [];
  collectDirectoryFiles(directory, '', found);
  return found.sort();
};
