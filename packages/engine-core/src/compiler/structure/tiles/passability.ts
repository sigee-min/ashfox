/**
 * The one passability rule of the block catalog. Colliders, navigation and the circulation
 * audit read these flags (through `meta/blockPhysics`), never their own shape lists.
 */
export interface BlockPhysicsFlags {
  /** A body may occupy the cell: the block emits no collider. */
  readonly passable: boolean;
  /** A body in the cell can climb up or down (ladders). Implies `passable`. */
  readonly climbable: boolean;
  /** A body can stand on top of the block (the cell above is a floor cell). */
  readonly standable: boolean;
}

/** Walk-through shapes (sub-block fixtures included): no collider, no headroom loss. */
const PASSABLE_SHAPES = new Set(['air', 'door', 'carpet', 'torch', 'lantern', 'pot', 'vine']);

export const derivePhysicsFlags = (
  shape: string,
  block: { readonly furniture: boolean; readonly solidOpaque: boolean },
  override: { readonly passable?: boolean; readonly climbable?: boolean } | undefined,
): BlockPhysicsFlags => {
  const climbable = override?.climbable ?? shape === 'ladder';
  const passable = climbable || (override?.passable ?? PASSABLE_SHAPES.has(shape));
  const tread = shape === 'stair' || shape === 'slab';
  return {
    passable,
    climbable,
    standable: !passable && !block.furniture && (block.solidOpaque || tread),
  };
};
