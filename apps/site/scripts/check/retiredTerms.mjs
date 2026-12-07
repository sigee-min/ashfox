import { readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import path from 'node:path';
import { walk } from './fs.mjs';

const require = createRequire(import.meta.url);
const {
  RETIRED_AUTHORED_CONTRACT_TERMS,
  RETIRED_CAPTURE_MODE_TERMS,
  scanRetiredContractViolations,
} = require('../../../../scripts/quality/retiredRegistry.js');

const RETIRED_CONTRACT_SCOPES = [
  'apps/site/src',
  'packages/engine-core/src',
  'packages/internal-contracts/src',
  'docs',
  'showcase',
  'library/std',
  'skills/ashfox',
];

// Release history records removed contracts; only current guidance is checked.
const RETIRED_CONTRACT_FILES = [
  'README.md',
  '.github/CONTRIBUTING.md',
  'config/development-manifest.json',
  'config/development-manifest.schema.json',
];

const checkRetiredSourceFile = async (file, failures) => {
  const source = await readFile(file, 'utf8');
  for (const violation of scanRetiredContractViolations(file, source)) {
    failures.push(`${file}: ${violation.message} remains in source`);
  }
};

export const checkRetiredTermsInSources = async (repositoryRoot, failures) => {
  const scopedFiles = await Promise.all(
    RETIRED_CONTRACT_SCOPES.map(async (scope) =>
      (await walk(path.join(repositoryRoot, scope))).filter(
        (file) =>
          /\.(?:ashfox|json|md|mjs|js|ts|tsx)$/u.test(file) &&
          !file.endsWith('site-renewal-brief.md'),
      ),
    ),
  );
  const files = [
    ...scopedFiles.flat(),
    ...RETIRED_CONTRACT_FILES.map((file) => path.join(repositoryRoot, file)),
  ];
  await Promise.all(files.map((file) => checkRetiredSourceFile(file, failures)));
};

export const checkRetiredTermsInHtml = (file, html, failures) => {
  for (const term of RETIRED_AUTHORED_CONTRACT_TERMS) {
    if (term.test(html)) {
      failures.push(`${file}: retired authored contract term is published`);
    }
  }
  for (const term of RETIRED_CAPTURE_MODE_TERMS) {
    if (term.test(html)) {
      failures.push(`${file}: retired capture mode term is published`);
    }
  }
};
