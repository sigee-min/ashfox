/** Visitor callbacks for deterministic pre/post-order geometry traversal. */
export interface GeometryVisitor<TNode> {
  readonly shouldContinue?: () => boolean;
  readonly childrenOf: (node: TNode) => readonly TNode[] | null | undefined;
  readonly enter?: (node: TNode) => boolean | void;
  readonly leave?: (node: TNode) => void;
}

/** Traverse geometry nodes in deterministic pre/post-order with optional early termination. */
export const visitGeometry = <TNode>(
  nodes: readonly TNode[],
  visitor: GeometryVisitor<TNode>,
): boolean => {
  for (const node of nodes) {
    if (visitor.shouldContinue && !visitor.shouldContinue()) return false;
    if (visitor.enter?.(node) === false) continue;
    const children = visitor.childrenOf(node);
    if (children && children.length > 0 && !visitGeometry(children, visitor)) return false;
    visitor.leave?.(node);
  }
  return true;
};
