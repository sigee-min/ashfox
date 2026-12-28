import { blockSchema } from '@ashfox/internal-contracts';
import type { Vec3, CollisionBoxes } from '../../../model/identity';
import type { AshfoxNamedBlock, AshfoxExpr } from './blockAst';
import { decodeSignedNumber, type createDomainFail } from './blockLowering';
import { bindFields } from './domainFields';

const collision = blockSchema('collision', [], ['mode']);
const box = blockSchema('box', [], ['from', 'to']);

export function readCollision(
  stmt: AshfoxNamedBlock,
  file: string,
  unit: 'unit' | 'block',
  fail: ReturnType<typeof createDomainFail>,
): CollisionBoxes {
  const boxes: CollisionBoxes[number][] = [];
  const point = collisionPoint(stmt, file, unit, fail);
  const fields = bindFields(collision, stmt.block, file, fail, (child) => {
    if (
      child.kind !== 'named-block' ||
      child.blockKind !== 'box' ||
      child.name !== null ||
      child.typeRef
    )
      return fail(file, child.span, 'unnamed collision box', child.kind);
    const sides = bindFields(box, child.block, file, fail);
    const from = point(sides.find((s) => s.path === 'from')?.value);
    const to = point(sides.find((s) => s.path === 'to')?.value);
    if (from.some((n, i) => !Number.isFinite(to[i]! - n) || n >= to[i]!))
      return fail(
        file,
        child.span,
        'positive collision box extent on every axis',
        'invalid bounds',
      );
    boxes.push({ from, to });
  });
  const mode = fields[0]?.value;
  if (stmt.typeRef || mode?.kind !== 'path' || mode.value !== (boxes.length ? 'proxy' : 'exclude'))
    return fail(
      file,
      stmt.span,
      'collision mode exclude without boxes or proxy with one or more boxes',
      mode?.kind === 'path' ? mode.value : 'invalid mode',
    );
  return boxes;
}

function collisionPoint(
  stmt: AshfoxNamedBlock,
  file: string,
  unit: 'unit' | 'block',
  fail: ReturnType<typeof createDomainFail>,
) {
  const units = new Set([unit]);
  return (expr: AshfoxExpr | undefined): Vec3 => {
    if (expr?.kind !== 'tuple' || expr.elements.length !== 3)
      return fail(
        file,
        expr?.span ?? stmt.span,
        'collision box from and to triples',
        expr?.kind ?? 'missing',
      );
    const values = expr.elements.map((e) => {
      const n = decodeSignedNumber(e, units);
      if (!n.ok || !Number.isFinite(n.value))
        return fail(
          file,
          e.span,
          unit === 'unit' ? 'finite u coordinate' : 'finite b coordinate',
          e.kind,
        );
      return unit === 'unit' ? n.value : n.value * 16;
    });
    return [values[0]!, values[1]!, values[2]!];
  };
}
