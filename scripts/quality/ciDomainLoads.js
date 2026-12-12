const path = require('node:path');
const { createRequire } = require('node:module');
const ts = require('typescript');

const DOMAIN_LOADER = 'packages/asset-build/src/node/domainEntries.ts';

const isCall = (node, name) =>
  node && ts.isCallExpression(node) && node.expression.getText() === name;

// Follow immutable bindings declared earlier in the loader's own block.
const bindingValue = (name, call) => {
  if (!name || !ts.isIdentifier(name)) return;
  const statement = call.parent.parent?.parent;
  if (!statement || !ts.isVariableStatement(statement) || !ts.isBlock(statement.parent)) return;
  for (const sibling of statement.parent.statements) {
    if (sibling === statement) return;
    if (!ts.isVariableStatement(sibling) || !(sibling.declarationList.flags & ts.NodeFlags.Const))
      continue;
    const declared = sibling.declarationList.declarations.find(
      (declaration) => ts.isIdentifier(declaration.name) && declaration.name.text === name.text,
    );
    if (declared) return declared.initializer;
  }
};

const hasDomainResolverImport = (sf) =>
  sf.statements.some((statement) => {
    if (
      !ts.isImportDeclaration(statement) ||
      !ts.isStringLiteral(statement.moduleSpecifier) ||
      statement.moduleSpecifier.text !== '../entries/table' ||
      statement.importClause?.isTypeOnly
    )
      return false;
    const bindings = statement.importClause?.namedBindings;
    return (
      bindings &&
      ts.isNamedImports(bindings) &&
      bindings.elements.some(
        (item) =>
          item.name.text === 'resolveDomainBuildEntry' && !item.propertyName && !item.isTypeOnly,
      )
    );
  });

const resolvedSpecifier = (call) => {
  if (isCall(call, 'require.resolve')) return bindingValue(call.arguments[0], call);
  const resolved = bindingValue(call.arguments[0], call);
  if (isCall(call, 'require') && isCall(resolved, 'require.resolve'))
    return bindingValue(resolved.arguments[0], resolved);
};

// The public fallbacks and the narrow entries share the runtime table's authority.
const readDomainSpecifiers = (root) => {
  const requireFromRoot = createRequire(path.join(root, 'package.json'));
  const { DOMAIN_BUILD_ENTRIES, FULL_PUBLIC_BUILD_ENTRY, FULL_PUBLIC_ENGINE_ENTRY } =
    requireFromRoot('@ashfox/asset-build/entries/table');
  return [
    ...Object.values(DOMAIN_BUILD_ENTRIES),
    FULL_PUBLIC_BUILD_ENTRY,
    FULL_PUBLIC_ENGINE_ENTRY,
  ];
};

const domainLoadSpecifiers = (root, file) => {
  if (path.resolve(root, DOMAIN_LOADER) !== file) return;
  let specifiers;
  return (call) => {
    const specifier = resolvedSpecifier(call);
    if (
      !isCall(specifier, 'resolveDomainBuildEntry') ||
      specifier.arguments.length !== 1 ||
      !hasDomainResolverImport(call.getSourceFile())
    )
      return;
    specifiers ??= readDomainSpecifiers(root);
    return specifiers;
  };
};

module.exports = { domainLoadSpecifiers };
