/**
 * The regional plan of a world (#3719): joins intent, terrain, frontage and access.
 *
 * Owner: compiler/world/regional.
 * Guarantees:
 * - The macro plan is solved once; region tiles are cut from it one at a time, and a tile gives
 *   the same result alone, in any order and in a second run.
 * - Every placement asked for stands, and every door that asks for it has a walk to a street, or
 *   the build fails with the source span, the lot and the reason.
 * - One ID per placement, shared by its doors. One owner tile per structure and object.
 * - Every column of a tile has one ground role and one surface layer.
 * - Dependency discovery reads sources and runs no layout.
 */
export { collectWorldDependencies } from './dependencies';
export type { DependencyInput, WorldDependencies } from './dependencies';
export { planRegionalWorld } from './plan';
export { exteriorTile, iterateRegionalTiles, regionalTile } from './tiles';
export type * from './types';
export { GROUND_ROLES } from './types';
