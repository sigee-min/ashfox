import * as fs from 'node:fs';
import { randomBytes } from 'node:crypto';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { userInfo } from 'node:os';
import { join, parse, sep } from 'node:path';
import { BuildFailure } from '@ashfox/asset-build';
import { assetUrl, cli } from './contract';
declare const ASHFOX_LAUNCHER: string;
const {
  active,
  check,
  identity,
  protect,
  windowsTool,
}: {
  active(root: string): { file: string; version: string; text: string };
  check(file: string, directory?: boolean): string;
  identity(file: string): string;
  protect(root: string): void;
  windowsTool(name: string, args: string[]): string;
} = require('./launcher.cjs');

const windows = process.platform === 'win32';
const exists = (file: string) => fs.lstatSync(file, { throwIfNoEntry: false }) !== undefined;
function checkHome(home: string) {
  const stat = fs.lstatSync(home);
  if (!stat.isDirectory() || fs.realpathSync.native(home) !== home || parse(home).root === home)
    throw Error('Invalid home directory');
  if (windows) {
    if (
      !/^[a-z]:\\/i.test(home) ||
      !/\bNTFS\b/i.test(windowsTool('fsutil', ['fsinfo', 'volumeinfo', parse(home).root]))
    )
      throw Error('Expected a local NTFS profile');
  } else if (
    stat.uid !== process.getuid!() ||
    stat.mode & 0o022 ||
    ![26, 0xef53, 0x9123683e, 0x58465342, 0x794c7630, 0x1021994].includes(
      fs.statfsSync(home).type >>> 0,
    )
  )
    throw Error('Unsupported home permissions or filesystem');
}
function flush(directory: string) {
  if (windows) return;
  const fd = fs.openSync(directory, 'r');
  try {
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
}
function write(file: string, bytes: Buffer | string, mode = 0o600) {
  fs.writeFileSync(file, bytes, { flag: 'wx', mode, flush: true });
  check(file);
}
async function probe(file: string, version: string, signal: AbortSignal) {
  const run = async (...args: string[]) =>
    (
      await promisify(execFile)(process.execPath, [file, ...args], {
        env: { SystemRoot: process.env.SystemRoot },
        cwd: join(file, '..'),
        encoding: 'utf8',
        timeout: 30000,
        signal,
      })
    ).stdout;
  if ((await run('--version')).trim() !== version) throw Error('Version probe failed');
  // Doctor can launch a locally installed browser. Keep the probe inside the verified CLI.
  if (!(await run('upgrade', '--help')).includes('ashfox upgrade'))
    throw Error('Missing upgrade support');
  const skills = JSON.parse(await run('skills', '--json'));
  if (!skills.ok || skills.result.version !== version || !skills.result.clients.length)
    throw Error('Missing embedded skill catalogue');
  return skills.result.clients.map(({ client }: { client: string }) => client).join(', ') as string;
}
function checkLayout(root: string) {
  for (const name of fs.readdirSync(root)) {
    if (name === 'stage') {
      const dir = join(root, name);
      check(dir, true);
      for (const file of fs.readdirSync(dir)) {
        if (file !== 'ashfox.cjs') throw Error('Unexpected staging file');
        check(join(dir, file));
      }
    } else if (['lock', 'next', 'rollback'].includes(name)) check(join(root, name));
    else if (!['ashfox.cjs', 'active'].includes(name) && !/^gen-[0-9a-f]{32}$/.test(name))
      throw Error('Unexpected direct installation file');
  }
}
function clean(root: string) {
  for (const name of ['next', 'rollback']) {
    const file = join(root, name);
    if (exists(file)) {
      check(file);
      fs.unlinkSync(file);
    }
  }
  const stage = join(root, 'stage');
  if (exists(stage)) {
    check(stage, true);
    const file = join(stage, 'ashfox.cjs');
    if (exists(file)) {
      check(file);
      fs.unlinkSync(file);
    }
    fs.rmdirSync(stage);
  }
}

export class AtomicInstaller {
  private home: string;
  private root: string;
  private launcher: string;
  private pointer: string;
  private replace: typeof fs.renameSync;
  private probe: typeof probe;
  constructor(home = userInfo().homedir, replace = fs.renameSync, health = probe) {
    this.home = home;
    this.root = join(home, '.ashfox-direct');
    this.launcher = join(this.root, 'ashfox.cjs');
    this.pointer = join(this.root, 'active');
    this.replace = replace;
    this.probe = health;
  }
  ownership(executable: string, version: string, bootstrap: boolean, tag?: string) {
    try {
      checkHome(this.home);
      if (bootstrap && !exists(this.root)) return;
      check(this.root, true);
      if (fs.statSync(this.root).dev !== fs.statSync(this.home).dev)
        throw Error('Mounted install root');
      checkLayout(this.root);
      check(this.launcher);
      if (!fs.readFileSync(this.launcher).equals(Buffer.from(ASHFOX_LAUNCHER)))
        throw Error('Unknown launcher');
      if (bootstrap && !exists(this.pointer)) return;
      if (!exists(join(this.root, 'lock'))) throw Error('Missing install lock');
      const current = active(this.root);
      if (
        bootstrap ||
        current.version !== version ||
        current.file !== executable ||
        fs.realpathSync.native(executable) !== current.file
      )
        throw Error('Unowned entry');
      return current.text;
    } catch {
      const url = assetUrl(tag ?? 'v' + version, cli);
      const manual = executable.includes(sep + 'node_modules' + sep)
        ? 'npm install ' +
          (executable.includes(sep + 'lib' + sep + 'node_modules' + sep) ||
          (windows && executable.toLowerCase().includes('\\npm\\node_modules\\'))
            ? '--global '
            : '--save-dev ') +
          url
        : 'For a source checkout, rebuild with npm run build:cli. For a separate direct install use ashfox install-direct --version ' +
          (tag ?? 'v' + version);
      throw new BuildFailure(
        'upgrade.refused',
        'No matching private direct installation or unsafe destination. ' + manual,
        2,
      );
    }
  }
  private prepare() {
    if (!exists(this.root)) {
      fs.mkdirSync(this.root, { mode: 0o700 });
      if (windows) protect(this.root);
      check(this.root, true);
      write(this.launcher, ASHFOX_LAUNCHER, 0o500);
      flush(this.home);
    }
    const file = join(this.root, 'lock');
    if (!exists(file)) write(file, '');
    check(file);
    if (fs.statSync(file).size !== 0) throw Error('Invalid lock');
    // SQLite holds an OS file lock until close or process death. No tables or transactions are persisted.
    const { DatabaseSync }: typeof import('node:sqlite') = require('node:sqlite');
    const lock = new DatabaseSync(file, { allowExtension: false });
    try {
      lock.exec('PRAGMA journal_mode=MEMORY; BEGIN EXCLUSIVE');
      return lock;
    } catch (error) {
      lock.close();
      throw error;
    }
  }
  private async stage(bytes: Buffer, version: string, signal: AbortSignal) {
    const stage = join(this.root, 'stage');
    fs.mkdirSync(stage, { mode: 0o700 });
    check(stage, true);
    const file = join(stage, 'ashfox.cjs');
    write(file, bytes, 0o500);
    const binary = identity(file);
    flush(stage);
    const clients = await this.probe(file, version, signal);
    if (identity(file) !== binary) throw Error('Staged executable changed');
    const generation = 'gen-' + randomBytes(16).toString('hex');
    fs.renameSync(stage, join(this.root, generation));
    const text = JSON.stringify({ generation, version, launcher: identity(this.launcher), binary });
    write(join(this.root, 'next'), text);
    return { text, clients };
  }
  private activate(previous: string | undefined, text: string, signal: AbortSignal) {
    const rollback = join(this.root, 'rollback');
    if (previous) write(rollback, previous);
    flush(this.root);
    signal.throwIfAborted();
    // Same-directory rename uses MoveFileExW(REPLACE_EXISTING) on Windows. Never remove the live pointer first.
    this.replace(join(this.root, 'next'), this.pointer);
    try {
      flush(this.root);
      if (active(this.root).text !== text) throw Error('Activation mismatch');
    } catch (error) {
      if (previous) this.replace(rollback, this.pointer);
      else this.replace(this.pointer, join(this.root, 'next'));
      flush(this.root);
      throw error;
    }
  }
  async install(
    bytes: Buffer,
    version: string,
    signal: AbortSignal,
    owner: () => string | undefined,
  ) {
    signal.throwIfAborted();
    const previous = owner();
    const lock = this.prepare();
    try {
      if (owner() !== previous) throw Error('Stale direct installation');
      clean(this.root);
      const { text, clients } = await this.stage(bytes, version, signal);
      if (owner() !== previous) throw Error('Active installation changed');
      this.activate(previous, text, signal);
      return { file: this.launcher, clients };
    } finally {
      try {
        clean(this.root);
      } catch {
        process.stderr.write('Ashfox staging cleanup failed. Retry the next installation.\n');
      }
      try {
        lock.close();
      } catch {
        process.stderr.write('Could not close the installation lock.\n');
      }
    }
  }
}
