import * as fs from 'node:fs';
import * as path from 'node:path';
import { createHash } from 'node:crypto';
import { BuildFailure } from '@ashfox/asset-build';

type Files = Readonly<Record<string, string>>;
const receipt = '.ashfox-skill.json';
const hash = (text: string) => createHash('sha256').update(text).digest('hex');
const conflict = (message: string): never => {
  throw new BuildFailure('cli.destination', message, 2);
};

const inspect = (target: string): string | undefined => {
  const stat = fs.lstatSync(target, { throwIfNoEntry: false });
  if (!stat) return;
  if (!stat.isFile() || stat.nlink !== 1)
    conflict('Expected a regular, unlinked file at ' + target);
  return fs.readFileSync(target, 'utf8');
};

const checkDirectories = (folder: string, missing: Set<string>): void => {
  if (path.dirname(folder) !== folder) checkDirectories(path.dirname(folder), missing);
  const stat = fs.lstatSync(folder, { throwIfNoEntry: false });
  if (!stat) missing.add(folder);
  else if (!stat.isDirectory()) conflict('Expected a directory without symlinks at ' + folder);
};

const planInstall = (
  version: string,
  files: Files,
  existing: Map<string, string>,
  replace: boolean,
) => {
  const hashes = Object.fromEntries(
    Object.entries(files).map(([name, text]) => [name, hash(text)]),
  );
  const next = JSON.stringify({ version, hashes }) + '\n';
  const previous = existing.get(receipt);
  if (previous === undefined) {
    if (existing.size) conflict('Refusing to replace unmanaged skill files.');
    return next;
  }
  const saved = JSON.parse(previous);
  if (
    typeof saved?.version !== 'string' ||
    !saved.hashes ||
    Object.keys(saved.hashes).length !== Object.keys(files).length
  )
    conflict('Invalid skill inventory.');
  for (const name of Object.keys(files)) {
    const text = existing.get(name);
    if (text === undefined || hash(text) !== saved.hashes[name])
      conflict('Modified or missing skill file: ' + name);
  }
  if (previous === next) return;
  if (!replace)
    conflict(
      'Installed skill ' +
        saved.version +
        ' differs from bundled ' +
        version +
        '. Use --replace to update.',
    );
  return next;
};

const publish = (
  root: string,
  files: Files,
  existing: Map<string, string>,
  missing: Set<string>,
) => {
  const created: string[] = [];
  const committed: string[] = [];
  const backups = new Map<string, string>();
  let stage: string | undefined;
  try {
    for (const dir of missing) {
      fs.mkdirSync(dir);
      created.push(dir);
    }
    stage = fs.mkdtempSync(path.join(root, '.ashfox-stage-'));
    const entries = Object.entries(files).map(([name, text], index) => {
      const source = path.join(stage!, String(index));
      fs.writeFileSync(source, text, { flag: 'wx' });
      return { source, name, target: path.join(root, name) };
    });
    for (const { source, name, target } of entries) {
      if (existing.has(name)) {
        if (inspect(target) !== existing.get(name)) conflict('Destination changed: ' + target);
        fs.renameSync(target, source + '.old');
        backups.set(target, source + '.old');
      }
      fs.linkSync(source, target);
      committed.push(target);
    }
  } catch (error) {
    for (const file of committed.reverse()) fs.unlinkSync(file);
    for (const [target, backup] of backups) fs.renameSync(backup, target);
    if (stage) fs.rmSync(stage, { recursive: true });
    for (const dir of created.reverse()) fs.rmdirSync(dir);
    throw error;
  }
  fs.rmSync(stage, { recursive: true });
};

export const writeTree = (
  directory: string,
  files: Files,
  install?: { version: string; replace: boolean },
) => {
  if (!directory || directory.split(/[\\/]/).includes('..'))
    conflict('Choose a directory without parent traversal.');
  const root = path.resolve(directory);
  const missing = new Set<string>();
  const existing = new Map<string, string>();
  const names = Object.keys(files);
  if (install) names.push(receipt);
  for (const name of names) {
    if (
      path.isAbsolute(name) ||
      name.split(/[\\/]/).some((part) => !part || part === '..' || part === '.')
    )
      conflict('Invalid bundled path: ' + name);
    const target = path.join(root, name);
    checkDirectories(path.dirname(target), missing);
    const text = inspect(target);
    if (text !== undefined) existing.set(name, text);
  }
  if (install) {
    const record = planInstall(install.version, files, existing, install.replace);
    if (!record) return false;
    files = { ...files, [receipt]: record };
  } else if (existing.size) conflict('Export would overwrite ' + existing.keys().next().value);
  publish(root, files, existing, missing);
  return true;
};
