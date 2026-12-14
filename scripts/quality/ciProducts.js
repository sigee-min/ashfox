const fs = require('node:fs');
const path = require('node:path');
const { SHOWCASE_DOMAINS, buildDomainClosures, selectProductScope } = require('./productSubset');
const { hashDomainClosures } = require('./oracleCacheSeed');
const { resolveDomainBuildEntry } = require('@ashfox/asset-build/entries/table');
const ROOT = path.resolve(__dirname, '../..');
const TOOLCHAIN = 'ashfox-product-oracle:3';
const WORKSPACE = 'docs/showcase/.ashfoxworkspace';

const readProductSnapshot = () => {
  const { readSnapshot } = require(resolveDomainBuildEntry('pack'));
  return readSnapshot(path.join(ROOT, WORKSPACE));
};

const productInputs = (snapshot = readProductSnapshot()) => {
  const closures = buildDomainClosures({ root: ROOT, snapshot });
  return {
    ...selectProductScope(null, closures),
    kind: 'world',
    keys: hashDomainClosures(closures, SHOWCASE_DOMAINS, TOOLCHAIN, ROOT),
  };
};
if (require.main === module) {
  const { keys, domains } = productInputs();
  const lines = SHOWCASE_DOMAINS.filter((domain) => domains.includes(domain)).map(
    (domain) => domain + '=' + keys[domain] + '\n',
  );
  fs.appendFileSync(process.env.GITHUB_OUTPUT, lines.join(''));
}
module.exports = { TOOLCHAIN, productInputs, readProductSnapshot };
