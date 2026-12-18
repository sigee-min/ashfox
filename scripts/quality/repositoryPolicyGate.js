'use strict';

const fs = require('node:fs');
const path = require('node:path');
const ts = require('typescript');
const { collectDirectoryFiles, compareText, readJson } = require('../shared');
const { getSourceAst } = require('./workspaceContext');

const readModuleSpecifiers = (source) => {
  const specifiers = [];
  const pattern = /(?:\bfrom\s+|\bimport\s*(?:\(\s*)?|\brequire\s*\(\s*)['"]([^'"]+)['"]/g;
  let match;
  while ((match = pattern.exec(source)) !== null) {
    specifiers.push(match[1]);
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

const importBoundaryViolations = ({ repoRoot, filePath, specifiers, boundary }) => {
  const violations = [];
  for (const specifier of specifiers) {
    if (!specifier.startsWith('.')) {
      if (externalImportForbidden(specifier, boundary)) {
        violations.push(
          `quality: ${boundary.source} crosses product boundary in ` +
            `${path.relative(repoRoot, filePath).replace(/\\/g, '/')}: ` +
            specifier,
        );
      }
      continue;
    }
    const targetPath = path.resolve(path.dirname(filePath), specifier);
    if (
      boundary.forbiddenRelativeTargets.some((prefix) => {
        const forbiddenRoot = path.resolve(repoRoot, prefix);
        return targetPath === forbiddenRoot || targetPath.startsWith(`${forbiddenRoot}${path.sep}`);
      })
    ) {
      violations.push(
        `quality: ${boundary.source} crosses product boundary in ` +
          path.relative(repoRoot, filePath).replace(/\\/g, '/'),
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
      for (const specifier of readModuleSpecifiers(fs.readFileSync(file, 'utf8'))) {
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
          specifiers: readModuleSpecifiers(fs.readFileSync(filePath, 'utf8')),
          boundary,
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
