/* eslint-disable no-console */

const { spawn, spawnSync } = require('child_process');
const fs = require('fs');
const path = require('path');
const ts = require('typescript');
const { dependencyGraph, reachableFiles, sourceFiles } = require('./moduleGraph');

const repoRoot = path.resolve(__dirname, '..', '..');

const normalizePath = (value) => value.replace(/\\/g, '/').replace(/^\.\//, '');

const compilerConfig = (name = 'tsconfig.json') => {
  const configPath = path.join(repoRoot, name);
  const read = ts.readConfigFile(configPath, ts.sys.readFile);
  if (read.error) {
    throw new Error(ts.flattenDiagnosticMessageText(read.error.messageText, '\n'));
  }
  return ts.parseJsonConfigFileContent(read.config, ts.sys, path.dirname(configPath));
};

const moduleExportNames = (config) => {
  const program = ts.createProgram(config.fileNames, config.options);
  const checker = program.getTypeChecker();
  const exportsByFile = new Map();
  for (const source of program.getSourceFiles()) {
    const symbol = checker.getSymbolAtLocation(source);
    if (!symbol) continue;
    exportsByFile.set(
      normalizePath(path.relative(repoRoot, source.fileName)),
      new Set(checker.getExportsOfModule(symbol).map((entry) => entry.name)),
    );
  }
  return exportsByFile;
};

const unreachableModules = ({ root, entries, options }) => {
  const files = sourceFiles(root);
  const sources = new Map(files.map((file) => [file, fs.readFileSync(file, 'utf8')]));
  const graph = dependencyGraph(files, sources, options);
  const reached = reachableFiles(
    graph,
    entries.map((entry) => path.join(root, entry)),
  );
  return files.filter((file) => !reached.has(file));
};

const allFiles = (root) => {
  const files = [];
  const visit = (directory) => {
    for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
      const value = path.join(directory, entry.name);
      if (entry.isDirectory()) visit(value);
      else files.push(value);
    }
  };
  visit(root);
  return files;
};

const exportTargets = (value) => {
  if (typeof value === 'string') return [value];
  if (!value || typeof value !== 'object') return [];
  return Object.values(value).flatMap(exportTargets);
};

const targetPattern = (target) =>
  new RegExp('^' + target.replace(/[.+?^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.+') + '$');

const packageExportEntries = (packageRoot) => {
  const manifestPath = path.join(packageRoot, 'package.json');
  const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
  const targets = exportTargets(manifest.exports);
  const packageFiles = allFiles(packageRoot);
  const entries = new Set();
  for (const target of targets) {
    const normalized = normalizePath(target);
    if (!normalized.includes('*')) {
      const file = path.resolve(packageRoot, normalized);
      if (!fs.existsSync(file)) {
        throw new Error(`package export target does not exist: ${target}`);
      }
      entries.add(normalizePath(path.relative(repoRoot, file)));
      continue;
    }
    const pattern = targetPattern(normalized);
    const matches = packageFiles.filter((file) =>
      pattern.test(normalizePath(path.relative(packageRoot, file))),
    );
    if (matches.length === 0) {
      throw new Error(`package export pattern has no targets: ${target}`);
    }
    for (const file of matches) {
      entries.add(normalizePath(path.relative(repoRoot, file)));
    }
  }
  return entries;
};

const workspacePackageRoots = (root) => {
  const manifest = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
  return manifest.workspaces
    .map((workspace) => path.join(root, workspace))
    .filter((workspace) => {
      const packagePath = path.join(workspace, 'package.json');
      if (!fs.existsSync(packagePath)) return false;
      const value = JSON.parse(fs.readFileSync(packagePath, 'utf8'));
      return value.exports !== undefined;
    });
};

const publicEntryFiles = (root) =>
  new Set(
    workspacePackageRoots(root).flatMap((packageRoot) => [...packageExportEntries(packageRoot)]),
  );

const publicExportGraph = (config, entryFiles, baseRoot = repoRoot) => {
  const program = ts.createProgram(config.fileNames, config.options);
  const checker = program.getTypeChecker();
  const publicExports = new Set();
  const targetOf = (symbol) =>
    (symbol.flags & ts.SymbolFlags.Alias) === 0 ? symbol : checker.getAliasedSymbol(symbol);
  const publicTargets = new Set();
  for (const entry of entryFiles) {
    const source = program.getSourceFile(path.resolve(baseRoot, entry));
    if (!source) {
      if (!/\.tsx?$/.test(entry)) continue;
      throw new Error(`public export entry is not compiled: ${entry}`);
    }
    const module = checker.getSymbolAtLocation(source);
    if (!module) continue;
    for (const symbol of checker.getExportsOfModule(module)) {
      publicTargets.add(targetOf(symbol));
    }
  }
  for (const source of program.getSourceFiles()) {
    const module = checker.getSymbolAtLocation(source);
    if (!module) continue;
    for (const symbol of checker.getExportsOfModule(module)) {
      if (!publicTargets.has(targetOf(symbol))) continue;
      publicExports.add(
        exportKey({
          file: normalizePath(path.relative(baseRoot, source.fileName)),
          symbol: symbol.name,
        }),
      );
    }
  }
  return publicExports;
};

const parseTsPrune = (output) =>
  output
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean)
    .map((line) => {
      const match = /^(.*):(\d+) - (.*?)( \(used in module\))?$/.exec(line);
      if (!match) throw new Error(`unrecognized ts-prune output: ${line}`);
      return {
        file: normalizePath(match[1]),
        line: Number(match[2]),
        symbol: match[3],
        usedInModule: match[4] !== undefined,
        source: line,
      };
    });

const exportKey = ({ file, symbol }) => `${file}:${symbol}`;

const isDeclarationFile = (file) => file.endsWith('.d.ts');

const scriptModuleKey = (file) =>
  file.replace(/^(packages|apps)\//, '').replace(/\.(d\.)?tsx?$/, '');

const scriptConsumes = (scripts, { file, symbol }) => {
  const key = scriptModuleKey(file);
  const pattern = new RegExp(`(^|[^A-Za-z0-9_$])${symbol.replace(/\$/g, '\\$')}($|[^A-Za-z0-9_$])`);
  return scripts.some((text) => text.includes(key) && pattern.test(text));
};

const inspectUnusedExports = ({
  output,
  productionOutput,
  publicExports,
  declaredExports,
  scripts = [],
}) => {
  const isDeclared = (entry) =>
    declaredExports === undefined || declaredExports.get(entry.file)?.has(entry.symbol) === true;
  const isOwned = (entry) => isDeclared(entry) && !publicExports.has(exportKey(entry));
  const entries = parseTsPrune(output);
  const findings = entries
    .filter((entry) => isOwned(entry))
    .filter(
      (entry) =>
        !entry.usedInModule || (!isDeclarationFile(entry.file) && !scriptConsumes(scripts, entry)),
    )
    .map((entry) => ({ ...entry, kind: entry.usedInModule ? 'module-local' : 'unused' }));
  if (productionOutput === undefined) return findings;
  // An export production code never reads (not even its own module) but tests do.
  const reported = new Set(entries.map(exportKey));
  const testOnly = parseTsPrune(productionOutput)
    .filter((entry) => !entry.usedInModule && !reported.has(exportKey(entry)) && isOwned(entry))
    .filter((entry) => !isDeclarationFile(entry.file) && !scriptConsumes(scripts, entry))
    .map((entry) => ({ ...entry, kind: 'test-only' }));
  return [...findings, ...testOnly];
};

const runTsPrune = (extraArgs = []) =>
  new Promise((resolve, reject) => {
    const npmExecPath = process.env.npm_execpath;
    const cmd = npmExecPath ? process.execPath : process.platform === 'win32' ? 'npm.cmd' : 'npm';
    const pruneArgs = ['ts-prune', '-p', 'config/tsconfig.deadcode.json', ...extraArgs];
    const args = npmExecPath
      ? [npmExecPath, 'exec', '--', ...pruneArgs]
      : ['exec', '--', ...pruneArgs];
    const child = spawn(cmd, args, { stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    child.stdout.setEncoding('utf8').on('data', (chunk) => {
      stdout += chunk;
    });
    child.stderr.setEncoding('utf8').on('data', (chunk) => {
      stderr += chunk;
    });
    const fail = (status) => {
      const error = new Error('deadcode gate failed to run ts-prune');
      error.status = status ?? 1;
      error.stderr = stderr;
      reject(error);
    };
    child.on('error', () => fail(1));
    child.on('close', (status) => (status === 0 ? resolve(stdout) : fail(status)));
  });

// Production reachability: test files do not count as consumers.
const productionSkip = '/tests/';

const repositoryScripts = () => {
  const run = spawnSync('git', ['ls-files', '-z', '--', '*.js', '*.mjs', '*.cjs'], {
    cwd: repoRoot,
    encoding: 'utf8',
  });
  if (run.status !== 0) throw new Error('deadcode gate failed to list repository scripts');
  return run.stdout
    .split('\0')
    .filter(Boolean)
    .map((file) => path.join(repoRoot, file))
    .filter((file) => fs.existsSync(file))
    .map((file) => fs.readFileSync(file, 'utf8'));
};

const reachabilityScopes = (options) => [
  ...[
    ['cli', 'apps/cli/src', ['main.ts', 'worker.ts', 'observe/worker.ts']],
    ['asset-build', 'packages/asset-build/src', ['index.ts']],
    ['audio-core', 'packages/audio-core/src', ['index.ts']],
    [
      'render-core',
      'packages/render-core/src',
      [
        'index.ts',
        'observation/browser.ts',
        'gifenc.d.ts',
        ...[...packageExportEntries(path.join(repoRoot, 'packages/render-core'))].map((file) =>
          file.replace('packages/render-core/src/', ''),
        ),
      ],
    ],
  ].map(([label, directory, entries]) => ({
    label,
    root: path.join(repoRoot, directory),
    entries,
    options,
  })),
  {
    label: 'engine',
    root: path.join(repoRoot, 'packages/engine-core/src'),
    entries: ['index.ts'],
    options,
  },
];

const checkedSourcePrefixes = Object.freeze([
  'apps/cli/src/',
  'packages/asset-build/src/',
  'packages/audio-core/src/',
  'packages/render-core/src/',
  'packages/engine-core/src/',
  'packages/internal-contracts/src/',
]);

const isCheckedSource = (file) => checkedSourcePrefixes.some((prefix) => file.startsWith(prefix));

const main = async () => {
  let output;
  let productionOutput;
  try {
    // Both passes type-load the same project; run them concurrently.
    [output, productionOutput] = await Promise.all([
      runTsPrune(),
      runTsPrune(['-s', productionSkip]),
    ]);
  } catch (error) {
    console.error(error.message);
    if (error.stderr) process.stderr.write(error.stderr);
    process.exitCode = error.status ?? 1;
    return;
  }
  const deadcodeConfig = compilerConfig('config/tsconfig.deadcode.json');
  const publicEntries = publicEntryFiles(repoRoot);
  const findings = inspectUnusedExports({
    output,
    productionOutput,
    scripts: repositoryScripts(),
    publicExports: publicExportGraph(deadcodeConfig, publicEntries),
    declaredExports: moduleExportNames(deadcodeConfig),
  }).filter((entry) => isCheckedSource(entry.file));
  const unreachable = reachabilityScopes(compilerConfig().options).flatMap((scope) =>
    unreachableModules(scope).map((file) => ({ ...scope, file })),
  );
  for (const entry of unreachable) {
    console.error(
      `deadcode: ${entry.label} module is unreachable: ` +
        normalizePath(path.relative(repoRoot, entry.file)),
    );
  }
  for (const [kind, title] of [
    ['unused', 'unused internal exports'],
    ['module-local', 'exports used only in their own module'],
    ['test-only', 'exports used only by tests'],
  ]) {
    const group = findings.filter((finding) => finding.kind === kind);
    if (group.length === 0) continue;
    console.error(`ashfox deadcode gate failed (${title}):`);
    for (const finding of group) console.error(`- ${finding.source}`);
  }
  if (unreachable.length > 0 || findings.length > 0) {
    process.exitCode = 1;
    return;
  }
  console.log('ashfox deadcode gate ok');
};

if (require.main === module) {
  main().catch((error) => {
    console.error(error);
    process.exitCode = 1;
  });
}

module.exports = {
  inspectUnusedExports,
  packageExportEntries,
  publicExportGraph,
  unreachableModules,
};
