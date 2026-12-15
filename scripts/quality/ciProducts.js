const fs = require('node:fs');
const path = require('node:path');
const { SHOWCASE_DOMAINS, buildDomainClosures } = require('./productSubset');
const { hashDomainClosures } = require('./oracleCacheSeed');
const { resolveDomainBuildEntry } = require('@ashfox/asset-build/entries/table');
const ROOT = path.resolve(__dirname, '../..');
const TOOLCHAIN = 'ashfox-product-oracle:3';
const WORKSPACE = 'docs/showcase/.ashfoxworkspace';

const readProductSnapshot = () => {
  const { readSnapshot } = require(resolveDomainBuildEntry('pack'));
  return readSnapshot(path.join(ROOT, WORKSPACE));
};

if (require.main === module) {
  const closures = buildDomainClosures({ root: ROOT, snapshot: readProductSnapshot() });
  const keys = hashDomainClosures(closures, SHOWCASE_DOMAINS, TOOLCHAIN, ROOT);
  const lines = SHOWCASE_DOMAINS.map((domain) => domain + '=' + keys[domain] + '\n');
  fs.appendFileSync(process.env.GITHUB_OUTPUT, lines.join(''));
}
module.exports = { TOOLCHAIN, readProductSnapshot };
