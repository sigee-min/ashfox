const fs = require('node:fs');
const path = require('node:path');

const variant = process.argv[2];
const root = path.join('/tmp/sdf2582-cal', variant);
process.chdir(root);

const { register } = require(path.join(root, 'scripts/tests/tsRegister'));
register();

const { MeshoptEncoder, MeshoptDecoder } = require(path.join(root, 'node_modules/meshoptimizer'));
const engine = require(path.join(root, 'packages/engine-core/src/index.ts'));
const { compileDirectoryWorkspace } = require(
  path.join(root, 'packages/engine-core/src/exports/workspace.ts'),
);
const { rampFromProfile, PRESET_PROFILES, relativeLuminance } = require(
  path.join(root, 'packages/engine-core/src/textures/oklch.ts'),
);
const deriveRamp = (hex, preset) => rampFromProfile(hex, PRESET_PROFILES[preset]);
const { analyzeSceneGeometry } = require(
  path.join(root, 'packages/engine-core/src/audit/model/geometry.ts'),
);
const { analyzeRasterStats } = require(
  path.join(root, 'packages/engine-core/src/audit/raster/rasterStats.ts'),
);
const { sliceShowcaseWorkspaceCached, showcaseEntryNames } = require(
  path.join(root, 'packages/engine-core/tests/support/showcasecache.ts'),
);
const { loadStdLibsCached } = require(
  path.join(root, 'packages/engine-core/tests/support/stdlibs.ts'),
);

const collectFiles = (dir, base = dir) => {
  const out = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name === 'dist' || entry.name === 'outpost') continue;
      out.push(...collectFiles(full, base));
    } else if (entry.name.endsWith('.ashfox')) {
      out.push({
        path: path.relative(base, full).replace(/\\/g, '/'),
        source: fs.readFileSync(full, 'utf8'),
      });
    }
  }
  return out.sort((a, b) => a.path.localeCompare(b.path));
};

const compileWorkspaceModels = (wsDir, stdLibs) => {
  const cfgPath = path.join(wsDir, '.ashfoxworkspace');
  const raw = JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
  const modelPkg = raw.packages.find((p) => p.name === 'models');
  const depNames = new Set([
    'models',
    ...(modelPkg.manifest.dependencies || []).map((d) => (typeof d === 'string' ? d : d.name)),
  ]);
  const keptPkgs = raw.packages.filter((p) => depNames.has(p.name));
  const declaredPaths = new Set();
  for (const pkg of keptPkgs) {
    const r = pkg.root.replace(/\/+$/u, '');
    for (const e of pkg.manifest.entries || []) declaredPaths.add(`${r}/${e.path}`);
    for (const m of pkg.manifest.modules || []) declaredPaths.add(`${r}/${m.path}`);
  }
  const filteredCfg = JSON.stringify({
    ...raw,
    packages: keptPkgs,
    exports: [],
    packs: [],
  });
  const files = collectFiles(wsDir).filter((f) => declaredPaths.has(f.path));
  const res = compileDirectoryWorkspace(filteredCfg, files, stdLibs);
  if (!res.ok) {
    throw new Error(`compile failed for ${wsDir}: ${JSON.stringify(res.diagnostics, null, 2)}`);
  }
  return res.products.filter((p) => p.kind === 'model');
};

const extractMetrics = (product) => {
  const report = engine.evaluateAssetQuality(product);
  const scene = analyzeSceneGeometry(product.model.scene, product.model.textures);
  const raster = analyzeRasterStats(scene, product.model.textures);
  const findMetric = (id) => {
    for (const p of report.pillars) {
      const m = p.metrics.find((x) => x.id === id);
      if (m) return m;
    }
    return null;
  };
  const vh = findMetric('texture.valueHierarchy');
  const cf = findMetric('texture.coherenceAndFocus');
  return {
    name: product.entry.entryName,
    profile: report.profile,
    score: report.score,
    grade: report.grade,
    passed: report.passed,
    failedGates: report.hardGates.filter((g) => !g.passed).map((g) => g.id),
    lumRange: Number(raster.lumRange.toFixed(4)),
    lumP10: Number(raster.lumP10.toFixed(4)),
    lumP90: Number(raster.lumP90.toFixed(4)),
    clutterPct: Number((raster.highFreqClutterRate * 100).toFixed(2)),
    noisePct: Number((raster.isolatedNoiseRate * 100).toFixed(2)),
    checkerPct: Number((raster.checkerRate * 100).toFixed(2)),
    valueHierarchy: vh ? { score: vh.score, max: vh.maxScore, detail: vh.detail } : null,
    coherence: cf ? { score: cf.score, max: cf.maxScore, detail: cf.detail } : null,
    topDeductions: report.topDeductions.map((d) => ({
      id: d.metricId,
      lost: d.lostPoints,
      summary: d.summary,
    })),
  };
};

(async () => {
  await Promise.all([MeshoptEncoder.ready, MeshoptDecoder.ready]);
  const stdLibs = loadStdLibsCached();
  const showcaseCompiled = sliceShowcaseWorkspaceCached({ models: showcaseEntryNames('models') });
  const showcaseModels = showcaseCompiled.products.filter((p) => p.kind === 'model');
  const outpostModels = compileWorkspaceModels(path.join(root, 'docs/showcase/outpost'), stdLibs);

  const toStopObj = (r) =>
    Array.isArray(r) ? { shadow: r[0], base: r[1], light: r[2] } : { shadow: r.shadow, base: r.base, light: r.light };
  const ramps = {
    tramCoatWarm: toStopObj(deriveRamp('#a45348', 'warm')),
    tramCoatExplicit: { shadow: '#803b35', base: '#a45348', light: '#df957c' },
    tramInkCool: toStopObj(deriveRamp('#383838', 'cool')),
    tramShadeWarm: toStopObj(deriveRamp('#693b32', 'warm')),
    outpostCarbonMetal: toStopObj(deriveRamp('#293653', 'metal')),
    outpostCarbonExplicit: { shadow: '#192640', base: '#293653', light: '#748091' },
    outpostPearlWarm: toStopObj(deriveRamp('#e5eada', 'warm')),
    outpostPlasmaMetal: toStopObj(deriveRamp('#47e8db', 'metal')),
    outpostFlareWarm: toStopObj(deriveRamp('#fe784a', 'warm')),
  };
  const rampLuma = {};
  for (const [k, r] of Object.entries(ramps)) {
    const ls = relativeLuminance(r.shadow);
    const lb = relativeLuminance(r.base);
    const ll = relativeLuminance(r.light);
    rampLuma[k] = {
      ...r,
      luma: {
        shadow: Number(ls.toFixed(4)),
        base: Number(lb.toFixed(4)),
        light: Number(ll.toFixed(4)),
        baseMinusShadow: Number((lb - ls).toFixed(4)),
      },
    };
  }

  const out = {
    variant,
    ramps: rampLuma,
    showcase: showcaseModels.map(extractMetrics),
    outpost: outpostModels.map(extractMetrics),
  };
  fs.writeFileSync(
    path.join('/tmp/sdf2582-cal', `audit-${variant}.json`),
    JSON.stringify(out, null, 2),
  );
  console.log(
    `wrote audit-${variant}.json: showcase=${out.showcase.length}, outpost=${out.outpost.length}`,
  );
})();
