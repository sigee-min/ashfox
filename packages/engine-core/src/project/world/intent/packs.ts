/**
 * Owner: #3715 (pack export composition and validation).
 * Guarantees: rejects missing, cyclic, and conflicting exports across packs;
 * validates cardinal exterior ports on connected structure placements.
 */
import { DEFAULT_WORKSPACE_LIMITS } from '../../workspace/limits';
import type { SourceSpan } from '../../source/contract';
import type {
  CardinalDir,
  DiagSink,
  WorldExteriorPort,
  WorldPackExport,
  WorldPackModule,
} from './types';

type FoundExport = { exp: WorldPackExport; ownerPath: string };
export const compareStrings = (left: string, right: string): number =>
  left < right ? -1 : left > right ? 1 : 0;

const isCardinal = (d: CardinalDir) =>
  Number.isInteger(d.dx) && Number.isInteger(d.dz) && Math.abs(d.dx) + Math.abs(d.dz) === 1;

export const hasValidExteriorPort = (ports: readonly WorldExteriorPort[] | undefined): boolean =>
  (ports ?? []).some(
    (p) =>
      p.exterior &&
      isCardinal(p.outward) &&
      p.cell.every(Number.isInteger) &&
      Number.isInteger(p.widthBlocks) &&
      p.widthBlocks >= 1 &&
      Number.isInteger(p.heightTicks) &&
      p.heightTicks >= 1,
  );

function checkPackImports(
  byPath: ReadonlyMap<string, WorldPackModule>,
  paths: readonly string[],
  span: SourceSpan,
  fail: DiagSink,
) {
  const visiting = new Set<string>();
  const depths = new Map<string, number>();
  const visit = (packPath: string): number => {
    const depth = depths.get(packPath) ?? 1;
    if (!byPath.has(packPath)) return 0;
    if (visiting.has(packPath)) {
      const msg = `Pack "${packPath}" imports itself directly or through another pack.`;
      fail('world.pack-cyclic-export', msg, span, `Remove the cycle involving "${packPath}".`);
      return 0;
    }
    if (visiting.size + depth > DEFAULT_WORKSPACE_LIMITS.maxImportDepth) {
      fail(
        'world.expansion-budget',
        `Import depth exceeded at "${packPath}".`,
        span,
        'Reduce nested imports.',
      );
      return 0;
    }
    if (depths.has(packPath)) return depth;
    visiting.add(packPath);
    let longest = 1;
    for (const target of Object.values(byPath.get(packPath)?.imports ?? {}))
      longest = Math.max(longest, 1 + visit(target));
    visiting.delete(packPath);
    depths.set(packPath, longest);
    return longest;
  };
  for (const packPath of paths) visit(packPath);
}

export const indexPackClosure = (
  packs: readonly WorldPackModule[],
  span: SourceSpan,
  fail: DiagSink,
): ReadonlyMap<string, WorldPackModule> => {
  const byPath = new Map<string, WorldPackModule>();
  for (const pack of packs) {
    if (byPath.has(pack.path)) {
      const msg = `Pack "${pack.path}" was provided more than once.`;
      fail('world.pack-conflicting-export', msg, span, 'Pass each pack path once.');
    } else byPath.set(pack.path, pack);
  }
  const paths = [...byPath.keys()].sort(compareStrings);
  checkPackImports(byPath, paths, span, fail);
  const owners = new Map<string, { path: string; name: string }>();
  for (const packPath of paths) {
    for (const exp of byPath.get(packPath)!.exports) {
      if (exp.ref !== undefined) continue;
      const key = `${exp.kind}\0${exp.id}`;
      const prev = owners.get(key);
      if (prev && (prev.path !== packPath || prev.name !== exp.name)) {
        const msg = `Both "${prev.path}" and "${packPath}" export ${exp.kind} id "${exp.id}".`;
        fail('world.pack-conflicting-export', msg, span, `Give each ${exp.kind} a distinct id.`);
      } else owners.set(key, { path: packPath, name: exp.name });
    }
  }
  return byPath;
};

const followForward = (
  packs: ReadonlyMap<string, WorldPackModule>,
  mod: WorldPackModule,
  exp: WorldPackExport,
  span: SourceSpan,
  seen: Set<string>,
  fail: DiagSink,
): FoundExport | null => {
  const ref = exp.ref!;
  const dot = ref.indexOf('.');
  const alias = ref.slice(0, Math.max(dot, 0));
  const targetPath = dot < 0 ? mod.path : mod.imports?.[alias];
  if (!targetPath) {
    const msg = `Pack "${mod.path}" has no import alias "${alias}" for "${ref}".`;
    fail('world.pack-missing', msg, span, `Add an import for "${alias}" in "${mod.path}".`);
    return null;
  }
  const target = lookupPackExport(packs, targetPath, ref.slice(dot + 1), span, seen, fail);
  if (!target) return null;
  if (target.exp.kind !== exp.kind) {
    const msg = `Export "${exp.name}" expects kind ${exp.kind}, but "${ref}" is ${target.exp.kind}.`;
    const hint = `Change kind to ${target.exp.kind} or point "${exp.name}" at a ${exp.kind}.`;
    fail('world.pack-conflicting-export', msg, span, hint);
    return null;
  }
  return target;
};

export const lookupPackExport = (
  packs: ReadonlyMap<string, WorldPackModule>,
  packPath: string,
  expName: string,
  span: SourceSpan,
  seen: Set<string>,
  fail: DiagSink,
): FoundExport | null => {
  const visitKey = `${packPath}\0${expName}`;
  if (seen.has(visitKey)) {
    const msg = `Export "${expName}" in "${packPath}" forwards back to itself in a cycle.`;
    fail('world.pack-cyclic-export', msg, span, `Point "${expName}" to a concrete export.`);
    return null;
  }
  const mod = packs.get(packPath);
  if (!mod) {
    const msg = `Pack "${packPath}" is not loaded.`;
    fail('world.pack-missing', msg, span, `Load "${packPath}" or fix the import path.`);
    return null;
  }
  const exp = mod.exports.find((entry) => entry.name === expName);
  if (!exp) {
    const msg = `Pack "${packPath}" has no export named "${expName}".`;
    fail('world.pack-missing-export', msg, span, `Export "${expName}" from "${packPath}".`);
    return null;
  }
  if (exp.ref === undefined) return { exp, ownerPath: packPath };
  seen.add(visitKey);
  const resolved = followForward(packs, mod, exp, span, seen, fail);
  seen.delete(visitKey);
  return resolved;
};
