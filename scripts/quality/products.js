'use strict';

/**
 * Product oracle: compiles the repository showcase workspace and standard library
 * in memory twice to verify build determinism across all 8 domains, while
 * validating every built GLB through gltf-validator. Zero committed hash seals.
 */
const fs = require('node:fs');
const path = require('node:path');
const { register } = require('../tests/tsRegister');
const { parseShardSpec } = require('../tests/discovery');
const { compareText, sha256 } = require('../shared');
const {
  KNOWN_ISSUES,
  formatGateReport,
  gateIssues,
  listGlbPaths,
  selectGlbShard,
  validateGlbArtifacts,
} = require('./gltfGate');

const ROOT = path.resolve(__dirname, '..', '..');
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

const PREFERRED_SUBSET_ENTRIES = Object.freeze({
  models: 'goblin_raider',
  sprites: 'iron_sword',
  sounds: 'storm',
  vfx: 'flame_cleave',
  structures: 'tavern',
  worlds: ['thornhold_basin', 'metro_crossing'],
});

const joinPkgPath = (root, rel) => {
  const clean = rel.replace(/^\.\//, '');
  return root ? `${root}/${clean}` : clean;
};

const pickSubsetSeedEntries = (pkg) => {
  const preferred = PREFERRED_SUBSET_ENTRIES[pkg.name];
  const names = Array.isArray(preferred) ? preferred : preferred ? [preferred] : [];
  const matched = names
    .map((name) => pkg.manifest.entries.find((e) => e.name === name))
    .filter(Boolean);
  return matched.length > 0 ? matched : [pkg.manifest.entries[0]];
};

const traceSubsetReachable = (config, fileByPath) => {
  const pkgByName = new Map(config.packages.map((p) => [p.name, p]));
  const keptEntries = new Set();
  const keptModules = new Set();
  const visitedFiles = new Set();
  const queue = [];
  const enqueue = (filePath) => {
    if (!visitedFiles.has(filePath) && fileByPath.has(filePath)) {
      visitedFiles.add(filePath);
      queue.push(filePath);
    }
  };
  for (const pkg of config.packages) {
    if (pkg.manifest.entries.length === 0) continue;
    for (const seed of pickSubsetSeedEntries(pkg)) {
      keptEntries.add(`${pkg.name}:${seed.name}`);
      enqueue(joinPkgPath(pkg.root, seed.path));
    }
  }
  while (queue.length > 0) {
    const current = queue.pop();
    const source = fileByPath.get(current)?.source ?? '';
    for (const match of source.matchAll(/\bimport\s+"([^"]+)"/g)) {
      const spec = match[1];
      if (spec.startsWith('std/')) continue;
      if (spec.startsWith('./') || spec.startsWith('../')) {
        const targetPath = path.posix.normalize(path.posix.join(path.posix.dirname(current), spec));
        const owner = config.packages.find((p) => targetPath.startsWith(`${p.root}/`));
        if (!owner) continue;
        const mod = (owner.manifest.modules || []).find(
          (m) => joinPkgPath(owner.root, m.path) === targetPath,
        );
        if (mod) keptModules.add(`${owner.name}:${mod.subpath}`);
        const ent = owner.manifest.entries.find(
          (e) => joinPkgPath(owner.root, e.path) === targetPath,
        );
        if (ent) keptEntries.add(`${owner.name}:${ent.name}`);
        enqueue(targetPath);
        continue;
      }
      const slash = spec.indexOf('/');
      if (slash <= 0) continue;
      const targetPkg = pkgByName.get(spec.slice(0, slash));
      const sub = `./${spec.slice(slash + 1)}`;
      const mod = (targetPkg?.manifest.modules || []).find((m) => m.subpath === sub);
      if (targetPkg && mod) {
        keptModules.add(`${targetPkg.name}:${sub}`);
        enqueue(joinPkgPath(targetPkg.root, mod.path));
      }
    }
  }
  return { keptEntries, keptModules, visitedFiles };
};

const determinismSubsetSnapshot = (snapshot) => {
  const totalEntries = snapshot.config.packages.reduce(
    (sum, p) => sum + p.manifest.entries.length,
    0,
  );
  const fileByPath = new Map(snapshot.files.map((f) => [f.path, f]));
  const { keptEntries, keptModules, visitedFiles } = traceSubsetReachable(
    snapshot.config,
    fileByPath,
  );
  if (keptEntries.size >= totalEntries) return { snapshot, subset: false };
  const rawPkgs = snapshot.config.packages
    .map((pkg) => {
      const entries = pkg.manifest.entries.filter((e) => keptEntries.has(`${pkg.name}:${e.name}`));
      const modules = (pkg.manifest.modules || []).filter((m) =>
        keptModules.has(`${pkg.name}:${m.subpath}`),
      );
      if (entries.length === 0 && modules.length === 0) return null;
      return { ...pkg, manifest: { ...pkg.manifest, entries, modules } };
    })
    .filter(Boolean);
  const keptPkgNames = new Set(rawPkgs.map((p) => p.name));
  const packages = rawPkgs.map((pkg) => ({
    ...pkg,
    manifest: {
      ...pkg.manifest,
      dependencies: (pkg.manifest.dependencies || []).filter((d) => keptPkgNames.has(d.name)),
    },
  }));
  const exports = snapshot.config.exports.filter((exp) =>
    keptEntries.has(`${exp.entry.packageName}:${exp.entry.entryName}`),
  );
  const keptExportNames = new Set(exports.map((e) => e.name));
  const packs = (snapshot.config.packs || []).filter((pack) =>
    (pack.assets || []).every((asset) => keptExportNames.has(asset.source)),
  );
  const nextConfig = { ...snapshot.config, packages, exports, packs };
  return {
    subset: true,
    snapshot: {
      ...snapshot,
      config: nextConfig,
      configuration: JSON.stringify(nextConfig),
      files: snapshot.files.filter((f) => visitedFiles.has(f.path)),
    },
  };
};

const buildShowcaseDomainReports = async (build, { subset = false, noCache = false } = {}) => {
  const input = 'showcase/.ashfoxworkspace';
  const rawSnapshot = build.readSnapshot(path.join(ROOT, input));
  const { snapshot } = subset ? determinismSubsetSnapshot(rawSnapshot) : { snapshot: rawSnapshot };
  const bundle = await build.compileNodeBundle(
    snapshot,
    TOOLCHAIN,
    undefined,
    noCache ? { noCache: true } : undefined,
  );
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

const collectAllDomains = async (build, engine, options) => {
  const showcase = await buildShowcaseDomainReports(build, options);
  return {
    reports: { ...showcase.reports, std: buildStdDomainReport(engine) },
    artifacts: showcase.artifacts,
  };
};

const stripWorkspaceHash = (bytes) => {
  const clone = { ...JSON.parse(Buffer.from(bytes).toString('utf8')) };
  delete clone.workspaceHash;
  delete clone.revision;
  return JSON.stringify(canonical(clone));
};

const compareSubsetReports = (expected, actual, domain, expArtifacts, actArtifacts) => {
  if (domain === 'std') return compareReports(expected, actual);
  const expInput = expected.inputs[0];
  const actInput = actual.inputs[0];
  if (!expInput || !actInput) return compareReports(expected, actual);
  const expAssets = new Map((expInput.assets || []).map((a) => [a.id, JSON.stringify(a)]));
  const expFiles = new Map((expInput.files || []).map((f) => [f.path, f.sha256]));
  const diffs = [];
  for (const asset of actInput.assets || []) {
    if (expAssets.get(asset.id) !== JSON.stringify(asset)) diffs.push(`asset:${asset.id}`);
  }
  for (const file of actInput.files || []) {
    if (domain === CATALOG_DOMAIN && file.path === CATALOG_PATH) continue;
    if (expFiles.get(file.path) === file.sha256) continue;
    if (file.path.endsWith('/ashfox-lineage.json')) {
      const a = expArtifacts.get(file.path);
      const b = actArtifacts.get(file.path);
      if (a && b && stripWorkspaceHash(a) === stripWorkspaceHash(b)) continue;
    }
    diffs.push(file.path);
  }
  return diffs.length
    ? [`${actInput.input}: output changed (${diffs.slice(0, 5).join(', ')})`]
    : [];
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
  'Usage: node products.js [--full-determinism] [--glb-shard <index>/<total> | --determinism-only]';

/**
 * CI shards the oracle: `--glb-shard k/n` validates one GLB partition and skips determinism;
 * `--determinism-only` runs both passes over every domain without the GLB gate. With no
 * flag one process runs the whole oracle. The union of all shards equals the full run.
 */
const parseOracleArgs = (argv, env) => {
  const options = {
    fullDeterminism: env.ASHFOX_FULL_DETERMINISM === '1',
    glbShard: null,
    glb: true,
    determinism: true,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--full-determinism') options.fullDeterminism = true;
    else if (arg === '--determinism-only') options.glb = false;
    else if (arg === '--glb-shard') {
      options.glbShard = parseShardSpec(argv[++i] ?? '');
      options.determinism = false;
    } else throw new Error(`${ORACLE_USAGE}; unexpected argument: ${arg}`);
  }
  if (!options.glb && !options.determinism) {
    throw new Error(`${ORACLE_USAGE}; --glb-shard and --determinism-only are exclusive`);
  }
  return options;
};

const runGlbGate = async (artifacts, shard) => {
  const selected = selectGlbShard(listGlbPaths(artifacts), shard);
  const rows = await validateGlbArtifacts(artifacts, undefined, selected);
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

const runDeterminism = async (build, engine, pass1, fullDeterminism) => {
  const pass2 = await collectAllDomains(build, engine, { subset: !fullDeterminism, noCache: true });
  const expArtifacts = new Map(pass1.artifacts.map((a) => [a.path, a.bytes]));
  const actArtifacts = new Map(pass2.artifacts.map((a) => [a.path, a.bytes]));
  const allDiffs = [];
  for (const domain of DOMAINS) {
    const diffs = fullDeterminism
      ? compareReports(pass1.reports[domain], pass2.reports[domain])
      : compareSubsetReports(
          pass1.reports[domain],
          pass2.reports[domain],
          domain,
          expArtifacts,
          actArtifacts,
        );
    for (const diff of diffs) allDiffs.push(`[${domain}] ${diff}`);
  }
  if (allDiffs.length) {
    console.error('ashfox product oracle determinism check failed. Differences:');
    for (const difference of allDiffs) console.error(`- ${difference}`);
    return false;
  }
  console.log(`ashfox product oracle ok: ${DOMAINS.length} domains deterministic`);
  return true;
};

const main = async () => {
  const options = parseOracleArgs(process.argv.slice(2), process.env);
  register();
  const build = require('@ashfox/asset-build');
  const engine = require('@ashfox/engine-core');
  await engine.waitForMeshoptEncoder();
  const forceNoCache = process.env.ASHFOX_ORACLE_NOCACHE === '1';
  const pass1 = await collectAllDomains(build, engine, { noCache: forceNoCache });
  if (options.glb && !(await runGlbGate(pass1.artifacts, options.glbShard))) {
    process.exitCode = 1;
    return;
  }
  if (
    options.determinism &&
    !(await runDeterminism(build, engine, pass1, options.fullDeterminism))
  ) {
    process.exitCode = 1;
  }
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
  determinismSubsetSnapshot,
  productDigest,
  showcaseInputs,
});
