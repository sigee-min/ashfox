/**
 * Owner: #3715 (pack export composition and validation).
 * Guarantees: rejects duplicate, missing, cyclic, conflicting, and ambiguous pack exports;
 * validates cardinal exterior ports on connected structure placements.
 */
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
  const [visiting, visited] = [new Set<string>(), new Set<string>()];
  const visit = (packPath: string): void => {
    if (visited.has(packPath)) return;
    if (visiting.has(packPath)) {
      const msg = `Pack "${packPath}" imports itself directly or through another pack.`;
      fail('world.pack-cyclic-export', msg, span, `Remove the cycle involving "${packPath}".`);
      return;
    }
    visiting.add(packPath);
    for (const target of Object.values(byPath.get(packPath)?.imports ?? {})) visit(target);
    visiting.delete(packPath);
    visited.add(packPath);
  };
  for (const packPath of paths) visit(packPath);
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
  if (dot <= 0 || dot >= ref.length - 1) {
    const msg = `Forward reference "${ref}" in "${mod.path}" is not in alias.name form.`;
    fail('world.pack-missing-export', msg, span, 'Use alias.name, for example "kit.unit".');
    return null;
  }
  const alias = ref.slice(0, dot);
  const targetPath = mod.imports?.[alias];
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
  const matches = mod.exports.filter((entry) => entry.name === expName);
  if (matches.length === 0) {
    const msg = `Pack "${packPath}" has no export named "${expName}".`;
    fail('world.pack-missing-export', msg, span, `Export "${expName}" from "${packPath}".`);
    return null;
  }
  if (matches.length > 1) {
    const first = matches[0]!;
    const differs = matches.some((entry) => entry.kind !== first.kind || entry.id !== first.id);
    const code = differs ? 'world.pack-conflicting-export' : 'world.pack-ambiguous-export';
    const msg = differs
      ? `Pack "${packPath}" defines "${expName}" with conflicting kinds or ids.`
      : `Pack "${packPath}" defines "${expName}" more than once.`;
    fail(code, msg, span, `Keep a single export named "${expName}" in "${packPath}".`);
    return null;
  }
  const exp = matches[0]!;
  if (exp.ref === undefined) return { exp, ownerPath: packPath };
  seen.add(visitKey);
  const resolved = followForward(packs, mod, exp, span, seen, fail);
  seen.delete(visitKey);
  return resolved;
};
