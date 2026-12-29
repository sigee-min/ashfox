import { expressionRequirements } from '../program/asset/motionDecls';
import { parseAssetSource } from '../program/asset/parse';
import type { ProgramToken } from '../program/syntax/lex';
import type {
  VirtualLibraryDescriptor,
  VirtualModuleDescription,
  VirtualModuleExport,
  VirtualModuleParam,
} from './contract';

const isSymbol = (tok: ProgramToken | undefined, value: string): boolean =>
  tok?.kind === 'symbol' && tok.value === value;

const matchBrace = (tokens: readonly ProgramToken[], openIdx: number): number => {
  let depth = 0;
  for (let i = openIdx; i < tokens.length; i += 1) {
    if (isSymbol(tokens[i], '{')) depth += 1;
    else if (isSymbol(tokens[i], '}') && --depth === 0) return i;
  }
  return tokens.length - 1;
};

const formatExprSlice = (tokens: readonly ProgramToken[]): string =>
  tokens
    .map((tok) => (tok.kind === 'string' ? JSON.stringify(tok.value) : tok.value))
    .join(' ')
    .replace(/\s+([,.;)\]])/gu, '$1')
    .replace(/([(\[])\s+/gu, '$1');

const readStmtEnd = (tokens: readonly ProgramToken[], start: number, limit: number): number => {
  for (let i = start; i < limit; i += 1) {
    if (isSymbol(tokens[i], ';')) return i;
    if (isSymbol(tokens[i], '{')) return Math.min(limit - 1, matchBrace(tokens, i));
  }
  return Math.max(start, limit - 1);
};

export const parseModuleHeader = (tokens: readonly ProgramToken[]) => {
  const start = tokens[0]?.value === 'ashfox' && tokens[1]?.value === '1' ? 2 : 0;
  const kindTok = tokens[start];
  const idTok = tokens[start + 1];
  const braceTok = tokens[start + 2];
  if (kindTok?.kind === 'identifier' && idTok?.kind === 'identifier' && isSymbol(braceTok, '{')) {
    return {
      unitKind: kindTok.value,
      unitId: idTok.value,
      bodyStart: start + 3,
      bodyEnd: matchBrace(tokens, start + 2),
    };
  }
  return { unitKind: '', unitId: '', bodyStart: start, bodyEnd: tokens.length };
};

const parseDesignParamStmt = (
  tokens: readonly ProgramToken[],
  idx: number,
  closeIdx: number,
): VirtualModuleParam => {
  const semiIdx = readStmtEnd(tokens, idx, closeIdx);
  const eqOffset = tokens.slice(idx + 2, semiIdx).findIndex((t) => t.value === '=');
  const typeEnd = eqOffset >= 0 ? idx + 2 + eqOffset : semiIdx;
  const type = formatExprSlice(tokens.slice(idx + 2, typeEnd));
  const defaultValue =
    eqOffset >= 0 && typeEnd + 1 < semiIdx
      ? formatExprSlice(tokens.slice(typeEnd + 1, semiIdx))
      : undefined;
  return Object.freeze({
    name: tokens[idx]!.value,
    ...(type ? { type } : {}),
    ...(defaultValue ? { defaultValue } : {}),
  });
};

const collectDesignParams = (
  tokens: readonly ProgramToken[],
  openIdx: number,
  closeIdx: number,
  params: VirtualModuleParam[],
): void => {
  let i = openIdx + 1;
  while (i < closeIdx) {
    const cur = tokens[i]!;
    if (cur.value === 'check') {
      i = readStmtEnd(tokens, i, closeIdx) + 1;
    } else if (cur.kind === 'identifier' && tokens[i + 1]?.value === ':') {
      params.push(parseDesignParamStmt(tokens, i, closeIdx));
      i = readStmtEnd(tokens, i, closeIdx) + 1;
    } else {
      i += 1;
    }
  }
};

const collectParamsBlock = (
  tokens: readonly ProgramToken[],
  openIdx: number,
  closeIdx: number,
  params: VirtualModuleParam[],
): void => {
  let i = openIdx + 1;
  while (i < closeIdx) {
    const nameTok = tokens[i];
    if (nameTok?.kind === 'identifier' && tokens[i + 1]?.value === '=') {
      const semi = readStmtEnd(tokens, i, closeIdx);
      params.push(
        Object.freeze({
          name: nameTok.value,
          defaultValue: formatExprSlice(tokens.slice(i + 2, semi)),
        }),
      );
      i = semi + 1;
    } else {
      i += 1;
    }
  }
};

const collectComponentParams = (
  tokens: readonly ProgramToken[],
  openIdx: number,
  closeIdx: number,
  params: VirtualModuleParam[],
): void => {
  let i = openIdx + 1;
  while (i < closeIdx) {
    if (tokens[i]!.value === 'param' && tokens[i + 1]?.kind === 'identifier') {
      const name = tokens[i + 1]!.value;
      const stop = findParamEnd(tokens, i, closeIdx);
      const colonType =
        tokens[i + 2]?.value === ':' ? formatParamType(tokens, i + 3, stop) : undefined;
      params.push(Object.freeze({ name, ...(colonType ? { type: colonType } : {}) }));
      i = stop + 1;
      continue;
    }
    i = isSymbol(tokens[i], '{') ? matchBrace(tokens, i) + 1 : i + 1;
  }
};

const findParamEnd = (tokens: readonly ProgramToken[], start: number, limit: number): number => {
  for (let i = start; i < limit; i += 1) {
    const val = tokens[i]!.value;
    if (val === ';' || val === ',' || val === ')' || val === '}') return i;
  }
  return limit;
};

const formatParamType = (
  tokens: readonly ProgramToken[],
  start: number,
  limit: number,
): string | undefined => {
  let end = start;
  while (end < limit && tokens[end]!.value !== '=') end += 1;
  return formatExprSlice(tokens.slice(start, end)) || undefined;
};

const readQualifiedName = (
  tokens: readonly ProgramToken[],
  startIdx: number,
): { readonly name: string; readonly nextIdx: number } => {
  let name = tokens[startIdx]?.value ?? '';
  let scan = startIdx + 1;
  while (tokens[scan]?.value === '.' && tokens[scan + 1]?.kind === 'identifier') {
    name += `.${tokens[scan + 1]!.value}`;
    scan += 2;
  }
  return { name, nextIdx: scan };
};

const parseExportDecl = (
  tokens: readonly ProgramToken[],
  idx: number,
  end: number,
  exports: VirtualModuleExport[],
  params: VirtualModuleParam[],
): number => {
  const keyword = tokens[idx + 1]?.value;
  const { name, nextIdx } = readQualifiedName(tokens, idx + 2);
  const base =
    tokens[nextIdx]?.value === ':' ? readQualifiedName(tokens, nextIdx + 1).name : undefined;
  const kind = keyword === 'resource' ? base : keyword;
  const target = keyword === 'resource' ? undefined : base;
  const stmtEnd = readStmtEnd(tokens, idx, end);
  if (kind && name) exports.push(Object.freeze({ kind, name, ...(target ? { target } : {}) }));
  const openOffset = tokens.slice(nextIdx, stmtEnd + 1).findIndex((t) => isSymbol(t, '{'));
  if (openOffset >= 0) {
    const absOpen = nextIdx + openOffset;
    if (kind === 'design') collectDesignParams(tokens, absOpen, stmtEnd, params);
    else if (kind === 'component') collectComponentParams(tokens, absOpen, stmtEnd, params);
  }
  return stmtEnd + 1;
};

const describeMotions = (source: string) => {
  const motions = new Map<string, VirtualModuleExport>();
  for (const decl of parseAssetSource(source).unit?.declarations ?? []) {
    if (decl.kind !== 'motion' || !decl.exported) continue;
    motions.set(
      decl.id,
      Object.freeze({
        kind: decl.kind,
        name: decl.id,
        target: decl.rig.segments.join('.'),
        expressions: Object.freeze(
          (decl.expressions ?? []).map((track) =>
            Object.freeze({
              slot: track.slot,
              variants: Object.freeze([...expressionRequirements(track).keys()]),
            }),
          ),
        ),
      }),
    );
  }
  return motions;
};

export const projectModuleDescription = (
  descriptor: VirtualLibraryDescriptor,
  source: string,
  tokens: readonly ProgramToken[],
  header: ReturnType<typeof parseModuleHeader>,
): VirtualModuleDescription => {
  const imports: string[] = [];
  const exports: VirtualModuleExport[] = [];
  let motions: ReturnType<typeof describeMotions> | undefined;
  const params: VirtualModuleParam[] = [];
  let idx = header.bodyStart;
  while (idx < header.bodyEnd) {
    const tok = tokens[idx]!;
    if (tok.value === 'import' && tokens[idx + 1]?.kind === 'string') {
      imports.push(tokens[idx + 1]!.value);
      idx = readStmtEnd(tokens, idx, header.bodyEnd) + 1;
    } else if (tok.value === 'params' && isSymbol(tokens[idx + 1], '{')) {
      const close = matchBrace(tokens, idx + 1);
      collectParamsBlock(tokens, idx + 1, close, params);
      idx = close + 1;
    } else if (tok.value === 'export' && tokens[idx + 1]?.value === 'motion') {
      motions ??= describeMotions(source);
      const motion = motions.get(tokens[idx + 2]?.value ?? '');
      if (motion) exports.push(motion);
      idx = readStmtEnd(tokens, idx, header.bodyEnd) + 1;
    } else if (tok.value === 'export') {
      idx = parseExportDecl(tokens, idx, header.bodyEnd, exports, params);
    } else if (isSymbol(tok, '{')) {
      idx = matchBrace(tokens, idx) + 1;
    } else {
      idx += 1;
    }
  }
  return Object.freeze({
    ...descriptor,
    imports: Object.freeze(imports),
    exports: Object.freeze(exports),
    params: Object.freeze(params),
    source,
  });
};

// The standard structure registry marks its optional room and site namespaces with design_.
const isDesignImport = (tokens: readonly ProgramToken[], idx: number) =>
  tokens[idx + 2]?.value === 'as' && tokens[idx + 3]?.value.startsWith('design_');

export const projectSourceImports = (
  tokens: readonly ProgramToken[],
  isLibrary: (spec: string) => boolean,
) => {
  const header = parseModuleHeader(tokens);
  let hasDeclarations = false;
  const designImports = new Set<string>();
  const imports: string[] = [];
  const offered: string[] = [];
  let idx = header.bodyStart;
  while (idx < header.bodyEnd) {
    const tok = tokens[idx]!;
    if (tok.value === 'import' && tokens[idx + 1]?.kind === 'string') {
      const spec = tokens[idx + 1]!.value;
      imports.push(spec);
      if (isDesignImport(tokens, idx)) designImports.add(spec);
      idx = readStmtEnd(tokens, idx, header.bodyEnd) + 1;
    } else {
      // A pack export can refer to a provider asset.
      const target = tok.value === 'export' && tokens[idx + 3]?.value === '=' && tokens[idx + 4];
      if (target && target.kind === 'string' && isLibrary(target.value)) offered.push(target.value);
      hasDeclarations = true;
      idx = isSymbol(tok, '{') ? matchBrace(tokens, idx) + 1 : idx + 1;
    }
  }
  return {
    kind: header.unitKind,
    surfaceImports: designImports.size
      ? imports.filter((spec) => !designImports.has(spec))
      : undefined,
    needsStructureDesigns:
      header.unitKind === 'structure' &&
      tokens.some(
        (t) =>
          t.kind === 'identifier' &&
          ['room', 'place', 'traits', 'style', 'enclosure'].includes(t.value),
      ),
    // Header and import probes need camera defaults only.
    needsStructureSurfaces: header.unitKind === 'structure' && hasDeclarations,
    imports: Object.freeze(imports),
    offered: Object.freeze(offered),
  };
};
