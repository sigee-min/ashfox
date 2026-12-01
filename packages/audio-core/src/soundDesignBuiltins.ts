export type DesignCheckVal =
  | { readonly kind: 'bool'; readonly value: boolean }
  | { readonly kind: 'string'; readonly value: string }
  | { readonly kind: 'color'; readonly value: string }
  | { readonly kind: 'number'; readonly value: number; readonly unit: string }
  | { readonly kind: 'tuple'; readonly items: readonly DesignCheckVal[] };

export type NumCheckVal = Extract<DesignCheckVal, { readonly kind: 'number' }>;

const evalCheckNumericCall = (
  name: string,
  args: readonly DesignCheckVal[],
): DesignCheckVal | null => {
  const valid =
    name === 'abs'
      ? args.length === 1
      : name === 'clamp'
        ? args.length === 3
        : (name === 'min' || name === 'max') && args.length >= 1;
  if (!valid || args.some((a) => a.kind !== 'number')) return null;
  const nums = args as readonly NumCheckVal[];
  const unit = nums[0]!.unit;
  if (nums.some((n) => n.unit !== unit)) return null;
  if (name === 'abs') return { kind: 'number', value: Math.abs(nums[0]!.value), unit };
  if (name === 'min') return { kind: 'number', value: Math.min(...nums.map((n) => n.value)), unit };
  if (name === 'max') return { kind: 'number', value: Math.max(...nums.map((n) => n.value)), unit };
  return {
    kind: 'number',
    value: Math.min(Math.max(nums[0]!.value, nums[1]!.value), nums[2]!.value),
    unit,
  };
};

const isTuple3Of = (
  val: DesignCheckVal | undefined,
  unit: string,
): val is Extract<DesignCheckVal, { readonly kind: 'tuple' }> & {
  readonly items: readonly NumCheckVal[];
} =>
  val?.kind === 'tuple' &&
  val.items.length === 3 &&
  val.items.every((x) => x.kind === 'number' && x.unit === unit);

const evalCheckTexels = (args: readonly DesignCheckVal[]): DesignCheckVal | null => {
  const [point, ppu] = args;
  if (args.length !== 2 || point?.kind !== 'number' || ppu?.kind !== 'number') return null;
  if (
    point.unit !== 'u' ||
    point.value < 0 ||
    ppu.unit !== '' ||
    !Number.isInteger(ppu.value) ||
    ppu.value <= 0
  ) {
    return null;
  }
  const scaled = point.value * ppu.value;
  const rounded = Math.round(scaled);
  return Math.abs(scaled - rounded) <= 1e-12
    ? { kind: 'number', value: rounded, unit: 'px' }
    : null;
};

const evalCheckVec = (arity: 2 | 3, args: readonly DesignCheckVal[]): DesignCheckVal | null => {
  if (args.length !== arity || args.some((a) => a.kind !== 'number')) return null;
  const nums = args as readonly NumCheckVal[];
  const unit = nums[0]!.unit;
  return unit === '' || nums.some((n) => n.unit !== unit) ? null : { kind: 'tuple', items: nums };
};

const evalCheckMirror = (
  axis: 0 | 1 | 2,
  args: readonly DesignCheckVal[],
): DesignCheckVal | null => {
  const [point, plane] = args;
  if (
    args.length !== 2 ||
    !isTuple3Of(point, 'u') ||
    plane?.kind !== 'number' ||
    plane.unit !== 'u'
  ) {
    return null;
  }
  const items = (point.items as readonly NumCheckVal[]).map((p, i) =>
    i === axis ? { kind: 'number' as const, value: 2 * plane.value - p.value, unit: 'u' } : p,
  );
  return { kind: 'tuple', items };
};

const evalCheckBoxOrigin = (args: readonly DesignCheckVal[]): DesignCheckVal | null => {
  const [point, size, align] = args;
  if (
    args.length !== 3 ||
    !isTuple3Of(point, 'u') ||
    !isTuple3Of(size, 'u') ||
    !isTuple3Of(align, 'ratio')
  ) {
    return null;
  }
  const items: NumCheckVal[] = [];
  for (let i = 0; i < 3; i += 1) {
    const [p, s, a] = [point.items[i]!, size.items[i]!, align.items[i]!];
    if (s.value <= 0 || a.value < 0 || a.value > 1) return null;
    items.push({ kind: 'number', value: p.value - s.value * a.value, unit: 'u' });
  }
  return { kind: 'tuple', items };
};

export const evalCheckCall = (
  name: string,
  args: readonly DesignCheckVal[],
): DesignCheckVal | null => {
  if (name === 'abs' || name === 'min' || name === 'max' || name === 'clamp') {
    return evalCheckNumericCall(name, args);
  }
  if (name === 'vec2' || name === 'vec3') return evalCheckVec(name === 'vec2' ? 2 : 3, args);
  if (name === 'texels') return evalCheckTexels(args);
  if (name === 'mirror_x' || name === 'mirror_y' || name === 'mirror_z') {
    return evalCheckMirror(name === 'mirror_x' ? 0 : name === 'mirror_y' ? 1 : 2, args);
  }
  return name === 'box_origin' ? evalCheckBoxOrigin(args) : null;
};

export const resolveCheckAxis = (val: DesignCheckVal, member: string): DesignCheckVal | null => {
  if (val.kind !== 'tuple') return null;
  const idx = member === 'x' ? 0 : member === 'y' ? 1 : member === 'z' ? 2 : -1;
  return idx >= 0 && idx < val.items.length ? val.items[idx]! : null;
};
