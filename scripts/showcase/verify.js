'use strict';

require('./verify/engine');
const { assertMediaFresh } = require('./freshness');
const { runCompare } = require('./verify/compare');
const { createDescriptor, sealDescriptor } = require('./verify/descriptor');
const { assertVisualMetricsFloor, decodePngRgba, measurePosterMetrics } = require('./verify/media');
const { DESCRIPTOR_PATH, EXPECTED_SELECTORS, fail, requireBytes } = require('./verify/shared');

const main = () => {
  const argv = process.argv.slice(2);
  if (argv[0] === '--compare') {
    runCompare(argv.slice(1));
    return;
  }
  const unexpected = argv.filter((argument) => argument !== '--write');
  if (unexpected.length > 0 || argv.filter((argument) => argument === '--write').length > 1) {
    fail(
      'usage: node scripts/showcase/verify.js [--write] | --compare <beforeDir> [<midDir> ...] <outDir>',
    );
  }
  if (argv.includes('--write')) {
    sealDescriptor({ recaptured: false });
    return;
  }
  const descriptor = createDescriptor();
  const current = requireBytes(DESCRIPTOR_PATH, 'descriptor');
  assertMediaFresh(JSON.parse(current.toString('utf8')), descriptor);
  if (!current.equals(Buffer.from(`${JSON.stringify(descriptor, null, 2)}\n`, 'utf8'))) {
    fail('descriptor is stale; run node scripts/showcase/verify.js --write');
  }
  console.log(`showcase descriptor current: ${EXPECTED_SELECTORS.length} entries`);
};

if (require.main === module) {
  try {
    main();
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  }
}

module.exports = Object.freeze({
  assertVisualMetricsFloor,
  decodePngRgba,
  measurePosterMetrics,
  sealDescriptor,
});
