'use strict';

// Product oracle: deterministic showcase and std builds; validates all selected GLBs
// through gltf-validator, with no committed hash seals.
const fs = require('node:fs');
const path = require('node:path');
const { register } = require('../tests/tsRegister');
const { parseShardSpec } = require('../tests/discovery');
const { compareText, sha256 } = require('../shared');
const {
  DOMAINS,
  DOMAIN_ENGINE_ENTRIES,
  SHOWCASE_DOMAINS,
  assertBundleCoverage,
  buildDomainClosures,
  narrowSnapshotToDomains,
  selectProductScope,
} = require('./productSubset');
const {
  diskCacheFiles,
  finishOracleSeed,
  formatDomainSummary,
  hashDomainClosures,
  hydrateDomainCaches,
  listCacheEntries,
  logDiskCacheReuse,
  startTouchLog,
} = require('./oracleCacheSeed');
const {
  KNOWN_ISSUES,
  formatGateReport,
  gateIssues,
  listGlbPaths,
  selectGlbShard,
  validateGlbArtifacts,
} = require('./gltfGate');

const {
  DOMAIN_NAME_TO_KIND,
  resolveDomainBuildEntry,
} = require('@ashfox/asset-build/entries/table');

const ROOT = path.resolve(__dirname, '..', '..');
const TOOLCHAIN = 'ashfox-product-oracle:2';
const SHOWCASE_CACHE_DIR = path.join(ROOT, 'docs/showcase', '.ashfox-cache');
const DOMAIN_CACHE_DIR = path.join(ROOT, 'docs/showcase', '.ashfox-cache-domains');
const KIND_TO_DOMAIN = Object.freeze(
  Object.fromEntries(
    Object.entries(DOMAIN_NAME_TO_KIND)
      .filter(([domain]) => domain !== 'packs' && domain !== 'std')
      .map(([domain, kind]) => [kind, domain]),
  ),
);
const CATALOG_PATH = 'catalog.json';
const CATALOG_DOMAIN = 'structures';

const domainForKind = (kind) => {
  const domain = KIND_TO_DOMAIN[kind];
  if (!domain) throw new Error(`Product oracle has no domain for product kind "${kind}"`);
  return domain;
};

const viewBytes = (value) => new Uint8Array(value.buffer, value.byteOffset, value.byteLength);

const canonicalize = (value, views = false) => {
  if (views ? ArrayBuffer.isView(value) : value instanceof Uint8Array) {
    return { bytes: sha256(views ? viewBytes(value) : value) };
  }
  if (Array.isArray(value)) return value.map((item) => canonicalize(item, views));
  if (value && typeof value === 'object') {
    return Object.fromEntries(
      Object.keys(value)
        .sort()
        .map((key) => [key, canonicalize(value[key], views)]),
    );
  }
  return value;
};

const canonical = (value) => canonicalize(value, false);
const digestValue = (value) => sha256(JSON.stringify(canonical(value)));
const digestWorldValue = (value) => sha256(JSON.stringify(canonicalize(value, true)));

const showcaseInputs = (root = ROOT) =>
  fs.existsSync(path.join(root, 'docs/showcase/.ashfoxworkspace'))
    ? ['docs/showcase/.ashfoxworkspace']
    : [];

const walkAshfoxFiles = (dir, rel = '', out = []) => {
  for (const entry of fs
    .readdirSync(dir, { withFileTypes: true })
    .sort((a, b) => compareText(a.name, b.name))) {
    const nextRel = rel ? `${rel}/${entry.name}` : entry.name;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) walkAshfoxFiles(full, nextRel, out);
    else if (entry.isFile() && entry.name.endsWith('.ashfox')) out.push(nextRel);
  }
  return out;
};

const productDigest = (product) => {
  const entry = `${product.entry.packageName}/${product.entry.entryName}`;
  const kind = product.kind;
  if (kind === 'sprite') return { entry, kind, sha256: sha256(product.sprite.png) };
  if (kind === 'sound') {
    const variants = product.sounds.map((s) => ({ id: s.variant, sha256: sha256(s.wav) }));
    return { entry, kind, variants };
  }
  if (kind === 'structure') {
    return {
      entry,
      kind,
      nbt: sha256(product.structure.nbt),
      playableMeta: digestValue(product.structure.playableMeta),
      document: digestValue(product.structure.document),
    };
  }
  if (kind === 'vfx')
    return { entry, kind, glb: sha256(product.glb), spec: digestValue(product.spec) };
  if (kind === 'world') {
    return {
      entry,
      kind,
      world: digestWorldValue(product.world),
      bundle: digestWorldValue(product.bundle),
      audit: digestWorldValue(product.audit),
    };
  }
  if (kind === 'model') return { entry, kind, sha256: digestValue(product.model) };
  throw new Error(`Product oracle cannot digest product kind "${kind}"`);
};

const catalogDomainMap = (assets) => {
  const map = new Map();
  for (const asset of assets) {
    const domain = asset.kind === 'pack' ? 'packs' : domainForKind(asset.kind);
    map.set(`assets/${asset.id}/`, domain);
  }
  return map;
};

const classifyReceiptFile = (filePath, domainMap) => {
  if (filePath === CATALOG_PATH) return CATALOG_DOMAIN;
  for (const [prefix, domain] of domainMap) {
    if (filePath.startsWith(prefix)) return domain;
  }
  throw new Error(`Product oracle cannot classify receipt file "${filePath}"`);
};

const buildShowcaseDomainReports = async (build, { scope, rawSnapshot, noCache = false } = {}) => {
  const input = 'docs/showcase/.ashfoxworkspace';
  const baseSnapshot = rawSnapshot ?? build.readSnapshot(path.join(ROOT, input));
  const selected = scope ? scope.domains : DOMAINS;
  const narrowed = scope
    ? narrowSnapshotToDomains(baseSnapshot, selected, scope.packs)
    : { snapshot: baseSnapshot };
  if (!narrowed.snapshot) return { reports: {}, artifacts: [], domainMap: new Map() };
  const snapshot = narrowed.snapshot;
  const bundle = await build.compileNodeBundle(
    snapshot,
    TOOLCHAIN,
    undefined,
    noCache ? { noCache: true } : undefined,
  );
  assertBundleCoverage(snapshot, bundle);
  const domainMap = catalogDomainMap(bundle.catalog.assets);
  const byDomain = Object.fromEntries(SHOWCASE_DOMAINS.map((d) => [d, { assets: [], files: [] }]));
  for (const asset of bundle.catalog.assets) {
    const domain = asset.kind === 'pack' ? 'packs' : domainForKind(asset.kind);
    byDomain[domain].assets.push({
      id: asset.id,
      kind: asset.kind,
      metadata: canonical(asset.metadata),
    });
  }
  for (const file of bundle.receipt.files) {
    const domain = classifyReceiptFile(file.path, domainMap);
    byDomain[domain].files.push({ path: file.path, sha256: file.sha256 });
  }
  const selectedSet = new Set(selected);
  const reports = Object.fromEntries(
    Object.entries(byDomain)
      .filter(([domain]) => selectedSet.has(domain))
      .map(([domain, bucket]) => [
        domain,
        {
          format: 'ashfox-product-oracle',
          version: 1,
          domain,
          toolchain: TOOLCHAIN,
          inputs: [
            {
              input,
              ok: true,
              sourceHash: bundle.receipt.sourceHash,
              ...(domain === CATALOG_DOMAIN ? { catalogHash: bundle.receipt.catalogHash } : {}),
              assets: bucket.assets.sort((a, b) => compareText(a.id, b.id)),
              files: bucket.files.sort((a, b) => compareText(a.path, b.path)),
            },
          ],
        },
      ]),
  );
  return { reports, artifacts: bundle.artifacts, domainMap };
};

const buildStdDomainReport = (engine, stdDir = path.join(ROOT, 'packages/library/std')) => {
  const modules = [];
  const modInputs = [];
  for (const rel of walkAshfoxFiles(stdDir)) {
    const logicalPath = `library/std/${rel}`;
    const source = fs.readFileSync(path.join(stdDir, rel), 'utf8');
    const spec = engine.virtualLibrarySpecifierFromPath(logicalPath);
    if (!spec) throw new Error(`Non-canonical stdlib path: ${logicalPath}`);
    modInputs.push({ path: logicalPath, source });
    const desc = engine.describeVirtualModule(spec, source);
    modules.push({
      path: logicalPath,
      specifier: spec,
      sha256: sha256(source),
      exports: desc.exports.map((e) => e.name).sort(compareText),
      imports: [...desc.imports].sort(compareText),
      params: desc.params.map((p) => p.name).sort(compareText),
    });
  }
  if (!engine.checkWorkspaceModularity(modInputs).ok)
    throw new Error('std modularity check failed');
  return {
    format: 'ashfox-product-oracle',
    version: 1,
    domain: 'std',
    toolchain: TOOLCHAIN,
    inputs: [
      {
        input: 'packages/library/std',
        ok: true,
        sourceHash: digestValue(modules.map((m) => [m.path, m.sha256])),
        modules,
      },
    ],
  };
};

const collectAllDomains = async (build, engine, options = {}) => {
  const selected = options.scope ? options.scope.domains : DOMAINS;
  const showcase = await buildShowcaseDomainReports(build, options);
  if (selected.includes('std')) showcase.reports.std = buildStdDomainReport(engine, options.stdDir);
  return showcase;
};

/** Returns human-readable differences between two oracle reports. */
const compareReports = (expected, actual) => {
  const differences = [];
  const byInput = (report) => new Map(report.inputs.map((item) => [item.input, item]));
  const before = byInput(expected);
  const after = byInput(actual);
  for (const input of new Set([...before.keys(), ...after.keys()])) {
    const left = before.get(input);
    const right = after.get(input);
    if (!left) differences.push(`${input}: new input not in baseline`);
    else if (!right) differences.push(`${input}: missing from current build`);
    else if (JSON.stringify(left) !== JSON.stringify(right)) {
      const leftFiles = new Map((left.files || []).map((file) => [file.path, file.sha256]));
      const rightFiles = new Map((right.files || []).map((file) => [file.path, file.sha256]));
      const changed = [...new Set([...leftFiles.keys(), ...rightFiles.keys()])].filter(
        (file) => leftFiles.get(file) !== rightFiles.get(file),
      );
      differences.push(
        `${input}: output changed` + (changed.length ? ` (${changed.slice(0, 5).join(', ')})` : ''),
      );
    }
  }
  return differences;
};

const ORACLE_USAGE =
  'Usage: node products.js [--cache-keys] [--hydrate-cache] [--github-output <path>] [--glb-shard <i/n> | --determinism-only]';

const parseOracleArgs = (argv) => {
  const options = {
    glbShard: null,
    glb: true,
    determinism: true,
    cacheKeys: false,
    hydrateCache: false,
    githubOutput: '',
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--determinism-only') options.glb = false;
    else if (arg === '--cache-keys') options.cacheKeys = true;
    else if (arg === '--hydrate-cache') options.hydrateCache = true;
    else if (arg === '--github-output') options.githubOutput = argv[++i] ?? '';
    else if (arg === '--glb-shard') {
      options.glbShard = parseShardSpec(argv[++i] ?? '');
      options.determinism = false;
    } else throw new Error(`${ORACLE_USAGE}; unexpected argument: ${arg}`);
  }
  if (!options.glb && !options.determinism)
    throw new Error(`${ORACLE_USAGE}; --glb-shard and --determinism-only are exclusive`);
  return options;
};

const filterDomainArtifacts = (artifacts, domainMap, selectedDomains) => {
  const selected = new Set(selectedDomains);
  return artifacts.filter(
    (item) =>
      item.path === CATALOG_PATH ||
      (domainMap.size > 0 && selected.has(classifyReceiptFile(item.path, domainMap))),
  );
};

const runGlbGate = async (artifacts, shard, domainMap, selectedDomains) => {
  const scoped = domainMap
    ? filterDomainArtifacts(artifacts, domainMap, selectedDomains)
    : artifacts;
  const selected = selectGlbShard(listGlbPaths(scoped), shard);
  const rows = await validateGlbArtifacts(scoped, undefined, selected);
  const known = KNOWN_ISSUES.filter((item) => selected.has(item.path));
  const report = formatGateReport(gateIssues(rows, known));
  if (report.length) {
    console.error('ashfox product oracle failed: glTF validator gate.');
    for (const line of report) console.error(`- ${line}`);
    return false;
  }
  const scope = shard ? ` (shard ${shard.index}/${shard.total})` : '';
  console.log(`ashfox glTF validator gate ok: ${selected.size} GLBs${scope}`);
  return true;
};

/** Runs `work` and logs its wall time, so CI logs show where oracle time goes. */
const timed = async (label, work) => {
  const started = Date.now();
  const result = await work();
  console.log(
    `ashfox product oracle: ${label} took ${((Date.now() - started) / 1000).toFixed(1)} s`,
  );
  return result;
};

const runDeterminism = (pass1, pass2, domains = DOMAINS) => {
  const allDiffs = [];
  for (const domain of domains) {
    for (const diff of compareReports(pass1.reports[domain], pass2.reports[domain])) {
      allDiffs.push(`[${domain}] ${diff}`);
    }
  }
  if (allDiffs.length) {
    console.error('ashfox product oracle determinism check failed. Differences:');
    for (const difference of allDiffs) console.error(`- ${difference}`);
    return false;
  }
  console.log(`ashfox product oracle ok: ${domains.length} domains deterministic`);
  return true;
};

const emitCacheKeys = (closures, githubOutput) => {
  const hashes = hashDomainClosures(closures, SHOWCASE_DOMAINS, TOOLCHAIN, ROOT);
  const lines = `${SHOWCASE_DOMAINS.map((domain) => `${domain}=${hashes[domain]}`).join('\n')}\n`;
  if (githubOutput) fs.appendFileSync(githubOutput, lines, 'utf8');
  process.stdout.write(lines);
};

const writeScopeSummary = (scope) => {
  const { line, markdown } = formatDomainSummary(scope, DOMAINS);
  console.log(line);
  if (process.env.GITHUB_STEP_SUMMARY)
    fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, `${markdown}\n`, 'utf8');
};

const runOraclePasses = async (build, engine, rawSnapshot, scope, options) => {
  const forceNoCache = process.env.ASHFOX_ORACLE_NOCACHE === '1';
  if (!forceNoCache) hydrateDomainCaches(DOMAIN_CACHE_DIR, SHOWCASE_CACHE_DIR, SHOWCASE_DOMAINS);
  const cachedBefore = diskCacheFiles(SHOWCASE_CACHE_DIR);
  const restored = listCacheEntries(SHOWCASE_CACHE_DIR);
  const logDir = forceNoCache ? null : startTouchLog(build.DISK_CACHE_TOUCH_LOG_ENV);
  const pass1 = await timed('pass 1', () =>
    collectAllDomains(build, engine, {
      scope,
      rawSnapshot,
      noCache: forceNoCache,
      stdDir: options.stdDir,
    }),
  );
  logDiskCacheReuse(cachedBefore, diskCacheFiles(SHOWCASE_CACHE_DIR));
  if (logDir) {
    const ok = finishOracleSeed({
      build,
      cacheDir: SHOWCASE_CACHE_DIR,
      domainCacheDir: DOMAIN_CACHE_DIR,
      domains: SHOWCASE_DOMAINS,
      logDir,
      restored,
      scope,
    });
    if (!ok) return false;
  }
  if (options.glb) {
    const glbOk = await timed('glTF validator gate', () =>
      runGlbGate(pass1.artifacts, options.glbShard, pass1.domainMap, scope.domains),
    );
    if (!glbOk) return false;
  }
  if (!options.determinism) return true;
  const pass2 = await timed('pass 2 (no cache)', () =>
    collectAllDomains(build, engine, {
      scope,
      rawSnapshot,
      noCache: true,
      stdDir: options.stdDir,
    }),
  );
  return runDeterminism(pass1, pass2, scope.domains);
};

const selectBundleBuildKind = (scope, closures) => {
  const domains = scope.domains.filter((domain) => domain !== 'std');
  const [worldEntry] = DOMAIN_ENGINE_ENTRIES.worlds;
  if (
    domains.includes('worlds') ||
    scope.packs.some((name) => closures.packs[name].fileSet.has(worldEntry))
  ) {
    return 'world';
  }
  return domains.length === 1 ? DOMAIN_NAME_TO_KIND[domains[0]] : 'pack';
};

const readProductInputs = () => {
  register();
  const { readSnapshot } = require(resolveDomainBuildEntry('pack'));
  const rawSnapshot = readSnapshot(path.join(ROOT, 'docs/showcase', '.ashfoxworkspace'));
  const closures = buildDomainClosures({ root: ROOT, snapshot: rawSnapshot });
  return { rawSnapshot, closures };
};

const affectedProducts = (files) => selectProductScope(files, readProductInputs().closures);

const plannedProducts = (closures) => {
  const plan = process.env.ASHFOX_CI_PLAN
    ? require('./ciContract.mjs').readPlan(process.env.ASHFOX_CI_PLAN)
    : null;
  return plan?.scope.products ?? selectProductScope(null, closures);
};

const main = async () => {
  const options = parseOracleArgs(process.argv.slice(2));
  if (options.hydrateCache) {
    const count = hydrateDomainCaches(DOMAIN_CACHE_DIR, SHOWCASE_CACHE_DIR, SHOWCASE_DOMAINS);
    console.log(`ashfox product oracle: hydrated ${count} domain cache files`);
    return;
  }
  const { rawSnapshot, closures } = readProductInputs();
  if (options.cacheKeys) return emitCacheKeys(closures, options.githubOutput);
  const scope = plannedProducts(closures);
  writeScopeSummary(scope);
  if (scope.domains.length === 0) return;
  if (scope.domains.some((domain) => domain !== 'std')) {
    const { waitForMeshoptEncoder } = require('@ashfox/engine-core/exports/nonWorld');
    await waitForMeshoptEncoder();
  }
  const engine = scope.domains.includes('std') ? require(resolveDomainBuildEntry('std')) : null;
  const build = require(resolveDomainBuildEntry(selectBundleBuildKind(scope, closures)));
  if (!(await runOraclePasses(build, engine, rawSnapshot, scope, options))) process.exitCode = 1;
};

if (require.main === module) {
  main().catch((error) => {
    console.error(error);
    process.exitCode = 1;
  });
}

module.exports = Object.freeze({
  DOMAINS,
  affectedProducts,
  plannedProducts,
  canonical,
  classifyReceiptFile,
  collectAllDomains,
  compareReports,
  productDigest,
  runOraclePasses,
  showcaseInputs,
});
