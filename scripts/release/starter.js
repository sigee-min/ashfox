'use strict';
const fs = require('node:fs');
const path = require('node:path');
const starterPaths = () => {
  const workspace = require('./project/.ashfoxworkspace.mjs').default;
  return workspace.packages.flatMap(({ root: directory, manifest }) =>
    [...manifest.entries, ...manifest.modules].map((file) => path.posix.join(directory, file.path)),
  );
};
const starterFiles = (root) =>
  Object.fromEntries(
    starterPaths().map((name) => [
      name,
      fs.readFileSync(path.join(root, 'docs/showcase', name), 'utf8'),
    ]),
  );
module.exports = { starterFiles, starterPaths };
