/**
 * How the leaf cards of one voxel stand in it. The kernel `cards.core.glsl` is the only reader
 * of these rows and both engines draw through it. A layout knows nothing of species or artwork.
 *
 * The world cell alone decides every choice, as three integers and never a page, tile, or load
 * order, so a plant keeps its pose across edits, reloads, and seams.
 */
interface Card {
  /** Bearing after the turn of the cell, as a share of a full turn. Half a turn mirrors the art. */
  readonly turn: number;
  /** Distance of the foot from the centre, along the face of the card, in blocks. */
  readonly offset: number;
  /** How far the top hangs over the foot, along the face, in blocks. */
  readonly lean: number;
  /** Height as a share of the plant. */
  readonly height: number;
}
interface CardLayout {
  /** Least width in blocks when a card faces a side of the block, and what the cell may add. */
  readonly width: readonly [number, number];
  /**
   * Share of the free room that the cell may shift the whole plant by. A plant without it stands
   * in the centre and spans the same part of its block at any turn.
   */
  readonly spread: number;
  /** Most that the cell turns one card out of its bearing, as a share of a full turn. */
  readonly jitter: number;
  /** At most four, since the mesher draws four upright sides. */
  readonly cards: readonly Card[];
}

export const CARD_LAYOUTS = {
  /** Two upright cards across each other. */
  pair: {
    width: [0.72, 0.04],
    spread: 1,
    jitter: 0,
    cards: [
      { turn: 0.125, offset: 0, lean: 0, height: 1 },
      { turn: -0.125, offset: 0, lean: 0, height: 1 },
    ],
  },
  /** Four cards beside the centre that lean apart and together fill the block. */
  tuft: {
    width: [0.97, 0.01],
    spread: 0,
    jitter: 0.01,
    cards: [
      { turn: 0, offset: 0.07, lean: 0.11, height: 1 },
      { turn: 0.25, offset: -0.09, lean: -0.1, height: 0.84 },
      { turn: 0.625, offset: 0.11, lean: 0.12, height: 0.72 },
      { turn: 0.875, offset: -0.05, lean: -0.11, height: 0.92 },
    ],
  },
} as const satisfies Record<string, CardLayout>;

export type CardLayoutName = keyof typeof CARD_LAYOUTS;
/** The index of a name here is the layout number in the shaders. */
export const CARD_LAYOUT_NAMES = Object.keys(CARD_LAYOUTS) as CardLayoutName[];
