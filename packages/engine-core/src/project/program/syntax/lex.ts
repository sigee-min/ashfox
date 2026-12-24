import { rootDiagnostics } from '@ashfox/internal-contracts';
import { scanProgram, type ProgramToken } from '@ashfox/internal-contracts/program';
import { sourceLengthDiagnostic, sourceSpan } from '../../source/lexer';
import type { SourceDiagnostic } from '../../source/contract';
export { ALLOWED_NUMBER_UNITS, type ProgramToken } from '@ashfox/internal-contracts/program';
// Expand only model/module imports, keeping each binding's source token for diagnostics.
const importGroup = (tokens: readonly ProgramToken[], start: number) => {
  if (tokens[start + 1]?.kind !== 'string' || tokens[start + 2]?.value !== '{') return null;
  const names: ProgramToken[] = [];
  let i = start + 3;
  while (tokens[i]?.kind === 'identifier') {
    names.push(tokens[i++]!);
    if (tokens[i]?.value !== ',') break;
    i++;
    if (tokens[i]?.kind !== 'identifier') return null;
  }
  if (!names.length || tokens[i]?.value !== '}' || tokens[i + 1]?.value !== ';') return null;
  return { names, end: i + 1 };
};

const expandImports = (tokens: readonly ProgramToken[]) => {
  if (tokens[2]?.value !== 'model' && tokens[2]?.value !== 'module') return tokens;
  let from = 0;
  const out: ProgramToken[] = [];
  for (let i = 0; i < tokens.length; i++) {
    const keyword = tokens[i]!;
    if (keyword.kind !== 'identifier' || keyword.value !== 'import') continue;
    const group = importGroup(tokens, i);
    if (!group) continue;
    for (let j = from; j < i; j++) out.push(tokens[j]!);
    for (const name of group.names) {
      const binding = Object.freeze({
        kind: 'identifier' as const,
        value: 'as',
        span: name.span,
        binding: 'direct' as const,
      });
      out.push(keyword, tokens[i + 1]!, binding, name, tokens[group.end]!);
    }
    i = group.end;
    from = i + 1;
  }
  if (!from) return tokens;
  for (let i = from; i < tokens.length; i++) out.push(tokens[i]!);
  return out;
};
export const lexProgramSource = (source: string) => {
  const issue = sourceLengthDiagnostic(source);
  if (issue) {
    const eof: ProgramToken = {
      kind: 'eof',
      value: '',
      span: sourceSpan(source, source.length, source.length),
    };
    return { tokens: Object.freeze([eof]), diagnostics: Object.freeze([issue]) };
  }
  const result = scanProgram(source, Infinity);
  return {
    tokens: Object.freeze(expandImports(result.tokens)),
    diagnostics: result.diagnostics,
  };
};
// Discovery only needs the third token. Domain parsers still validate the complete source.
/** `export kind name = target;`: a pack module forwards a whole export; it holds no record. */
export const startsForwardExport = (tokens: readonly ProgramToken[], at: number): boolean =>
  tokens[at]!.value === 'export' &&
  tokens[at + 1]?.kind === 'identifier' &&
  tokens[at + 2]?.kind === 'identifier' &&
  tokens[at + 3]?.value === '=';

export const programTopKind = (source: string) => scanProgram(source, 3).tokens[2]?.value;

/** Unknown suffixes leave complete number tokens. Prefer the lexer's suffix span
 * over a second diagnostic from the expression reader on the entire literal. */
export const recoverUnitDiagnostics = (
  lexical: ReturnType<typeof lexProgramSource>,
  limit: number,
  parse: () => readonly SourceDiagnostic[],
): readonly SourceDiagnostic[] => {
  const { diagnostics, tokens } = lexical;
  if (
    tokens.length > limit ||
    diagnostics.some(
      (d) => d.code !== 'program.invalid-number-unit' && d.code !== 'program.invalid-character',
    )
  )
    return diagnostics;
  // Dropped characters leave the parser looking at the next token, across any trivia.
  const suffixEnds = new Set<number>();
  const recoveryStarts = new Set<number>();
  let index = 0;
  for (const issue of diagnostics) {
    const end = issue.span.end.offset;
    if (issue.code === 'program.invalid-number-unit') {
      suffixEnds.add(end);
      continue;
    }
    while (index < tokens.length && tokens[index]!.span.start.offset < end) index++;
    if (tokens[index]) recoveryStarts.add(tokens[index]!.span.start.offset);
  }
  const additional = parse().filter((d) => {
    if (d.code.endsWith('.invalid-number-unit')) return !suffixEnds.has(d.span.end.offset);
    return !recoveryStarts.has(d.span.start.offset) && !suffixEnds.has(d.span.start.offset);
  });
  return rootDiagnostics(
    [...diagnostics, ...additional].sort((a, b) => a.span.start.offset - b.span.start.offset),
  );
};
