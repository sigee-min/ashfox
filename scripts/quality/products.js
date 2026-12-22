'use strict';

// Product oracle: deterministic showcase and std builds; validates all GLBs
// through gltf-validator, with no committed hash seals.
const fs = require('node:fs');
const path = require('node:path');
const { TOOLCHAIN, readProductSnapshot } = require('./ciProducts');
const { compareText, sha256 } = require('../shared');
const { DOMAINS, SHOWCASE_DOMAINS, assertBundleCoverage } = require('./productSubset');
const { finishOracleSeed, hydrateDomainCaches, startTouchLog } = require('./oracleCacheSeed');
const { validateGlbArtifacts } = require('./gltfGate');

const {
  DOMAIN_NAME_TO_KIND,
  resolveDomainBuildEntry,
} = require('@ashfox/asset-build/entries/table');

const ROOT = path.resolve(__dirname, '..', '..');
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
const SHOWCASE_INPUT = 'docs/showcase/.ashfoxworkspace';
const ORACLE_ROLES = new Set(['local', 'cached', 'nocache']);
const REPORT_KEYS = ['format', 'version', 'domain', 'toolchain', 'inputs'];
const SHOWCASE_INPUT_KEYS = ['input', 'ok', 'sourceHash', 'assets', 'files'];
const CATALOG_INPUT_KEYS = ['input', 'ok', 'sourceHash', 'catalogHash', 'assets', 'files'];
const STD_INPUT_KEYS = ['input', 'ok', 'sourceHash', 'modules'];
const ASSET_KEYS = ['id', 'kind', 'metadata'];
const FILE_KEYS = ['path', 'sha256'];
const MODULE_KEYS = ['path', 'specifier', 'sha256', 'exports', 'imports', 'params'];

const resolveRole = (value) => {
  if (value === undefined || value === '') return 'local';
  if (!ORACLE_ROLES.has(value)) throw new Error(`Invalid ASHFOX_ORACLE_ROLE "${value}"`);
  return value;
};

const assertRecordKeys = (value, expected, label) => {
  if (!value || typeof value !== 'object' || Array.isArray(value))
    throw new Error(`Product oracle invalid record: ${label}`);
  const keys = Object.keys(value);
  const missing = expected.filter((k) => !Object.hasOwn(value, k));
  const extra = keys.filter((k) => !expected.includes(k));
  if (missing.length || extra.length)
    throw new Error(
      `Product oracle invalid keys for ${label}: missing=[${missing.join(',')}] extra=[${extra.join(',')}]`,
    );
};

const assertText = (value, label) => {
  if (typeof value !== 'string' || !value.length)
    throw new Error(`Product oracle missing ${label}`);
  return value;
};

const assertUnique = (set, value, label) => {
  if (set.has(value)) throw new Error(`Product oracle duplicate ${label}: ${value}`);
  set.add(value);
};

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
    const { exportStructureNbt } = require('@ashfox/engine-core/exports/nonWorld');
    return {
      entry,
      kind,
      nbt: sha256(exportStructureNbt(product.structure)),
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

const buildShowcaseDomainReports = async (build, { rawSnapshot, noCache = false } = {}) => {
  const input = SHOWCASE_INPUT;
  const snapshot = rawSnapshot ?? build.readSnapshot(path.join(ROOT, input));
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
  const reports = Object.fromEntries(
    Object.entries(byDomain).map(([domain, bucket]) => [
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
  return { reports, artifacts: bundle.artifacts };
};

const STD_LOGICAL_ROOT = 'library/std';
const STD_ROOT = `packages/${STD_LOGICAL_ROOT}`;
const buildStdDomainReport = (engine, stdDir = path.join(ROOT, STD_ROOT)) => {
  const modules = [];
  const modInputs = [];
  for (const rel of walkAshfoxFiles(stdDir)) {
    const logicalPath = `${STD_LOGICAL_ROOT}/${rel}`;
    const source = fs.readFileSync(path.join(stdDir, rel), 'utf8');
    const spec = engine.virtualLibrarySpecifierFromPath(logicalPath);
    if (!spec) throw new Error(`Non-canonical stdlib path: ${logicalPath}`);
    modInputs.push({ path: logicalPath, source });
    const desc = engine.describeVirtualModule(spec, source);
    modules.push({
      path: `${STD_ROOT}/${rel}`,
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
        input: STD_ROOT,
        ok: true,
        sourceHash: digestValue(modules.map((m) => [m.path, m.sha256])),
        modules,
      },
    ],
  };
};

const collectAllDomains = async (build, engine, options = {}) => {
  const showcase = await buildShowcaseDomainReports(build, options);
  showcase.reports.std = buildStdDomainReport(engine, options.stdDir);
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

const runGlbGate = async (artifacts, log = console.log) => {
  const rows = await validateGlbArtifacts(artifacts);
  if (rows.length) {
    console.error('ashfox product oracle failed: glTF validator gate.');
    for (const row of rows)
      console.error(`- ${row.path}: ${row.severity} ${row.code} x${row.count} (${row.sample})`);
    return false;
  }
  log('ashfox glTF validator gate ok');
  return true;
};

/** Runs `work` and logs its wall time, so CI logs show where oracle time goes. */
const timed = async (label, work, log = console.log) => {
  const started = Date.now();
  const result = await work();
  log(`ashfox product oracle: ${label} took ${((Date.now() - started) / 1000).toFixed(1)} s`);
  return result;
};

const runDeterminism = (pass1, pass2, log = console.log) => {
  const allDiffs = [];
  for (const domain of DOMAINS) {
    for (const diff of compareReports(pass1.reports[domain], pass2.reports[domain])) {
      allDiffs.push(`[${domain}] ${diff}`);
    }
  }
  if (allDiffs.length) {
    console.error('ashfox product oracle determinism check failed. Differences:');
    for (const difference of allDiffs) console.error(`- ${difference}`);
    return false;
  }
  log(`ashfox product oracle ok: ${DOMAINS.length} domains deterministic`);
  return true;
};

const writeDomainSummary = () => {
  console.log(
    `ashfox product oracle scope (full-scope): ${DOMAINS.length}/${DOMAINS.length} domains; affected: ${DOMAINS.join(', ')} (all)`,
  );
  if (process.env.GITHUB_STEP_SUMMARY) {
    const rows = DOMAINS.map((domain) => `| ${domain} | affected |`);
    fs.appendFileSync(
      process.env.GITHUB_STEP_SUMMARY,
      `### Product oracle domain scope (full-scope)\n\n| Domain | Status |\n| --- | --- |\n${rows.join('\n')}\n\n`,
    );
  }
};

const normalizeShowcaseDomain = (domain, report, seen) => {
  const item = report.inputs[0];
  const expectedKeys = domain === CATALOG_DOMAIN ? CATALOG_INPUT_KEYS : SHOWCASE_INPUT_KEYS;
  assertRecordKeys(item, expectedKeys, `${domain}.inputs[0]`);
  if (item.input !== SHOWCASE_INPUT || item.ok !== true)
    throw new Error(`Product oracle invalid input record for ${domain}: ${item.input}`);
  assertText(item.sourceHash, `${domain}.sourceHash`);
  if (domain === CATALOG_DOMAIN) assertText(item.catalogHash, `${domain}.catalogHash`);
  if (!Array.isArray(item.assets) || !Array.isArray(item.files))
    throw new Error(`Product oracle missing arrays for ${domain}`);
  const assets = item.assets.map((asset, i) => {
    assertRecordKeys(asset, ASSET_KEYS, `${domain}.assets[${i}]`);
    assertUnique(seen.assets, assertText(asset.id, `${domain}.asset.id`), 'asset id');
    assertText(asset.kind, `${domain}.asset.kind`);
    if (asset.metadata === undefined)
      throw new Error(`Product oracle missing metadata for ${asset.id}`);
    return { id: asset.id, kind: asset.kind, metadata: canonical(asset.metadata) };
  });
  const files = item.files.map((file, i) => {
    assertRecordKeys(file, FILE_KEYS, `${domain}.files[${i}]`);
    assertUnique(seen.files, assertText(file.path, `${domain}.file.path`), 'file path');
    return { path: file.path, sha256: assertText(file.sha256, `${domain}.file.sha256`) };
  });
  assets.sort((a, b) => compareText(a.id, b.id));
  files.sort((a, b) => compareText(a.path, b.path));
  const normalized = {
    format: report.format,
    version: report.version,
    domain,
    toolchain: report.toolchain,
    inputs: [
      {
        input: item.input,
        ok: true,
        sourceHash: item.sourceHash,
        ...(domain === CATALOG_DOMAIN ? { catalogHash: item.catalogHash } : {}),
        assets,
        files,
      },
    ],
  };
  const entries = [
    ...assets.map((a) => ({ kind: 'asset', key: a.id, sha256: digestValue(a) })),
    ...files.map((f) => ({ kind: 'file', key: f.path, sha256: f.sha256 })),
  ];
  return { normalized, summary: `assets=${assets.length} files=${files.length}`, entries };
};

const normalizeStdDomain = (report, seen) => {
  const item = report.inputs[0];
  assertRecordKeys(item, STD_INPUT_KEYS, 'std.inputs[0]');
  if (item.input !== STD_ROOT || item.ok !== true)
    throw new Error(`Product oracle invalid input record for std: ${item.input}`);
  assertText(item.sourceHash, 'std.sourceHash');
  if (!Array.isArray(item.modules)) throw new Error('Product oracle missing modules for std');
  const modules = item.modules.map((mod, i) => {
    assertRecordKeys(mod, MODULE_KEYS, `std.modules[${i}]`);
    assertUnique(seen.modulePaths, assertText(mod.path, 'std.module.path'), 'std module path');
    assertUnique(
      seen.moduleSpecs,
      assertText(mod.specifier, 'std.module.specifier'),
      'std module specifier',
    );
    assertText(mod.sha256, 'std.module.sha256');
    for (const field of ['exports', 'imports', 'params']) {
      if (!Array.isArray(mod[field]))
        throw new Error(`Product oracle invalid ${field} for ${mod.path}`);
    }
    return {
      path: mod.path,
      specifier: mod.specifier,
      sha256: mod.sha256,
      exports: [...mod.exports].sort(compareText),
      imports: [...mod.imports].sort(compareText),
      params: [...mod.params].sort(compareText),
    };
  });
  modules.sort((a, b) => compareText(a.path, b.path));
  const normalized = {
    format: report.format,
    version: report.version,
    domain: 'std',
    toolchain: report.toolchain,
    inputs: [{ input: item.input, ok: true, sourceHash: item.sourceHash, modules }],
  };
  const entries = modules.map((m) => ({ kind: 'module', key: m.path, sha256: digestValue(m) }));
  return { normalized, summary: `modules=${modules.length}`, entries };
};

const digestReports = (reports) => {
  assertRecordKeys(reports, DOMAINS, 'reports');
  const seen = {
    assets: new Set(),
    files: new Set(),
    modulePaths: new Set(),
    moduleSpecs: new Set(),
  };
  const normalizedList = [];
  const domains = {};
  for (const domain of DOMAINS) {
    const report = reports[domain];
    assertRecordKeys(report, REPORT_KEYS, domain);
    if (
      report.format !== 'ashfox-product-oracle' ||
      report.version !== 1 ||
      report.domain !== domain
    )
      throw new Error(`Product oracle invalid report header for ${domain}`);
    assertText(report.toolchain, `${domain}.toolchain`);
    if (!Array.isArray(report.inputs) || report.inputs.length !== 1)
      throw new Error(`Product oracle expected exactly one input record for ${domain}`);
    const out =
      domain === 'std'
        ? normalizeStdDomain(report, seen)
        : normalizeShowcaseDomain(domain, report, seen);
    normalizedList.push(out.normalized);
    domains[domain] = {
      sha256: digestValue(out.normalized),
      summary: out.summary,
      entries: out.entries,
    };
  }
  return { digest: digestValue(normalizedList), domains };
};

const logDigest = (result, log = console.log) => {
  log(`ashfox product oracle digest: ${result.digest}`);
  for (const domain of DOMAINS) {
    const info = result.domains[domain];
    log(`ashfox product oracle domain ${domain} sha256=${info.sha256} ${info.summary}`);
    for (const entry of info.entries)
      log(
        `ashfox product oracle entry ${domain} ${entry.kind} ${entry.key} sha256=${entry.sha256}`,
      );
  }
};

const logResources = (log = console.log) => {
  const ru = process.resourceUsage();
  log(
    `ashfox product oracle resources: maxRSS=${ru.maxRSS} KiB user=${(ru.userCPUTime / 1e6).toFixed(1)} s sys=${(ru.systemCPUTime / 1e6).toFixed(1)} s`,
  );
};

const runOraclePasses = async (build, engine, rawSnapshot, stdDir, options = {}) => {
  const role = options.role;
  if (!ORACLE_ROLES.has(role)) throw new Error(`Invalid ASHFOX_ORACLE_ROLE "${role}"`);
  const log = options.quiet ? () => {} : console.log;
  const forceNoCache = role === 'nocache' || process.env.ASHFOX_ORACLE_NOCACHE === '1';
  if (role === 'nocache') {
    const pass = await timed(
      'pass 2 (no cache)',
      () => collectAllDomains(build, engine, { rawSnapshot, noCache: true, stdDir }),
      log,
    );
    if (!(await timed('glTF validator gate', () => runGlbGate(pass.artifacts, log), log)))
      return false;
    const result = digestReports(pass.reports);
    logDigest(result, log);
    if (options.outputPath) fs.appendFileSync(options.outputPath, `digest=${result.digest}\n`);
    logResources(log);
    return true;
  }
  const restored = forceNoCache
    ? null
    : hydrateDomainCaches(DOMAIN_CACHE_DIR, SHOWCASE_CACHE_DIR, SHOWCASE_DOMAINS);
  const logDir = forceNoCache ? null : startTouchLog(build.DISK_CACHE_TOUCH_LOG_ENV);
  const pass1 = await timed(
    'pass 1',
    () => collectAllDomains(build, engine, { rawSnapshot, noCache: forceNoCache, stdDir }),
    log,
  );
  if (logDir) {
    const ok = finishOracleSeed({
      build,
      cacheDir: SHOWCASE_CACHE_DIR,
      domainCacheDir: DOMAIN_CACHE_DIR,
      domains: SHOWCASE_DOMAINS,
      logDir,
      restored,
    });
    if (!ok) return false;
  }
  if (!(await timed('glTF validator gate', () => runGlbGate(pass1.artifacts, log), log)))
    return false;
  if (role === 'cached') {
    const result = digestReports(pass1.reports);
    logDigest(result, log);
    if (options.outputPath) fs.appendFileSync(options.outputPath, `digest=${result.digest}\n`);
    logResources(log);
    return true;
  }
  const pass2 = await timed(
    'pass 2 (no cache)',
    () => collectAllDomains(build, engine, { rawSnapshot, noCache: true, stdDir }),
    log,
  );
  logResources(log);
  if (!runDeterminism(pass1, pass2, log)) return false;
  const d1 = digestReports(pass1.reports);
  const d2 = digestReports(pass2.reports);
  if (d1.digest !== d2.digest) {
    console.error(`ashfox product oracle digest mismatch: ${d1.digest} != ${d2.digest}`);
    return false;
  }
  log(`ashfox product oracle digest: ${d1.digest}`);
  return true;
};

const main = async () => {
  if (process.argv.length > 2) throw new Error('Unexpected product oracle arguments');
  const role = resolveRole(process.env.ASHFOX_ORACLE_ROLE);
  const rawSnapshot = readProductSnapshot();
  writeDomainSummary();
  const { waitForMeshoptEncoder } = require('@ashfox/engine-core/exports/nonWorld');
  await waitForMeshoptEncoder();
  const engine = require(resolveDomainBuildEntry('std'));
  const build = require(resolveDomainBuildEntry('world'));
  const ok = await runOraclePasses(build, engine, rawSnapshot, undefined, {
    role,
    outputPath: process.env.GITHUB_OUTPUT,
  });
  if (!ok) process.exitCode = 1;
};

if (require.main === module) {
  main().catch((error) => {
    console.error(error);
    process.exitCode = 1;
  });
}

module.exports = Object.freeze({
  DOMAINS,
  canonical,
  classifyReceiptFile,
  collectAllDomains,
  compareReports,
  digestReports,
  productDigest,
  resolveRole,
  runOraclePasses,
  showcaseInputs,
});
