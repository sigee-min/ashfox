import assert from 'node:assert/strict';
import vm from 'node:vm';
import ts from 'typescript';

/** Shield literals before rewriting syntax; transformations never inspect diagnostic text. */
export const maskLiterals = (source: string) => {
  const literals: string[] = [];
  const code = source.replace(/"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'/g, (literal) => {
    literals.push(literal);
    return `__literal${literals.length - 1}`;
  });
  return {
    code,
    restore: (text: string) =>
      text.replace(/\b__literal(\d+)\b/g, (_, i: string) => literals[Number(i)]!),
  };
};

export const closingDelimiter = (source: string, open: number, left = '{', right = '}'): number => {
  assert.equal(source[open], left);
  let depth = 1;
  for (let i = open + 1; i < source.length; i++) {
    if (source[i] === left) depth++;
    else if (source[i] === right && --depth === 0) return i;
  }
  throw new Error(`Unclosed native validator delimiter ${left}`);
};

// Keep the executable dialect deliberately narrow. The translators must recognize native
// syntax, and this second gate rejects unsupported JavaScript constructs even in unvisited
// branches. The only dynamic calls are to these language adapters and emitted declarations.
const syntax = new Set<ts.SyntaxKind>([
  ts.SyntaxKind.SourceFile,
  ts.SyntaxKind.EndOfFileToken,
  ts.SyntaxKind.VariableStatement,
  ts.SyntaxKind.VariableDeclarationList,
  ts.SyntaxKind.VariableDeclaration,
  ts.SyntaxKind.Identifier,
  ts.SyntaxKind.NumericLiteral,
  ts.SyntaxKind.StringLiteral,
  ts.SyntaxKind.TrueKeyword,
  ts.SyntaxKind.FalseKeyword,
  ts.SyntaxKind.NullKeyword,
  ts.SyntaxKind.ObjectLiteralExpression,
  ts.SyntaxKind.ArrayLiteralExpression,
  ts.SyntaxKind.PropertyAssignment,
  ts.SyntaxKind.ShorthandPropertyAssignment,
  ts.SyntaxKind.FunctionDeclaration,
  ts.SyntaxKind.Parameter,
  ts.SyntaxKind.Block,
  ts.SyntaxKind.ArrowFunction,
  ts.SyntaxKind.ParenthesizedExpression,
  ts.SyntaxKind.ReturnStatement,
  ts.SyntaxKind.ExpressionStatement,
  ts.SyntaxKind.CallExpression,
  ts.SyntaxKind.PropertyAccessExpression,
  ts.SyntaxKind.ElementAccessExpression,
  ts.SyntaxKind.BinaryExpression,
  ts.SyntaxKind.PrefixUnaryExpression,
  ts.SyntaxKind.PostfixUnaryExpression,
  ts.SyntaxKind.ConditionalExpression,
  ts.SyntaxKind.IfStatement,
  ts.SyntaxKind.ForOfStatement,
  ts.SyntaxKind.ForStatement,
  ts.SyntaxKind.WhileStatement,
  ts.SyntaxKind.SwitchStatement,
  ts.SyntaxKind.CaseBlock,
  ts.SyntaxKind.CaseClause,
  ts.SyntaxKind.DefaultClause,
  ts.SyntaxKind.ContinueStatement,
  ts.SyntaxKind.BreakStatement,
  ts.SyntaxKind.ClassDeclaration,
  ts.SyntaxKind.MethodDeclaration,
  ts.SyntaxKind.Constructor,
  ts.SyntaxKind.PropertyDeclaration,
  ts.SyntaxKind.NewExpression,
  ts.SyntaxKind.ThisKeyword,
  ts.SyntaxKind.TryStatement,
  ts.SyntaxKind.CatchClause,
  ts.SyntaxKind.ThrowStatement,
  ts.SyntaxKind.QuestionToken,
  ts.SyntaxKind.ColonToken,
  ts.SyntaxKind.ComputedPropertyName,
]);

const operators = new Set([
  '=',
  '==',
  '!=',
  '===',
  '!==',
  '<',
  '<=',
  '>',
  '>=',
  '+',
  '-',
  '*',
  '/',
  '%',
  '&&',
  '||',
  '??',
  '+=',
  '-=',
  ',',
  'instanceof',
]);

const collectSymbols = (
  file: ts.SourceFile,
  knownMembers: readonly string[],
  globals: readonly string[],
) => {
  const members = new Set(knownMembers);
  const identifiers = new Set([...globals, 'String', 'Math', 'NaN', 'isNaN']);
  const collect = (node: ts.Node): void => {
    if (
      (ts.isFunctionDeclaration(node) ||
        ts.isMethodDeclaration(node) ||
        ts.isPropertyDeclaration(node) ||
        ts.isClassDeclaration(node)) &&
      node.name
    ) {
      members.add(node.name.getText(file));
    }
    if (
      (ts.isVariableDeclaration(node) ||
        ts.isParameter(node) ||
        ts.isFunctionDeclaration(node) ||
        ts.isClassDeclaration(node)) &&
      node.name
    ) {
      assert.ok(ts.isIdentifier(node.name), `Unsupported declaration: ${node.getText(file)}`);
      identifiers.add(node.name.text);
    }
    ts.forEachChild(node, collect);
  };
  collect(file);
  return { members, identifiers };
};

const isMemberName = (node: ts.Identifier): boolean => {
  const parent = node.parent;
  return (
    (ts.isPropertyAccessExpression(parent) ||
      ts.isPropertyDeclaration(parent) ||
      ts.isMethodDeclaration(parent) ||
      ts.isPropertyAssignment(parent)) &&
    parent.name === node
  );
};

const audit = (
  source: string,
  knownMembers: readonly string[],
  globals: readonly string[],
): void => {
  const file = ts.createSourceFile(
    'wire.js',
    source,
    ts.ScriptTarget.ESNext,
    true,
    ts.ScriptKind.JS,
  );
  const { members, identifiers } = collectSymbols(file, knownMembers, globals);
  const visit = (node: ts.Node): void => {
    if (ts.isBinaryExpression(node)) {
      assert.ok(
        operators.has(node.operatorToken.getText(file)),
        `Unsupported operator ${node.getText(file)}`,
      );
      visit(node.left);
      visit(node.right);
      return;
    }
    assert.ok(syntax.has(node.kind), `Unsupported native dialect syntax: ${node.getText(file)}`);
    if (ts.isPropertyAccessExpression(node)) {
      assert.ok(members.has(node.name.text), `Unsupported native member: ${node.getText(file)}`);
    }
    if (ts.isIdentifier(node)) {
      assert.ok(
        isMemberName(node) || identifiers.has(node.text),
        `Unsupported native identifier: ${node.text}`,
      );
    }
    if (ts.isPrefixUnaryExpression(node) || ts.isPostfixUnaryExpression(node)) {
      assert.ok(
        ['!', '-', '+', '++', '--'].includes(ts.tokenToString(node.operator) ?? ''),
        `Unsupported unary: ${node.getText(file)}`,
      );
    }
    if (ts.isArrowFunction(node)) {
      for (const parameter of node.parameters) visit(parameter);
      visit(node.body);
      return;
    }
    ts.forEachChild(node, visit);
  };
  visit(file);
};

export type ManifestValidator = (json: string) => string | null;

/** Run translated emitted code, not a second implementation of the schema. */
export const executeWire = (
  source: string,
  bindings: Readonly<Record<string, unknown>>,
  entry: string,
  members: readonly string[],
): ManifestValidator => {
  const script = new vm.Script(source);
  audit(source, members, Object.keys(bindings));
  const context = vm.createContext({ ...bindings });
  script.runInContext(context, { timeout: 1000 });
  const call = new vm.Script(entry);
  return (json) => {
    context.json = json;
    const result: unknown = call.runInContext(context, { timeout: 1000 });
    assert.ok(
      result === null || typeof result === 'string',
      'Native validator must return a diagnostic',
    );
    return result === '' ? null : result;
  };
};
