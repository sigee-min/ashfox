import assert from "node:assert/strict";
import { analyzeEnclosure } from "../../src/audit/structure/enclosure";
import {
  analyzeFacade,
  evaluateFacade,
} from "../../src/audit/structure/facadeScore";
import { buildPaletteMeta } from "../../src/audit/structure/paletteMeta";
import type {
  StructureGrid,
  StructureOpeningMeta,
} from "../../src/compiler/structure/contract";
import { resolveOpeningConnections } from "../../src/compiler/structure/solver";
import { publishReadonly } from "../../src/readonlyBuffer";

const baseGrid: StructureGrid = {
  id: "facade_opening_fixture",
  dataVersion: 3955,
  density: 2,
  seed: 1,
  size: [1, 1, 1],
  states: ["minecraft:air"],
  voxels: publishReadonly(new Int32Array(1).fill(-1)),
  customTags: [null],
  customPlacements: [],
  floors: [],
  rooms: [],
  openings: [],
  sockets: [],
  hasRoofTrim: false,
  roofCount: 0,
  dormerCount: 0,
  chimneyCount: 0,
  semanticStats: {
    roomCount: 0,
    facadeCount: 0,
    stairCount: 0,
    weatheringCount: 0,
    rawSetCount: 0,
  },
};

const inspectFacade = (fixture: StructureGrid) => {
  const palette = buildPaletteMeta(fixture.states);
  return analyzeFacade(fixture, palette, analyzeEnclosure(fixture, palette));
};

type FacadeLayout = "exterior" | "shared" | "adjacent";

const facadeFixture = (
  padding: number,
  layout: FacadeLayout,
): StructureGrid => {
  const right = layout === "adjacent" ? 4 : 3;
  const w = right + 4 + 2 * padding;
  const d = 5 + 2 * padding;
  const h = 5;
  const voxels = new Int32Array(w * h * d).fill(-1);
  const offset = ([x, y, z]: StructureOpeningMeta["from"]) =>
    [x + padding, y, z + padding] as const;
  const set = (x: number, y: number, z: number, state: number) =>
    (voxels[(y * d + z + padding) * w + x + padding] = state);
  for (let y = 0; y < h; y += 1) {
    for (let z = 0; z < 5; z += 1) {
      for (let x = 0; x <= right + 3; x += 1) {
        const shell =
          y === 0 ||
          y === 4 ||
          z === 0 ||
          z === 4 ||
          x === 0 ||
          x === right + 3;
        set(x, y, z, shell || x === 3 || x === right ? 1 : 0);
      }
    }
  }
  const openings: StructureOpeningMeta[] = [];
  const addOpening = (
    kind: StructureOpeningMeta["kind"],
    wall: StructureOpeningMeta["wall"],
    from: StructureOpeningMeta["from"],
    to: StructureOpeningMeta["to"],
    state?: number,
  ): void => {
    openings.push({
      kind,
      room: from[0] > 3 ? "right" : "left",
      wall,
      from: offset(from),
      to: offset(to),
    });
    if (state === undefined) return;
    for (let y = from[1]; y <= to[1]; y += 1)
      for (let z = from[2]; z <= to[2]; z += 1)
        for (let x = from[0]; x <= to[0]; x += 1) set(x, y, z, state);
  };
  if (layout === "adjacent") {
    addOpening("arch", "east", [3, 1, 2], [3, 2, 2], 0);
    for (const y of [1, 2]) set(4, y, 2, 0); // Matching raw carve, without an opening declaration.
  } else {
    addOpening("window", "north", [1, 2, 0], [1, 3, 0], 2);
    addOpening("door", "east", [6, 1, 2], [6, 2, 2], 3);
    addOpening("arch", "west", [0, 1, 2], [0, 3, 2], 0);
    addOpening("arcade", "south", [4, 1, 4], [5, 3, 4], 0);
    for (const x of [4, 5]) set(x, 3, 4, 4); // Occupied arcade corbels are not open air.
  }
  if (layout === "shared") {
    addOpening("door", "east", [3, 1, 1], [3, 2, 1], 3);
    addOpening("arch", "east", [3, 1, 2], [3, 2, 2], 0);
    addOpening("window", "east", [3, 1, 3], [3, 2, 3], 2);
    for (let i = 0; i < 64; i += 1)
      addOpening("arch", "north", [2, 1, 0], [2, 2, 0]);
    openings.push(openings[2]!); // Duplicate declarations must not double-count a carved aperture.
  }
  const rooms = [0, right].map((x, i): StructureGrid["rooms"][number] => ({
    name: i === 0 ? "left" : "right",
    kind: "living",
    acousticSpace: "timber_room",
    enclosed: true,
    from: offset([x, 0, 0]),
    to: offset([x + 3, 4, 4]),
  }));
  return {
    ...baseGrid,
    size: [w, h, d],
    states: [
      "air",
      "stone_bricks",
      "glass_pane",
      "oak_door",
      "stone_brick_stairs",
    ].map((name) => `minecraft:${name}`),
    voxels: publishReadonly(voxels),
    customTags: new Array<string | null>(voxels.length).fill(null),
    rooms,
    openings: resolveOpeningConnections(openings, rooms),
  };
};

for (const padding of [0, 1]) {
  for (const layout of ["exterior", "shared"] as const) {
    const fixture = facadeFixture(padding, layout);
    const stats = inspectFacade(fixture);
    // Four elevation layers of 20 unique shell cells: 2 panes + 2 door blocks +
    // 3 arch air cells + 4 arcade air cells. The internal partition contributes none.
    assert.equal(stats.openingRatio, 11 / 80);
    const metric = evaluateFacade(fixture, 1, stats).metrics.find(
      (m) => m.id === "facade.openings",
    );
    assert.equal(metric?.value, 11 / 80);
    assert.equal(metric?.detail, "14% openings, 1 doorway(s)");
  }
  const adjacent = facadeFixture(padding, "adjacent");
  assert.deepEqual(adjacent.openings[0]?.connectsRooms, ["left", "right"]);
  assert.equal(inspectFacade(adjacent).openingRatio, 0);
}

for (const roofed of [false, true]) {
  const [w, h, d] = [7, 3, 7];
  const voxels = new Int32Array(w * h * d);
  voxels.fill(1, 0, w * d); // Solid ground.
  for (let z = 0; z < d; z += 1) {
    for (let x = 0; x < w; x += 1) {
      // Two-cell-thick walls around a 3x3 courtyard.
      if (x < 2 || x >= w - 2 || z < 2 || z >= d - 2)
        voxels[(d + z) * w + x] = 1;
    }
  }
  voxels[(d + 3) * w + 1] = 2; // Inward-facing pane; stone on its other three sides.
  if (roofed) voxels.fill(1, 2 * w * d);
  const fixture: StructureGrid = {
    ...baseGrid,
    size: [w, h, d],
    states: ["minecraft:air", "minecraft:stone_bricks", "minecraft:glass_pane"],
    voxels: publishReadonly(voxels),
    customTags: new Array<string | null>(voxels.length).fill(null),
  };
  // One opening among 24 outer perimeter + 12 courtyard-facing wall cells.
  // Covering the courtyard instead makes the pane an interior opening.
  assert.equal(inspectFacade(fixture).openingRatio, roofed ? 0 : 0.0278);
}

for (const state of [-1, 0, 1, 2]) {
  const fixture: StructureGrid = {
    ...baseGrid,
    size: [1, 2, 1],
    states: ["minecraft:air", "minecraft:glass_pane", "minecraft:stone_bricks"],
    voxels: publishReadonly(new Int32Array([-1, state])),
    customTags: [null, null],
    openings: [
      {
        kind: "arch",
        room: "open",
        wall: "west",
        from: [0, 1, 0],
        to: [0, 1, 0],
      },
    ],
  };
  assert.equal(
    inspectFacade(fixture).openingRatio,
    state === 0 || state === 1 ? 1 : 0,
  );
}

console.log("ashfox facade opening ratio tests ok");
