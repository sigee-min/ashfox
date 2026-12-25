/**
 * The squares of a zone, and the one object in the middle of each that states one. It is set before
 * anything is scattered, and keeps its bypass free.
 */
import type { SourceSpan } from '../../../project/source/contract';
import type { WorldBlockIntent } from '../../../project/world/intent';
import { isFree, propsOf, settingOf } from './kit';
import { contentOf, sectionOf, squareOf } from './lookup';
import type { LotPlan } from './lots';
import { RESERVED, type Reservations } from './reserve';
import { objectAt, take } from './spots';
import { RegionalFailure, type PlacedObject, type RegionalInput } from './types';

export interface SquareContext {
  readonly input: RegionalInput;
  readonly lots: LotPlan;
  readonly paths: readonly WorldBlockIntent<'path'>[];
  readonly plazas: readonly WorldBlockIntent<'plaza'>[];
  readonly span: SourceSpan;
}

/** The frame of each street class, by path. */
export const sectionsOf = ({ input, paths }: SquareContext) =>
  new Map(paths.map((path) => [path.symbol, sectionOf(input.packs, path.street, path.span)]));

/** Every plaza and street square with its frame and the box of its cells. */
export const squaresOf = (context: SquareContext) => {
  const { input, lots, plazas } = context;
  const { publicCells, squares } = lots.frontage;
  const sections = sectionsOf(context);
  const streetSize = (pathId: string, kind: 'end' | 'junction') => {
    const path = context.paths.find((entry) => entry.symbol === pathId)!;
    const street = contentOf(input.packs, path.street, 'street', path.span);
    return (kind === 'end' ? street.end : street.junction_square!).size;
  };
  const styled = [
    ...plazas.map(({ symbol, style, size, span }) => {
      const ref = { path: style.packPath, name: style.name };
      return { id: symbol, frame: squareOf(input.packs, ref, span), size, span };
    }),
    ...squares.map(({ id, pathId, kind }) => {
      const frame = sections.get(pathId)![kind]!;
      return { id, frame, size: streetSize(pathId, kind), span: context.span };
    }),
  ];
  return styled.flatMap(({ id, frame, size, span }) => {
    const own = publicCells.filter((c) => c.surface === 'plaza' && c.routeIds.includes(id));
    if (own.length === 0) return [];
    const xs = own.map((c) => c.x);
    const zs = own.map((c) => c.z);
    const box = {
      minX: Math.min(...xs),
      minZ: Math.min(...zs),
      maxX: Math.max(...xs),
      maxZ: Math.max(...zs),
    };
    return [{ id, frame, box, size, span }];
  });
};

type Square = ReturnType<typeof squaresOf>[number];

/**
 * The places in a square that keep the bypass free round its centre, the nearest to the middle
 * first. A ring that carries nothing is free ground and counts for it. A square declared too small for its centre is a fault of the source; one that ways cut into
 * has no such place.
 */
const middles = (
  { id, frame, box, size, span }: Square,
  { sizeX, sizeZ }: { readonly sizeX: number; readonly sizeZ: number },
) => {
  const carrying = frame.rings.slice(
    0,
    frame.rings.map((ring) => ring.edges.length > 0).lastIndexOf(true) + 1,
  );
  const inset = frame.bypass + carrying.reduce((sum, ring) => sum + ring.width, 0);
  if (size[0] < 2 * inset + sizeX || size[1] < 2 * inset + sizeZ) {
    const message = `Square "${id}" is too small for its centre with ${frame.bypass} blocks round it.`;
    throw new RegionalFailure({ code: 'world.no-room', message, span });
  }
  const spare = {
    x: box.maxX - box.minX + 1 - 2 * inset - sizeX,
    z: box.maxZ - box.minZ + 1 - 2 * inset - sizeZ,
  };
  const off = (dx: number, dz: number) => Math.abs(2 * dx - spare.x) + Math.abs(2 * dz - spare.z);
  return Array.from({ length: Math.max(0, spare.x + 1) }, (_, dx) =>
    Array.from({ length: Math.max(0, spare.z + 1) }, (_, dz) => ({ dx, dz, off: off(dx, dz) })),
  )
    .flat()
    .sort((a, b) => a.off - b.off)
    .map(({ dx, dz }) => ({ x: box.minX + inset + dx, z: box.minZ + inset + dz }));
};

/**
 * Sets the centres. A square whose room is all taken by ways, walks and door views stands without
 * one, and says so.
 */
export const setCentres = (context: SquareContext, reserved: Reservations) => {
  const prop = propsOf(context.input, context.span);
  const objects: PlacedObject[] = [];
  const kit = new Map<string, string>();
  const blocked: string[] = [];
  for (const square of squaresOf(context)) {
    if (!square.frame.center) continue;
    const found = prop(square.frame.center);
    const item = settingOf('edge:center', found);
    const facing = { dx: 0, dz: 1 } as const;
    const fits = middles(square, found.size).flatMap((at) => {
      const object = objectAt(reserved, item, { ...at, facing }, RESERVED.street);
      return object && isFree(reserved, object.footprint, 0) ? [object] : [];
    });
    if (fits.length === 0) {
      blocked.push(`Square "${square.id}" stands without its centre: ways cross its middle.`);
      continue;
    }
    objects.push(take(reserved, fits[0]!));
    kit.set(found.id, found.file);
  }
  return { objects, kit, blocked };
};
