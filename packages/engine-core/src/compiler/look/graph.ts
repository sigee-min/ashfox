import type { SourceImport } from '../../project/program/syntax/blockAst';
import { addUniqueImport } from '../../project/program/syntax/blockLowering';
import { parseAshfoxProgram } from '../../project/program/syntax/blockParser';
import { extractExportedDesignData } from '../../project/program/syntax/designExtract';
import { resolveCrossModuleDesignGraph } from '../../project/program/syntax/designResolve';
import type { SourceSpan } from '../../project/source/contract';
import { failWorld, failWorldImport } from '../../project/world/parseSpec';
import { ImportDepth } from '../directory/importDepth';

export type LookDesignFail = (expected: string, actual: string) => never;
export type ReadSource = (path: string) => string | undefined;
type ResolvePath = (owner: string, spec: string) => string | null;

const failedCheck = (file: string, design: string, check: string, span: SourceSpan): never =>
  failWorld(file, span, `passing design check "${design}.${check}"`, 'failed');

const parseModule = (source: string, file: string, fail: LookDesignFail) => {
  const parsed = parseAshfoxProgram(source, file);
  const diagnostic = parsed.diagnostics[0];
  if (diagnostic) {
    return failWorld(file, diagnostic.span, 'valid look module source', diagnostic.message);
  }
  const top = parsed.file?.top;
  if (!top || top.kind !== 'module') return fail(`look module ${file}`, 'not a module');
  return top.block.statements;
};

const bindImports = (
  file: string,
  statements: ReturnType<typeof parseModule>,
  sources: Map<string, string>,
  read: ReadSource,
  resolve: ResolvePath,
  visit: (file: string) => void,
) => {
  const imports: SourceImport[] = [];
  const aliases = new Set<string>();
  for (const stmt of statements) {
    if (stmt.kind !== 'import') continue;
    const path = resolve(file, stmt.path);
    const input = path === null ? undefined : (sources.get(path) ?? read(path));
    if (path === null || input === undefined)
      return failWorldImport(file, stmt.pathSpan, 'workspace look module', stmt.path);
    addUniqueImport(imports, aliases, { ...stmt, path }, file, failWorld);
    sources.set(path, input);
    visit(path);
  }
  return imports;
};

const extractUnit = (
  file: string,
  statements: ReturnType<typeof parseModule>,
  imports: readonly SourceImport[],
) => {
  const { designs, checks } = extractExportedDesignData(
    statements,
    (design, check, span) => failedCheck(file, design, check, span),
    (span, expected, actual) => failWorld(file, span, expected, actual),
  );
  return {
    imports,
    rawDesigns: Object.fromEntries(
      Array.from(designs, ([name, fields]) => [name, Object.fromEntries(fields)]),
    ),
    designChecks: checks,
  };
};

/** Bind each edge once, then evaluate all checks against the same canonical graph. */
export const evaluateLookGraph = (
  root: string,
  source: string,
  read: ReadSource,
  resolve: ResolvePath,
  fail: LookDesignFail,
) => {
  const sources = new Map([[root, source]]);
  const bound = new Map<
    string,
    { statements: ReturnType<typeof parseModule>; imports: SourceImport[] }
  >();
  const depth = new ImportDepth(
    (path) => fail('acyclic look imports', `import cycle at ${path}`),
    (path, limit) => fail(`look import depth <= ${limit}`, path),
  );
  const visit = (file: string): void =>
    depth.visit(file, () => {
      const statements = parseModule(sources.get(file)!, file, fail);
      const imports = bindImports(file, statements, sources, read, resolve, visit);
      bound.set(file, { statements, imports });
    });
  visit(root);
  const units = new Map(
    Array.from(bound, ([file, { statements, imports }]) => [
      file,
      extractUnit(file, statements, imports),
    ]),
  );
  const resolved = resolveCrossModuleDesignGraph(
    units,
    (_owner, path) => path,
    undefined,
    failedCheck,
  );
  const designs = new Map(
    Object.entries(resolved.get(root)!).map(([name, fields]) => [
      name,
      new Map(Object.entries(fields)),
    ]),
  );
  return { sources, designs, paths: Object.freeze([...sources.keys()]) };
};
