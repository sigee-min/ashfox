'use strict';
const fs = require('node:fs');
const path = require('node:path');
const { sha256 } = require('../shared');
const root = path.resolve(__dirname, '../..');
const { names, manifest, checksums } = require('../../apps/cli/src/upgrade/contract.ts');
const sums = (directory) =>
  checksums((name) => sha256(fs.readFileSync(path.join(directory, name))));
const verify = (directory) => {
  if (!fs.readFileSync(path.join(directory, manifest)).equals(Buffer.from(sums(directory)))) {
    throw new Error('Release checksum mismatch');
  }
};
if (require.main === module) {
  const out = path.join(root, 'dist/release');
  fs.rmSync(out, { recursive: true, force: true });
  fs.mkdirSync(out, { recursive: true });
  for (const name of names)
    fs.copyFileSync(path.join(root, 'dist', 'docs-delivery', name), path.join(out, name));
  fs.writeFileSync(path.join(out, manifest), sums(out));
  verify(out);
}
module.exports = { names, hash: sha256, verify };
