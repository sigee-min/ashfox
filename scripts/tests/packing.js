'use strict';

const seeds = require('../config/ci-test-timings.json').suites;
const tracked = new Map(Object.entries({ ...seeds['engine-core'], ...seeds.cli }));

// Elapsed time is the tracked proxy for contention. Charge a half-worker
// premium for long files and discount only short backfill. A faster overlay
// cannot lower a file's reservation. A serial runner always makes progress.
const demand = (id, rank) => {
  const ms = Math.max(tracked.get(id) ?? 0, rank);
  if (ms >= 40000) return 1.5;
  return ms >= 10000 ? 0.75 : 0.5;
};

const workQueue = (files, workers, weight, id) => {
  const pending = files
    .map((file) => {
      const rank = weight(file);
      return { file, rank, slots: Math.min(workers, demand(id(file), rank)) };
    })
    .sort((a, b) => b.rank - a.rank);
  const active = new Map();
  let free = workers;
  const next = () => {
    if (active.size >= workers) return -1;
    if (free < workers && [...active.values()].includes(1.5)) {
      const medium = pending.findIndex((entry) => entry.slots === 0.75 && entry.slots <= free);
      if (medium >= 0) return medium;
    }
    return pending.findIndex((entry) => entry.slots <= free);
  };
  return {
    peek: () => pending[next()]?.file,
    get pending() {
      return pending.length > 0;
    },
    release(file) {
      free += active.get(file) ?? 0;
      active.delete(file);
    },
    take() {
      const index = next();
      if (index < 0) return;
      const [{ file, slots }] = pending.splice(index, 1);
      active.set(file, slots);
      free -= slots;
      return file;
    },
  };
};

// Replay the same admissions at projected completion times.
const projectedWall = (units, workers, cold, delay = 0) => {
  const queue = workQueue(
    units,
    workers,
    (u) => u.rank ?? u.cost * workers,
    (u) => u.id,
  );
  const active = [];
  let wall = 0;
  while (queue.pending || active.length) {
    while (active.length < workers && queue.peek()) {
      const unit = queue.take();
      active.push({ unit, end: wall + unit.cost * workers + (unit === cold ? delay : 0) });
    }
    const { unit, end } = active.sort((a, b) => b.end - a.end).pop();
    queue.release(unit);
    wall = end;
  }
  return wall;
};

module.exports = { workQueue, projectedWall, demand };
