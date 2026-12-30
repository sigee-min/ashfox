import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import type { Artifact } from '../bundle/contract';
import { digest } from '../shared/digest';
import { listFiles } from './paths';

/** The caller owns the directory even when a worker is terminated mid-generation. */
export async function withWorldDirectory<T>(run: (root: string) => Promise<T>): Promise<T> {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ashfox-world-'));
  try {
    return await run(root);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
}

const stagedFile = (name: string, target: string, byteLength: number) => {
  let sha256: string | undefined;
  return {
    get sha256() {
      return (sha256 ??= digest(this.bytes));
    },
    path: name,
    byteLength,
    get bytes() {
      return fs.readFileSync(target);
    },
  };
};

export const generationFiles = (root: string) =>
  listFiles(root).map((name) => {
    const target = path.join(root, name);
    return stagedFile(name, target, fs.statSync(target).size);
  });

export const materialize = (files: readonly Artifact[]): Artifact[] =>
  files.map(({ path, bytes }) => ({ path, bytes }));

export const createBuildStage = (root: string) => {
  let next = 0;
  return {
    root,
    store: ({ path: name, bytes }: Artifact) => {
      const target = path.join(root, `blob-${next++}`);
      fs.writeFileSync(target, bytes, { flag: 'wx' });
      return stagedFile(name, target, bytes.byteLength);
    },
  };
};
export type BuildStage = ReturnType<typeof createBuildStage>;
