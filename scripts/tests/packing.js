'use strict';

// The tracked profile measures elapsed demand, including fixture work. Treat the
// long tail (40 s and up) as heavy even when a faster overlay changes LPT order.
const seeds = require('../config/ci-test-timings.json').suites;
const tracked = new Map(Object.entries({ ...seeds['engine-core'], ...seeds.cli }));
const isHeavy = (id, measuredMs) => Math.max(tracked.get(id) ?? 0, measuredMs) >= 40_000;
const heavySlots = (workers) => Math.min(workers, 2);

// Prioritize the longest eligible file. A blocked heavy queue always has a
// running owner that will take its next entry before accepting light work.
const workQueue = (files, workers, weight, id) => {
  const heavy = [];
  const light = [];
  for (const file of files) {
    const rank = weight(file);
    const lane = isHeavy(id(file), rank) ? heavy : light;
    lane.push({ file, rank });
  }
  for (const lane of [heavy, light]) lane.sort((a, b) => b.rank - a.rank);
  const active = new Set();
  const slots = heavySlots(workers);
  const next = () => (active.size < slots && heavy.length ? heavy : light);
  return {
    peek: () => next()[0]?.file,
    take(previous) {
      active.delete(previous);
      const lane = next();
      const file = lane.shift()?.file;
      if (lane === heavy) active.add(file);
      return file;
    },
  };
};

module.exports = { heavySlots, isHeavy, workQueue };
