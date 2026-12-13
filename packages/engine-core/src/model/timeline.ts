export interface ExpressionMotionEntry {
  readonly startTime: number;
  readonly endTime: number | null;
  readonly variant: string;
}

export interface Change {
  readonly time: number;
  readonly on: boolean;
}
// Stable sorting preserves declaration order for coincident starts.
// End markers advance the clock without displacing a new winner.
const boundaries = (entries: readonly ExpressionMotionEntry[]) => {
  const events: { time: number; entry?: ExpressionMotionEntry }[] = [{ time: 0 }];
  for (const entry of entries) {
    events.push({ time: entry.startTime, entry });
    if (entry.endTime !== null) events.push({ time: entry.endTime });
  }
  return events.sort((a, b) => a.time - b.time);
};

// Resolve one winner at each boundary, then emit only the two visibility
// changes. Later windows take priority and reveal the current point on exit.
const compileTimeline = (entries: readonly ExpressionMotionEntry[], fallback: string) => {
  const events = boundaries(entries);
  const changes = new Map<string, Change[]>();
  const record = (variant: string, time: number, on: boolean) => {
    const keys = changes.get(variant) ?? [];
    keys.push({ time, on });
    changes.set(variant, keys);
  };
  const windows: ExpressionMotionEntry[] = [];
  let point = fallback;
  let previous: string | null = null;
  for (const [index, { time, entry }] of events.entries()) {
    if (entry?.endTime === null) point = entry.variant;
    else if (entry) windows.push(entry);
    if (events[index + 1]?.time === time) continue;
    while (windows.length && windows.at(-1)!.endTime! <= time) windows.pop();
    const winner = windows.at(-1)?.variant ?? point;
    if (winner === previous) continue;
    if (previous !== null) record(previous, time, false);
    record(winner, time, true);
    previous = winner;
  }
  return changes;
};

// A schedule's window identity includes all baked timing and side delays.
// Duration affects the final channel key only, outside this clip-local cache.
export const timelineResolver = () => {
  const cache = new Map<
    readonly ExpressionMotionEntry[],
    Map<string, ReturnType<typeof compileTimeline>>
  >();
  return (windows: readonly ExpressionMotionEntry[], rest: string) => {
    let byRest = cache.get(windows);
    if (!byRest) {
      byRest = new Map();
      cache.set(windows, byRest);
    }
    let timeline = byRest.get(rest);
    if (!timeline) {
      timeline = compileTimeline(windows, rest);
      byRest.set(rest, timeline);
    }
    return timeline;
  };
};
