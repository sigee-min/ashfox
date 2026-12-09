import type { AshfoxNamedBlock } from '../program/syntax/blockAst';
import type { StructureCanopyOp, StructureLimbOp } from './contract';
import { asScalar, asStr, asVec3, assertAllowedAttrs, readBlockAssigns } from './grammar';

const LIMB_ATTRS: ReadonlySet<string> = new Set([
  'from',
  'to',
  'mid',
  'radius',
  'end_radius',
  'block',
]);
const CANOPY_ATTRS: ReadonlySet<string> = new Set([
  'center',
  'radii',
  'block',
  'density',
  'hollow',
  'droop',
]);

/** `limb { from = …; to = …; [mid = …;] radius = r0; [end_radius = r1;] block = k; }` */
export const parseLimbOp = (stmt: AshfoxNamedBlock, file: string): StructureLimbOp => {
  const attrs = readBlockAssigns(stmt.block, file);
  assertAllowedAttrs(file, stmt.span, attrs, LIMB_ATTRS);
  return {
    op: 'limb',
    from: asVec3(file, stmt.span, attrs.from, 'from'),
    to: asVec3(file, stmt.span, attrs.to, 'to'),
    ...(attrs.mid ? { mid: asVec3(file, stmt.span, attrs.mid, 'mid') } : {}),
    radius: asScalar(file, stmt.span, attrs.radius, 'radius'),
    ...(attrs.end_radius
      ? { endRadius: asScalar(file, stmt.span, attrs.end_radius, 'end_radius') }
      : {}),
    block: asStr(file, stmt.span, attrs.block, 'block'),
  };
};

/** `canopy { center = …; radii = …; block = k; [density = p;] [hollow = p;] [droop = n;] }` */
export const parseCanopyOp = (stmt: AshfoxNamedBlock, file: string): StructureCanopyOp => {
  const attrs = readBlockAssigns(stmt.block, file);
  assertAllowedAttrs(file, stmt.span, attrs, CANOPY_ATTRS);
  return {
    op: 'canopy',
    center: asVec3(file, stmt.span, attrs.center, 'center'),
    radii: asVec3(file, stmt.span, attrs.radii, 'radii'),
    block: asStr(file, stmt.span, attrs.block, 'block'),
    ...(attrs.density ? { density: asScalar(file, stmt.span, attrs.density, 'density') } : {}),
    ...(attrs.hollow ? { hollow: asScalar(file, stmt.span, attrs.hollow, 'hollow') } : {}),
    ...(attrs.droop ? { droop: asScalar(file, stmt.span, attrs.droop, 'droop') } : {}),
  };
};
