import type { SceneNode } from './scene';

export const EXPRESSION_KEY_TAG_PREFIX = 'expression:';

/** Extract the expression variant identifier tag from an expression variant plane node. */
export const expressionVariantName = (node: SceneNode): string | null => {
  const tag = node.tags?.find((entry) => entry.startsWith(EXPRESSION_KEY_TAG_PREFIX));
  return tag === undefined ? null : tag.slice(EXPRESSION_KEY_TAG_PREFIX.length);
};
