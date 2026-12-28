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

const resolveParent = (folder: string, missing: Set<string>): string => {
  if (fs.lstatSync(folder, { throwIfNoEntry: false })) return fs.realpathSync(folder);
  const resolved = path.join(resolveParent(path.dirname(folder), missing), path.basename(folder));
  missing.add(resolved);
  return resolved;
};

const checkDirectories = (folder: string, base: string, missing: Set<string>): void => {
  if (folder !== base) checkDirectories(path.dirname(folder), base, missing);
  const stat = fs.lstatSync(folder, { throwIfNoEntry: false });
  if (!stat) missing.add(folder);
  else if (!stat.isDirectory()) conflict('Expected a directory without symlinks at ' + folder);
};

const validatePath = (name: string) => {
  if (
    /[\\:\0]/.test(name) ||
    name.split('/').some((part) => !part || part === '..' || part === '.')
  )
    conflict('Invalid file path: ' + name);
};

const readInventory = (text: string): { version: string; hashes: Files } => {
  let saved;
  try {
    saved = JSON.parse(text);
  } catch {
    return conflict('Invalid skill inventory.');
  }
  if (
    typeof saved?.version !== 'string' ||
    !saved.version ||
    !saved.hashes ||
    typeof saved.hashes !== 'object' ||
    Array.isArray(saved.hashes) ||
    !Object.keys(saved.hashes).length ||
    Object.hasOwn(saved.hashes, receipt)
  )
    conflict('Invalid skill inventory.');
  for (const name of Object.keys(saved.hashes)) validatePath(name);
  return saved;
};

const planInstall = (
  version: string,
  files: Files,
  existing: Map<string, string>,
  replace: boolean,
  read: (name: string) => string | undefined,
) => {
  const hashes = Object.fromEntries(
    Object.entries(files).map(([name, text]) => [name, hash(text)]),
  );
  const next = JSON.stringify({ version, hashes }) + '\n';
  const previous = read(receipt);
  const saved = previous === undefined ? undefined : readInventory(previous);
  for (const [name, digest] of Object.entries(saved?.hashes ?? {})) {
    const text = read(name);
    if (text === undefined || hash(text) !== digest)
      conflict('Modified or missing skill file: ' + name);
  }
  for (const name of Object.keys(files)) {
    if (!existing.has(name) && read(name) !== undefined)
      conflict('Refusing to replace unmanaged skill files.');
  }
  if (!saved) return next;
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
      return { source, target: path.join(root, name) };
    });
    for (const [name, text] of existing) {
      const target = path.join(root, name);
      if (inspect(target) !== text) conflict('Destination changed: ' + target);
      const backup = path.join(stage, backups.size + '.old');
      fs.renameSync(target, backup);
      backups.set(target, backup);
    }
    for (const { source, target } of entries) {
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
  install?: { version: string; replace: boolean; base: string },
) => {
  const missing = new Set<string>();
  const absolute = path.resolve(directory);
  const base = resolveParent(
    install ? path.resolve(install.base) : path.dirname(absolute),
    missing,
  );
  const relative = install ? directory : path.basename(absolute);
  if (install) validatePath(relative);
  const root = path.join(base, relative);
  const existing = new Map<string, string>();
  checkDirectories(root, base, missing);
  const read = (name: string) => {
    const target = path.join(root, name);
    checkDirectories(path.dirname(target), root, missing);
    const text = inspect(target);
    if (text !== undefined) existing.set(name, text);
    return text;
  };
  for (const name of Object.keys(files)) validatePath(name);
  if (install) {
    const record = planInstall(install.version, files, existing, install.replace, read);
    if (!record) return false;
    files = { ...files, [receipt]: record };
  } else {
    for (const name of Object.keys(files))
      if (read(name) !== undefined) conflict('Export would overwrite ' + name);
  }
  publish(root, files, existing, missing);
  return true;
};
