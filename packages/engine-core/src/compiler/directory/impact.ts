import {
  IMPACT_CATEGORIES,
  readImpactMatrix,
  type ImpactBinding,
  type ImpactMatrix,
  type ImpactResponse,
  type ImpactSound,
} from '../../../../library/sdk/spec/impact';
import { workspaceTarget } from '../../project/workspace/graph/libraries';
import { resolveWorkspaceImport } from '../../project/directory/closure';
import type { DirectoryWorkspace } from '../../project/directory/contract';
import { failDecl } from '../../project/directory/declTokens';
import type {
  AshfoxStatement,
  AshfoxExpr,
  AshfoxNamedBlock,
} from '../../project/program/syntax/blockAst';
import {
  assertClosedChoice,
  collectBlockAssigns,
  decodeSignedNumber,
  parseAshfoxTop,
} from '../../project/program/syntax/blockLowering';
import type { SourceSpan } from '../../project/source/contract';
import { ImportDepth } from './imports';
import type { FilesByPath } from './units';

type Site = { file: string; span: SourceSpan };
type Decl = Site & { stmt: AshfoxNamedBlock; exported: boolean };
type Scope = { imports: Map<string, string>; names: Map<string, Decl> };
const fail = (file: string, span: SourceSpan, expected: string, actual: string): never =>
  failDecl(file, `Expected ${expected}, got ${actual}`, span);
const invalid = (site: Site, message: string): never => failDecl(site.file, message, site.span);

function fields(d: Decl, allowed: readonly string[]) {
  const { file, stmt } = d;
  const props = collectBlockAssigns(stmt.block, file, fail);
  for (const s of stmt.block.statements)
    if (s.kind === 'assign' && (s.easing || !allowed.includes(s.path)))
      failDecl(file, 'Invalid impact field ' + s.path, s.span);
  const need = (key: string) => props.get(key) ?? invalid(d, 'Missing ' + key);
  const number = (expr: AshfoxExpr, unit: 'plain' | 'cent' = 'plain') => {
    const n = decodeSignedNumber(expr, new Set([unit]));
    if (!n.ok) return fail(file, n.span, unit, n.actual);
    return unit === 'cent' ? n.value * 100 : n.value;
  };
  const text = (e: AshfoxExpr) =>
    (e.kind === 'path' || e.kind === 'string') && e.value
      ? e.value
      : fail(file, e.span, 'name', e.kind);
  const tuple = (e: AshfoxExpr, length: number) =>
    e.kind === 'tuple' && e.elements.length === length
      ? e.elements
      : fail(file, e.span, 'tuple of ' + length, e.kind);
  return { need, number, text, tuple, props };
}

function layer(d: Decl): ImpactSound {
  const { need, text, number, props } = fields(d, [
    'sound',
    'variant',
    'category',
    'gain',
    'pitch',
    'cooldown_ticks',
    'priority',
    'concurrency',
  ]);
  const category = need('category');
  return {
    sound: text(need('sound')),
    ...(props.has('variant') ? { variant: text(need('variant')) } : {}),
    category: assertClosedChoice(
      text(category),
      IMPACT_CATEGORIES,
      d.file,
      category.span,
      'sound category',
      fail,
    ),
    gain: number(need('gain')),
    cents: props.has('pitch') ? number(need('pitch'), 'cent') : 0,
    cooldownTicks: props.has('cooldown_ticks') ? number(need('cooldown_ticks')) : 0,
    priority: props.has('priority') ? number(need('priority')) : 0,
    concurrency: number(need('concurrency')),
  };
}

function response(d: Decl, getLayer: (e: AshfoxExpr) => ImpactSound): ImpactResponse {
  const { need, text, tuple, number, props } = fields(d, [
    'sounds',
    'effect',
    'flash',
    'shake',
    'hitstop_ticks',
  ]);
  const sounds = need('sounds');
  const flash = props.has('flash') ? tuple(need('flash'), 3) : null;
  const shake = props.has('shake') ? tuple(need('shake'), 2) : null;
  const color = flash && tuple(flash[0]!, 3);
  return {
    sounds:
      sounds.kind === 'list'
        ? sounds.elements.map(getLayer)
        : sounds.kind === 'path' && sounds.value === 'silent'
          ? null
          : fail(d.file, sounds.span, 'sound layers or silent', sounds.kind),
    effect: props.has('effect') ? text(need('effect')) : null,
    hitstopTicks: props.has('hitstop_ticks') ? number(need('hitstop_ticks')) : 0,
    flash:
      flash && color
        ? {
            color: [number(color[0]!), number(color[1]!), number(color[2]!)],
            lumens: number(flash[1]!),
            ticks: number(flash[2]!),
          }
        : null,
    shake: shake ? { amplitude: number(shake[0]!), ticks: number(shake[1]!) } : null,
  };
}

type ImpactIndex = { rows: Decl[]; budget?: Decl; footsteps?: Decl };
function addDeclaration(
  scope: Scope,
  file: string,
  s: AshfoxStatement,
  root: string,
  index: ImpactIndex,
) {
  const stmt = s.kind === 'export' ? s.declaration : s;
  if (stmt.kind !== 'named-block' || stmt.typeRef)
    return failDecl(file, 'Expected impact declaration', stmt.span);
  const d = { file, span: stmt.span, stmt, exported: s.kind === 'export' };
  const { blockKind, name } = stmt;
  if (file === root && !d.exported && blockKind === 'impact' && name) index.rows.push(d);
  else if (file === root && !d.exported && blockKind === 'footsteps' && name && !index.footsteps)
    index.footsteps = d;
  else if (file === root && !d.exported && blockKind === 'budget' && !name && !index.budget)
    index.budget = d;
  else if ((blockKind === 'layer' || blockKind === 'response') && name && !scope.names.has(name))
    scope.names.set(name, d);
  else invalid(d, 'Invalid or duplicate impact declaration ' + blockKind);
}
function impactLookup(scopes: Map<string, Scope>) {
  return function lookup(file: string, e: AshfoxExpr, kind: string) {
    if (e.kind !== 'path') return fail(file, e.span, kind, e.kind);
    const scope = scopes.get(file)!;
    const [first, second] = e.segments;
    const owner = second ? scopes.get(scope.imports.get(first!) ?? '') : scope;
    const d = owner?.names.get(second ?? first!);
    if (!d || d.stmt.blockKind !== kind || e.segments.length > 2 || (second && !d.exported))
      return fail(file, e.span, kind, e.value);
    return d;
  };
}
function impactScopes(root: string, files: FilesByPath, packages: DirectoryWorkspace['packages']) {
  const scopes = new Map<string, Scope>();
  const index: ImpactIndex = { rows: [] };
  const depth = new ImportDepth(
    (path) => new Error('Impact import cycle ' + path),
    (_, limit) => new Error('Impact import depth exceeds ' + limit),
  );
  const visit = (file: string) =>
    depth.visit(file, () => {
      const scope: Scope = { imports: new Map(), names: new Map() };
      scopes.set(file, scope);
      const source =
        files.get(file)?.source ?? failDecl('.ashfoxworkspace', 'Missing impact module ' + file);
      const top = parseAshfoxTop(source, file, ['module'], fail);
      for (const s of top.block.statements) {
        if (s.kind === 'import') {
          const path = resolveWorkspaceImport(packages, file, s.path);
          if (!path || !files.has(path))
            return failDecl(file, 'Missing impact import ' + s.path, s.pathSpan);
          if (scope.imports.has(s.alias))
            return failDecl(file, 'Duplicate impact import ' + s.alias, s.span);
          scope.imports.set(s.alias, path);
          visit(path);
          continue;
        }
        addDeclaration(scope, file, s, root, index);
      }
    });
  visit(root);
  return { lookup: impactLookup(scopes), ...index, paths: [...scopes.keys()] };
}

type SocketCheck = { model: string; socket: string; site: Site };
function compileBinding(
  d: Decl,
  getResponse: (file: string, e: AshfoxExpr) => Decl,
  responses: Map<Decl, ImpactResponse>,
  sites: Map<unknown, Site>,
  sockets: SocketCheck[],
) {
  const root = d.file;

  const { need, props, text, tuple, number } = fields(d, ['surface', 'speeds_mps', 'socket']);
  if (props.has('socket')) {
    const e = need('socket');
    const [model, socket] = tuple(e, 2);
    sockets.push({
      model: text(model!),
      socket: text(socket!),
      site: { file: root, span: e.span },
    });
  }
  const ranges = need('speeds_mps');
  if (ranges.kind !== 'list') return invalid(d, 'Expected speed ranges');
  const bands: ImpactBinding['bands'][number][] = [];
  const append = (speed: number, ref: Decl) => {
    const band = { speed, ...responses.get(ref)! };
    sites.set(band, ref);
    bands.push(band);
  };
  let previous: Decl | undefined;
  for (const item of ranges.elements) {
    const [range, from, to] = tuple(item, 3);
    if (range?.kind !== 'range') return failDecl(root, 'Expected speed range', item.span);
    const min = number(range.min),
      max = number(range.max);
    const start = getResponse(root, from!),
      end = getResponse(root, to!);
    if (min < 0 || min >= max || (previous && (previous !== start || bands.at(-1)?.speed !== min)))
      return failDecl(
        root,
        'Expected contiguous increasing speeds with shared response',
        range.span,
      );
    if (!previous) append(min, start);
    append(max, end);
    previous = end;
  }
  const binding = { weapon: d.stmt.name!, surface: text(need('surface')), bands };
  sites.set(binding, d);
  return binding;
}
function compileFootsteps(d: Decl) {
  const { text, number, need } = fields(d, [
    'water',
    'reach_m',
    'intensity',
    'seed',
    'slack_ticks',
  ]);
  return {
    action: d.stmt.name!,
    water: text(need('water')),
    reach: number(need('reach_m')),
    intensity: number(need('intensity')),
    seed: number(need('seed')),
    slack: number(need('slack_ticks')),
  };
}
export function compileImpactModule(
  specifier: string,
  files: FilesByPath,
  config: DirectoryWorkspace,
  catalog: Parameters<typeof readImpactMatrix>[1],
) {
  const root =
    workspaceTarget(config, specifier) ??
    failDecl('.ashfoxworkspace', 'Unknown impact module ' + specifier);
  const { lookup, rows, budget, footsteps, paths } = impactScopes(root, files, config.packages);
  const sites = new Map<unknown, Site>();
  const sockets: SocketCheck[] = [];
  const layers = new Map<Decl, ImpactSound>();
  const responses = new Map<Decl, ImpactResponse>();
  function getLayer(file: string, e: AshfoxExpr) {
    const d = lookup(file, e, 'layer');
    if (!layers.has(d)) {
      const value = layer(d);
      sites.set(value, d);
      layers.set(d, value);
    }
    return layers.get(d)!;
  }
  function getResponse(file: string, e: AshfoxExpr) {
    const d = lookup(file, e, 'response');
    if (!responses.has(d))
      responses.set(
        d,
        response(d, (ref) => getLayer(d.file, ref)),
      );
    return d;
  }
  const bindings = rows.map((d) => compileBinding(d, getResponse, responses, sites, sockets));
  const budgets: Partial<Record<ImpactSound['category'], number>> = {};
  if (budget) {
    const { props, number } = fields(
      budget,
      IMPACT_CATEGORIES.map((c) => c.toLowerCase()),
    );
    for (const c of IMPACT_CATEGORIES) {
      const n = props.get(c.toLowerCase());
      if (n) budgets[c] = number(n);
    }
    sites.set(budgets, budget);
  }
  const matrix: ImpactMatrix = {
    bindings,
    budgets,
    ...(footsteps && { footsteps: compileFootsteps(footsteps) }),
  };
  if (footsteps) sites.set(matrix.footsteps, footsteps);
  readImpactMatrix(matrix, catalog, (message, key) => {
    const site = sites.get(key);
    return failDecl(site?.file ?? root, message, site?.span);
  });
  return {
    matrix,
    paths,
    sockets: sockets.map(({ model, socket }) => ({ model, socket })),
    validateSocket: (has: (model: string, id: string) => boolean) => {
      for (const { model, socket, site } of sockets)
        if (!has(model, socket)) invalid(site, 'Foreign rig socket ' + model + '/' + socket);
    },
  };
}
