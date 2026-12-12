'use strict';
const fs = require('node:fs');
const path = require('node:path');
const { starterFiles } = require('./starter');
const projectFiles = (root) => {
  const files = starterFiles(root);
  for (const name of [
    '.ashfoxworkspace.mjs',
    'assets.mjs',
    'README.md',
    '.gitignore',
    '.gitattributes',
  ]) {
    files[name] = fs.readFileSync(path.join(root, 'scripts/release/project', name), 'utf8');
  }
  return files;
};
module.exports = { projectFiles };
