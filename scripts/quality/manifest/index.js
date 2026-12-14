'use strict';
const fs = require('node:fs');
const path = require('node:path');
const Ajv = require('ajv/dist/2020');
const ajv = new Ajv({ allErrors: true, strict: true });
const valid = ajv.compile(require('../../config/development-manifest.schema.json'));

const validateDevelopmentManifest = (value) => {
  if (!valid(value)) throw new Error(ajv.errorsText(valid.errors));
  return value;
};

const readDevelopmentManifest = (root) =>
  validateDevelopmentManifest(
    JSON.parse(
      fs.readFileSync(path.join(root, 'scripts/config/development-manifest.json'), 'utf8'),
    ),
  );

if (require.main === module) readDevelopmentManifest(path.resolve(__dirname, '../../..'));
module.exports = { readDevelopmentManifest, validateDevelopmentManifest };
