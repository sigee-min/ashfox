import assert from 'node:assert/strict';
import path from 'node:path';

const validator = require('gltf-validator');

export const validateAllGlbs = async (
  files: readonly { readonly path: string; readonly bytes: Uint8Array }[],
): Promise<void> => {
  const byPath = new Map(files.map((f) => [f.path, f.bytes]));
  for (const f of files) {
    if (!f.path.endsWith('.glb')) continue;
    const base = path.posix.dirname(f.path);
    const res = await validator.validateBytes(f.bytes, {
      externalResourceFunction: async (uri: string) =>
        byPath.get(path.posix.normalize(path.posix.join(base, uri)))!,
    });
    assert.equal(
      res.issues.numErrors + res.issues.numWarnings,
      0,
      `${f.path}: ${JSON.stringify(res.issues)}`,
    );
  }
};
