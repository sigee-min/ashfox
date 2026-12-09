import type { WorldHeightfield, WorldProduct } from '../../../../compiler/world/contract';
import { collectStandingProps, type PlacedWorldProp } from './worldScatterBatch';

type StandingPropsByChunk = ReadonlyMap<number, readonly PlacedWorldProp[]>;

interface StandingPropIndex {
  readonly pois: StandingPropsByChunk;
  readonly village: StandingPropsByChunk;
}

const STANDING_PROPS = new WeakMap<WorldProduct, StandingPropIndex>();
const EMPTY_PROPS: readonly PlacedWorldProp[] = [];

const chunksContaining = (point: number, hf: WorldHeightfield): readonly number[] => {
  const half = hf.size * 0.5;
  const approx = Math.floor((point + half) / hf.chunkSize);
  const matches: number[] = [];
  // Recheck each side of the estimated seam using the exporter's half-open bounds.
  // Fractional chunk sizes can round a shared endpoint differently in adjacent chunks.
  for (
    let chunk = Math.max(0, approx - 1);
    chunk <= Math.min(hf.chunksPerAxis - 1, approx + 1);
    chunk += 1
  ) {
    const origin = -half + chunk * hf.chunkSize;
    if (point >= origin && point < origin + hf.chunkSize) matches.push(chunk);
  }
  return matches;
};

const groupByChunk = (
  props: readonly PlacedWorldProp[],
  hf: WorldHeightfield,
): StandingPropsByChunk => {
  const groups = new Map<number, PlacedWorldProp[]>();
  for (const prop of props) {
    const [x, , z] = prop.position;
    const xs = chunksContaining(x, hf);
    const zs = chunksContaining(z, hf);
    for (const cz of zs) {
      for (const cx of xs) {
        const key = cz * hf.chunksPerAxis + cx;
        const group = groups.get(key);
        if (group) group.push(prop);
        else groups.set(key, [prop]);
      }
    }
  }
  return groups;
};

const getIndex = (product: WorldProduct): StandingPropIndex => {
  const cached = STANDING_PROPS.get(product);
  if (cached) return cached;
  const { pois, village } = collectStandingProps(product, () => true);
  const index = {
    pois: groupByChunk(pois, product.heightfield),
    village: groupByChunk(village, product.heightfield),
  };
  STANDING_PROPS.set(product, index);
  return index;
};

export const chunkStandingProps = (product: WorldProduct, cx: number, cz: number) => {
  const { chunksPerAxis } = product.heightfield;
  if (cx < 0 || cz < 0 || cx >= chunksPerAxis || cz >= chunksPerAxis) {
    return { pois: EMPTY_PROPS, village: EMPTY_PROPS };
  }
  const index = getIndex(product);
  const key = cz * chunksPerAxis + cx;
  return {
    pois: index.pois.get(key) ?? EMPTY_PROPS,
    village: index.village.get(key) ?? EMPTY_PROPS,
  };
};
