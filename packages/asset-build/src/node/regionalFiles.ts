import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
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

/** Only the consumer of the in-memory bundle materializes the published files. */
export const generationFiles = (root: string) =>
  listFiles(root).map((name) => ({ path: name, bytes: fs.readFileSync(path.join(root, name)) }));
