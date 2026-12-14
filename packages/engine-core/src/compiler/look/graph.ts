import type { RecordModuleCache } from '../../project/stdlib/records';
import { SourceFailureError } from '../../project/source/failure';
import { WorldInputError } from '../../project/world';
import { readRecordModule, singleModuleRecords } from '../../project/stdlib/records';
import type { SourceImport } from '../../project/program/syntax/blockAst';
import { addUniqueImport } from '../../project/program/syntax/blockLowering';
import { resolveCrossModuleDesignGraph } from '../../project/program/syntax/designResolve';
import type { SourceSpan } from '../../project/source/contract';
import { failWorld, failWorldImport } from '../../project/world/parseSpec';
import { ImportDepth } from '../directory/importDepth';

export type LookDesignFail = (
  expected: string,
  actual: string,
  candidates?: readonly string[],
) => never;
export type ReadSource = (path: string) => string | undefined;
type ResolvePath = (owner: string, spec: string) => string | null;

const failedCheck = (file: string, design: string, check: string, span: SourceSpan): never =>
  failWorld(file, span, `passing design check "${design}.${check}"`, 'failed');

const parseModule = (
  source: string,
  file: string,
  fail: LookDesignFail,
  cache?: RecordModuleCache,
) => {
  let unit;
  try {
    unit = cache?.get(file) ?? readRecordModule(file, source, failWorld);
  } catch (error) {
    if (error instanceof SourceFailureError && !(error instanceof WorldInputError)) {
      const d = error.diagnostics[0]!;
      if (
        d.location?.span &&
        d.code === 'design.invalid-declaration' &&
        d.expected &&
        d.actual !== undefined
      )
        return failWorld(file, d.location.span, d.expected.type, d.actual);
      if (d.location?.span)
        return failWorld(file, d.location.span, 'valid look module source', d.message);
    }
    throw error;
  }
  if (unit.kind !== 'module') return fail('look module ' + file, 'not a module');
  return unit;
};

const bindImports = (
  file: string,
  unit: ReturnType<typeof parseModule>,
  sources: Map<string, string>,
  read: ReadSource,
  resolve: ResolvePath,
  visit: (file: string) => void,
) => {
  const imports: SourceImport[] = [];
  const aliases = new Set<string>();
  for (const stmt of unit.statements) {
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

const extractUnit = (unit: ReturnType<typeof parseModule>, imports: readonly SourceImport[]) => {
  const { designs, checks } = unit;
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
  cache?: RecordModuleCache,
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
      const statements = parseModule(sources.get(file)!, file, fail, cache);
      const imports = bindImports(file, statements, sources, read, resolve, visit);
      bound.set(file, { statements, imports });
    });
  visit(root);
  const units = new Map(
    Array.from(bound, ([file, { statements, imports }]) => [
      file,
      extractUnit(statements, imports),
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
  const records = singleModuleRecords(root, bound.get(root)!.statements);
  return { sources, designs, records, paths: Object.freeze([...sources.keys()]) };
};
