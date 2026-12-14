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
