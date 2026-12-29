'use strict';

const fs = require('node:fs');
const path = require('node:path');
const ts = require('typescript');
const { collectDirectoryFiles, compareText, readJson } = require('../shared');
const { importSpecifiers } = require('./moduleGraph');
const { getSourceAst } = require('./workspaceContext');

const readModuleSpecifiers = (file, source) => {
  // Keep imports in browser module strings visible alongside ordinary TS and JS edges.
  const specifiers = new Set(importSpecifiers(source, file, true));
  const pattern =
    /(?:\bfrom\s+|\bimport\s*(?:\(\s*)?|\brequire\s*\(\s*)(?:path\.(?:join|resolve)\(\s*repoRoot\s*,\s*)?['"]([^'"]+)['"]/g;
  let match;
  while ((match = pattern.exec(source)) !== null) {
    specifiers.add(match[1]);
  }
  return specifiers;
};

const workspacePolicyViolations = (workspaces, policy) => {
  const actual = new Set(workspaces);
  const violations = [];
  for (const workspace of policy.required) {
    if (!actual.has(workspace)) {
      violations.push(`quality: required workspace is missing: ${workspace}`);
    }
  }
  return violations;
};

const dependencyNames = (packageManifest, sections) => {
  const names = new Set();
  for (const section of sections) {
    const dependencies = packageManifest[section];
    if (!dependencies || typeof dependencies !== 'object') continue;
    for (const name of Object.keys(dependencies)) names.add(name);
  }
  return [...names].sort();
};

const dependencyPolicyViolations = (packageManifests, policies) => {
  const violations = [];
  for (const policy of policies) {
    const packageManifest = packageManifests.get(policy.workspace);
    if (!packageManifest) {
      violations.push(`quality: package manifest is missing for ${policy.workspace}`);
      continue;
    }
    const dependencies = dependencyNames(packageManifest, policy.sections);
    if (policy.mode === 'allow-only') {
      const allowed = new Set(policy.values);
      for (const dependency of dependencies) {
        if (!allowed.has(dependency)) {
          violations.push(`quality: ${policy.workspace} cannot depend on ${dependency}`);
        }
      }
      continue;
    }
    for (const dependency of dependencies) {
      const normalized = dependency.toLowerCase();
      if (policy.values.some((prefix) => normalized.startsWith(prefix.toLowerCase()))) {
        violations.push(`quality: ${policy.workspace} cannot depend on ${dependency}`);
      }
    }
  }
  return violations;
};

const externalImportForbidden = (specifier, boundary) => {
  if (boundary.allowedExternalImports.includes(specifier)) return false;
  if (boundary.forbiddenExternalPrefixes.some((prefix) => specifier.startsWith(prefix))) {
    return true;
  }
  return boundary.forbiddenExternalPackageRoots.some(
    (root) => specifier === root || specifier.startsWith(`${root}/`),
  );
};

const importTarget = (repoRoot, filePath, specifier, options) => {
  const name = specifier.replaceAll('\\', '/').split(/[?#]/, 1)[0];
  const resolved = options && ts.resolveModuleName(name, filePath, options, ts.sys).resolvedModule;
  if (resolved) return resolved.resolvedFileName;
  // Browser test modules resolve from the repository root. Also check package subpaths
  // when the consuming workspace has no dependency installed.
  if (name.startsWith('./packages/')) return path.resolve(repoRoot, name);
  if (name.startsWith('.') || path.isAbsolute(name))
    return path.resolve(path.dirname(filePath), name);
  return path.resolve(
    repoRoot,
    name.replace(/^@ashfox\/sdk\//, 'packages/library/sdk/').replace(/^@ashfox\//, 'packages/'),
  );
};

const importBoundaryViolations = ({ repoRoot, filePath, specifiers, boundary, options }) => {
  const violations = [];
  for (const specifier of specifiers) {
    const external = !specifier.startsWith('.') && externalImportForbidden(specifier, boundary);
    const target = importTarget(repoRoot, filePath, specifier, options);
    if (
      external ||
      boundary.forbiddenRelativeTargets.some((prefix) => {
        const root = path.resolve(repoRoot, prefix);
        return target === root || target.startsWith(root + path.sep);
      })
    ) {
      violations.push(
        'quality: ' +
          boundary.source +
          ' crosses product boundary in ' +
          path.relative(repoRoot, filePath).replace(/\\/g, '/') +
          (external ? ': ' + specifier : ''),
      );
    }
  }
  return violations;
};

const scriptImportViolations = (repoRoot) => {
  const engine = path.join(repoRoot, 'packages/engine-core/src');
  const violations = [];
  for (const root of ['scripts', 'apps']) {
    const files = collectDirectoryFiles(path.join(repoRoot, root), {
      extensions: ['.js'],
      ignoredDirs: ['node_modules', 'dist', 'build'],
    });
    for (const { fullPath: file, relative } of files) {
      for (const specifier of readModuleSpecifiers(file, fs.readFileSync(file, 'utf8'))) {
        if (!specifier.startsWith('.')) continue;
        const target = path.resolve(path.dirname(file), specifier).replace(/\.[jt]sx?$/, '');
        if (target.startsWith(engine + path.sep) && target !== path.join(engine, 'index')) {
          violations.push(
            `quality: ${root}/${relative} imports private engine module ${specifier}; use the public engine barrel`,
          );
        }
      }
    }
  }
  return violations;
};

const repositoryPolicyViolations = (repoRoot, architecture) => {
  const violations = scriptImportViolations(repoRoot);
  const rootPackage = readJson(path.join(repoRoot, 'package.json'));
  violations.push(
    ...workspacePolicyViolations(rootPackage.workspaces ?? [], architecture.workspacePolicy),
  );

  const packageManifests = new Map(
    architecture.packageDependencyPolicies.map((policy) => [
      policy.workspace,
      readJson(path.join(repoRoot, policy.workspace, 'package.json')),
    ]),
  );
  violations.push(
    ...dependencyPolicyViolations(packageManifests, architecture.packageDependencyPolicies),
  );

  const config = path.join(repoRoot, 'tsconfig.json');
  const options = fs.existsSync(config)
    ? ts.convertCompilerOptionsFromJson(readJson(config).compilerOptions, repoRoot).options
    : undefined;
  for (const boundary of architecture.sourceImportBoundaries) {
    const sourceFiles = collectDirectoryFiles(path.join(repoRoot, boundary.source), {
      extensions: boundary.extensions,
      ignoredDirs: ['node_modules', 'dist'],
    });
    for (const { fullPath: filePath } of sourceFiles) {
      violations.push(
        ...importBoundaryViolations({
          repoRoot,
          filePath,
          specifiers: readModuleSpecifiers(filePath, fs.readFileSync(filePath, 'utf8')),
          boundary,
          options,
        }),
      );
    }
  }
  const runtimePath = path.join(repoRoot, 'packages/internal-contracts/src/index.js');
  const dtsPath = path.join(repoRoot, 'packages/internal-contracts/src/index.d.ts');
  if (fs.existsSync(runtimePath) && fs.existsSync(dtsPath)) {
    violations.push(...internalContractsParityViolations(runtimePath, dtsPath));
  }
  return violations;
};

const dtsValueExports = (dtsSource, dtsPath = 'index.d.ts') => {
  const sourceFile = getSourceAst(dtsPath, dtsSource, ts.ScriptKind.TS);
  const names = new Set();
  for (const stmt of sourceFile.statements) {
    const mods = ts.canHaveModifiers(stmt) ? (ts.getModifiers(stmt) ?? []) : [];
    if (!mods.some((m) => m.kind === ts.SyntaxKind.ExportKeyword)) continue;
    if (ts.isVariableStatement(stmt)) {
      for (const decl of stmt.declarationList.declarations) {
        if (ts.isIdentifier(decl.name)) names.add(decl.name.text);
      }
    } else if (
      (ts.isFunctionDeclaration(stmt) || ts.isClassDeclaration(stmt)) &&
      stmt.name !== undefined
    ) {
      names.add(stmt.name.text);
    }
  }
  return names;
};

const internalContractsParityViolations = (runtimePath, dtsPath) => {
  const runtimeKeys = new Set(Object.keys(require(runtimePath)));
  const dtsKeys = dtsValueExports(fs.readFileSync(dtsPath, 'utf8'), dtsPath);
  const violations = [];
  for (const key of [...runtimeKeys].sort(compareText)) {
    if (!dtsKeys.has(key)) {
      violations.push(
        `quality: @ashfox/internal-contracts export "${key}" missing from index.d.ts`,
      );
    }
  }
  for (const key of [...dtsKeys].sort(compareText)) {
    if (!runtimeKeys.has(key)) {
      violations.push(
        `quality: @ashfox/internal-contracts declaration "${key}" missing from index.js`,
      );
    }
  }
  return violations;
};

module.exports = {
  dependencyPolicyViolations,
  importBoundaryViolations,
  internalContractsParityViolations,
  repositoryPolicyViolations,
  workspacePolicyViolations,
};
