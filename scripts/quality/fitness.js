const path = require('path');
const ts = require('typescript');
const { getSourceAst } = require('./astCache');

const SCOPED_LET_PREFIXES = [
  'packages/engine-core/src/compiler/',
  'packages/engine-core/src/export/',
];
const topLevelLetViolations = (files, sources, repoRoot) => {
  const violations = [];
  for (const file of files) {
    const rel = path.relative(repoRoot, file).replace(/\\/g, '/');
    if (!SCOPED_LET_PREFIXES.some((prefix) => rel.startsWith(prefix))) continue;
    const ast = getSourceAst(file, sources.get(file));
    for (const stmt of ast.statements) {
      if (!ts.isVariableStatement(stmt)) continue;
      if ((stmt.declarationList.flags & ts.NodeFlags.Let) === 0) continue;
      const pos = ast.getLineAndCharacterOfPosition(stmt.getStart(ast));
      const names = stmt.declarationList.declarations.map((d) => d.name.getText(ast)).join(', ');
      violations.push({ file: rel, line: pos.line + 1, name: names || 'let' });
    }
  }
  return violations;
};

module.exports = { topLevelLetViolations };
