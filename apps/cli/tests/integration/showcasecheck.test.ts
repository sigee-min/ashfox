import { checkShowcaseRest } from './support/showcaseslice';

// Split from structure.test.ts by package and round-robin part 1 of 2: every showcase check slice
// that is neither structures (structcheck<k>.test.ts) nor a world (showcaseworld<k>.test.ts).
// Part 1 also proves the slices partition the showcase, so every entry is checked exactly once.
checkShowcaseRest(1, 2);
