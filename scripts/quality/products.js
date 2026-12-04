'use strict';

/**
 * Product oracle: compiles the repository showcase workspace and standard library
 * in memory, comparing domain-split digests against committed baselines under
 * scripts/quality/products-baseline/{models,sprites,vfx,sounds,structures,worlds,packs,std}.json.
 * Every product kind and every receipt file maps to exactly one domain; anything
 * unclassified throws instead of being filed under another domain. Every built GLB must pass
 * the glTF validator gate before digests are compared or sealed.
 */
const fs = require('node:fs');
const path = require('node:path');
const { register } = require('ts-node');
const { compareText, readJson, sha256 } = require('../shared');
const { formatGateReport, gateIssues, listGlbPaths, validateGlbArtifacts } = require('./gltfGate');

const ROOT = path.resolve(__dirname, '..', '..');
const BASELINE_DIR = path.join(__dirname, 'products-baseline');
const TOOLCHAIN = 'ashfox-product-oracle:2';
const DOMAINS = Object.freeze([
  'models',
  'sprites',
  'vfx',
  'sounds',
  'structures',
  'worlds',
  'packs',
  'std',
]);
const SHOWCASE_DOMAINS = Object.freeze(DOMAINS.filter((domain) => domain !== 'std'));
const KIND_TO_DOMAIN = Object.freeze({
  model: 'models',
  sprite: 'sprites',
  vfx: 'vfx',
  sound: 'sounds',
  structure: 'structures',
  world: 'worlds',
});
/** The bundle catalog keeps its historical home beside `catalogHash`. */
const CATALOG_PATH = 'catalog.json';
const CATALOG_DOMAIN = 'structures';

const domainForKind = (kind) => {
  const domain = KIND_TO_DOMAIN[kind];
  if (!domain) throw new Error(`Product oracle has no domain for product kind "${kind}"`);
  return domain;
};

const canonical = (value) => {
  if (value instanceof Uint8Array) return { bytes: sha256(value) };
  if (Array.isArray(value)) return value.map(canonical);
  if (value && typeof value === 'object') {
    return Object.fromEntries(
      Object.keys(value)
        .sort()
        .map((key) => [key, canonical(value[key])]),
    );
  }
  return value;
};

const digestValue = (value) => sha256(JSON.stringify(canonical(value)));

/** World state holds typed-array fields (heightfield); digest their bytes, not per-index keys. */
const viewBytes = (value) => new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
const canonicalWithViews = (value) => {
  if (ArrayBuffer.isView(value)) return { bytes: sha256(viewBytes(value)) };
  if (Array.isArray(value)) return value.map(canonicalWithViews);
  if (value && typeof value === 'object') {
    return Object.fromEntries(
      Object.keys(value)
        .sort()
        .map((key) => [key, canonicalWithViews(value[key])]),
    );
  }
  return value;
};
const digestWorldValue = (value) => sha256(JSON.stringify(canonicalWithViews(value)));

/** Deterministic stand-in for WASM Vorbis encoding so pack assembly is covered without encoder overhead. */
const identityEncoder = Object.freeze({
  fingerprint: 'ashfox-product-oracle:identity-vorbis',
  encode: async (wav) => Uint8Array.from(wav),
});

const domainBaselinePath = (domain, dir = BASELINE_DIR) => path.join(dir, `${domain}.json`);

const showcaseInputs = (root = ROOT) => {
  const ws = path.join(root, 'showcase', '.ashfoxworkspace');
  return fs.existsSync(ws) ? ['showcase/.ashfoxworkspace'] : [];
};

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
  if (product.kind === 'sprite')
    return { entry, kind: product.kind, sha256: sha256(product.sprite.png) };
  if (product.kind === 'sound') {
    return {
      entry,
      kind: product.kind,
      variants: product.sounds.map((sound) => ({ id: sound.variant, sha256: sha256(sound.wav) })),
    };
  }
  if (product.kind === 'structure') {
    return {
      entry,
      kind: product.kind,
      nbt: sha256(product.structure.nbt),
      playableMeta: digestValue(product.structure.playableMeta),
      document: digestValue(product.structure.document),
    };
  }
  if (product.kind === 'vfx') {
    return { entry, kind: product.kind, glb: sha256(product.glb), spec: digestValue(product.spec) };
  }
  if (product.kind === 'world') {
    return {
      entry,
      kind: product.kind,
      world: digestWorldValue(product.world),
      bundle: digestWorldValue(product.bundle),
      audit: digestWorldValue(product.audit),
    };
  }
  if (product.kind === 'model') {
    return { entry, kind: product.kind, sha256: digestValue(product.model) };
  }
  throw new Error(`Product oracle cannot digest product kind "${product.kind}"`);
};

const receiptDomainMap = (config, products) => {
  const entryKind = new Map(
    products.map((p) => [`${p.entry.packageName}/${p.entry.entryName}`, domainForKind(p.kind)]),
  );
  const map = new Map();
  for (const exp of config.exports || []) {
    const key = `${exp.entry.packageName}/${exp.entry.entryName}`;
    const domain = entryKind.get(key);
    if (!domain) throw new Error(`Product oracle: export "${exp.name}" has no compiled product`);
    map.set(`assets/${exp.name}/`, domain);
  }
  for (const pack of config.packs || []) map.set(`assets/${pack.name}/`, 'packs');
  return map;
};

const classifyReceiptFile = (filePath, domainMap) => {
  if (filePath === CATALOG_PATH) return CATALOG_DOMAIN;
  for (const [prefix, domain] of domainMap) {
    if (filePath.startsWith(prefix)) return domain;
  }
  throw new Error(`Product oracle cannot classify receipt file "${filePath}"`);
};

const buildShowcaseDomainReports = async (build) => {
  const input = 'showcase/.ashfoxworkspace';
  const snapshot = build.readSnapshot(path.join(ROOT, input));
  const checked = build.checkSnapshot(snapshot);
  const bundle = await build.compileBundle(snapshot, TOOLCHAIN, identityEncoder, checked);
  const domainMap = receiptDomainMap(snapshot.config, checked.products);
  const byDomain = Object.fromEntries(
    SHOWCASE_DOMAINS.map((d) => [d, { products: [], files: [] }]),
  );
  for (const product of checked.products) {
    byDomain[domainForKind(product.kind)].products.push(productDigest(product));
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
            sourceHash: checked.sourceHash,
            ...(domain === CATALOG_DOMAIN ? { catalogHash: bundle.receipt.catalogHash } : {}),
            products: bucket.products.sort((a, b) => compareText(a.entry, b.entry)),
            files: bucket.files.sort((a, b) => compareText(a.path, b.path)),
          },
        ],
      },
    ]),
  );
  return { reports, artifacts: bundle.artifacts };
};

const buildStdDomainReport = (engine) => {
  const stdDir = path.join(ROOT, 'library', 'std');
  const relFiles = walkAshfoxFiles(stdDir);
  const virtualLibs = new Map();
  const modules = [];
  const modInputs = [];
  for (const rel of relFiles) {
    const logicalPath = `library/std/${rel}`;
    const source = fs.readFileSync(path.join(stdDir, rel), 'utf8');
    const spec = engine.virtualLibrarySpecifierFromPath(logicalPath);
    if (!spec) throw new Error(`Non-canonical stdlib path: ${logicalPath}`);
    virtualLibs.set(spec, source);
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
  const modResult = engine.checkWorkspaceModularity(modInputs);
  if (!modResult.ok) throw new Error('std modularity check failed');
  return {
    format: 'ashfox-product-oracle',
    version: 1,
    domain: 'std',
    toolchain: TOOLCHAIN,
    inputs: [
      {
        input: 'library/std',
        ok: true,
        sourceHash: digestValue(modules.map((m) => [m.path, m.sha256])),
        modules,
      },
    ],
  };
};

const collectAllDomains = async (build, engine) => {
  const showcase = await buildShowcaseDomainReports(build);
  return {
    reports: { ...showcase.reports, std: buildStdDomainReport(engine) },
    artifacts: showcase.artifacts,
  };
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

const main = async () => {
  register({
    transpileOnly: true,
    compilerOptions: { module: 'CommonJS', moduleResolution: 'Node' },
  });
  const build = require('@ashfox/asset-build');
  const engine = require('@ashfox/engine-core');
  const { reports, artifacts } = await collectAllDomains(build, engine);
  const gltfRows = await validateGlbArtifacts(artifacts, require('gltf-validator'));
  const gltfReport = formatGateReport(gateIssues(gltfRows));
  if (gltfReport.length) {
    console.error('ashfox product oracle failed: glTF validator gate.');
    for (const line of gltfReport) console.error(`- ${line}`);
    process.exitCode = 1;
    return;
  }
  const glbCount = listGlbPaths(artifacts).length;
  console.log(`ashfox glTF validator gate ok: ${glbCount} GLBs`);
  if (process.argv.includes('--write')) {
    fs.mkdirSync(BASELINE_DIR, { recursive: true });
    for (const domain of DOMAINS) {
      fs.writeFileSync(domainBaselinePath(domain), JSON.stringify(reports[domain], null, 2) + '\n');
    }
    console.log(`ashfox product oracle sealed: ${DOMAINS.length} domains`);
    return;
  }
  const allDiffs = [];
  for (const domain of DOMAINS) {
    const file = domainBaselinePath(domain);
    const diffs = compareReports(readJson(file), reports[domain]);
    for (const diff of diffs) allDiffs.push(`[${domain}] ${diff}`);
  }
  if (allDiffs.length) {
    console.error('ashfox product oracle failed. Differences:');
    for (const difference of allDiffs) console.error(`- ${difference}`);
    console.error('Reseal with `npm run quality:products:seal` only for intended output changes.');
    process.exitCode = 1;
    return;
  }
  console.log(`ashfox product oracle ok: ${DOMAINS.length} domains unchanged`);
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
  compareReports,
  domainBaselinePath,
  productDigest,
  showcaseInputs,
});
