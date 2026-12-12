'use strict';
const fs = require('node:fs');
const path = require('node:path');
const starterFiles = (root) => {
  const workspace = require('./project/.ashfoxworkspace.mjs').default;
  const files = workspace.packages.flatMap(({ root: directory, manifest }) =>
    [...manifest.entries, ...manifest.modules].map((file) => path.posix.join(directory, file.path)),
  );
  return Object.fromEntries(
    files.map((name) => [name, fs.readFileSync(path.join(root, 'showcase', name), 'utf8')]),
  );
};
module.exports = { starterFiles };
