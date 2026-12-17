import { testStructureCatalog } from '../support/look';
import assert from 'node:assert/strict';
import {
  SUBVOXEL_UNITS_PER_BLOCK as U,
  type BaseboardStyle,
  type InteriorRoomInput,
  type SubVoxelBoxIR,
  type WainscotStyle,
} from '../../src/compiler/structure/interior/contract';
import { resolveStyleDna } from '../../src/compiler/structure/interior/lowerAst';
import { resolveShellTiles } from '../../src/compiler/structure/interior/shell';
import {
  emitBaseAndMold,
  resolveBaseboardProfile,
  roomWallCoords,
} from '../../src/compiler/structure/interior/shellTrim';
import { BASEBOARD_STYLES, WAINSCOT_STYLES } from '../../src/project/structure/interiorDef';
import { shellOf } from '../support/interior';

const expectedHeights: Record<BaseboardStyle, readonly [number, number]> = {
  none: [0, 0],
  trim: [2, 2.8],
  stone_plinth: [4, 4.8],
  led_strip: [1.5, 2.8],
};

const makeRoom = (
  baseboard: BaseboardStyle,
  wainscot: WainscotStyle,
  raised: boolean,
): InteriorRoomInput => ({
  room_id: 'finish_test',
  kind: 'living',
  style_dna: resolveStyleDna(testStructureCatalog, {
    arch: 'rustic',
    furn: 'rustic',
    mood: 'warm_hearth',
  }),
  architecture: {
    floor_pattern: 'plank',
    baseboard,
    wainscot,
    molding: 'none',
    ceiling: 'flat',
    strip_light_color: '#4ce8ff',
  },
  bounds_from: raised ? [8, 3, 5] : [0, 0, 0],
  bounds_to: raised ? [14, 6, 9] : [5, 4, 5],
  openings: [
    raised
      ? { id: 'door', kind: 'door', wall: 'north', from: [9, 4, 5], to: [9, 5, 5] }
      : { id: 'door', kind: 'door', wall: 'south', from: [2, 1, 5], to: [2, 2, 5] },
  ],
  volumes: [],
  seed: 9,
});

const assertBandAndWainscot = (room: InteriorRoomInput, boxes: readonly SubVoxelBoxIR[]): void => {
  const { baseboard, wainscot } = room.architecture;
  const fy = (room.bounds_from[1] + 1) * U;
  const top = fy + expectedHeights[baseboard][0];
  const door = room.openings[0]!;
  for (const wall of roomWallCoords(room.bounds_from, room.bounds_to)) {
    for (let u = wall.uMin; u <= wall.uMax; u += 1) {
      const atDoor = door.wall === wall.wall && u === door.from[0];
      const band = boxes.find((b) => b.id === `bb_${wall.wall}_${u}`);
      if (atDoor || baseboard === 'none') {
        assert.equal(band, undefined);
      } else {
        assert.ok(band);
        assert.equal(band.from_16[1], fy);
        assert.equal(band.to_16[1], top);
        assert.equal(band.semantic_tag, `baseboard_${baseboard}`);
        assert.equal(band.layer, baseboard === 'led_strip' ? 'emissive' : 'opaque');
        assert.equal(band.color_tint, baseboard === 'led_strip' ? '#4ce8ff' : undefined);
      }
      const upper = boxes.filter(
        (b) => b.semantic_tag?.startsWith('wainscot_') && b.id.startsWith(`ws_${wall.wall}_${u}_`),
      );
      if (wainscot === 'none') {
        assert.equal(upper.length, 0);
      } else if (atDoor) {
        const doorY0 = door.from[1] * U;
        const doorY1 = (door.to[1] + 1) * U;
        const cy = room.bounds_to[1] * U;
        const tallStyle = wainscot === 'shoji_lattice' || wainscot === 'tech_ribbed';
        if (tallStyle && cy - 3 > doorY1) {
          assert.equal(upper.length, 2);
          for (const piece of upper) {
            assert.equal(piece.from_16[1], doorY1);
            assert.equal(piece.to_16[1], cy - 3);
          }
        } else {
          assert.equal(upper.length, 0);
        }
        for (const piece of upper) {
          assert.ok(piece.to_16[1] <= doorY0 || piece.from_16[1] >= doorY1);
        }
      } else {
        assert.ok(upper.length > 0);
        assert.equal(Math.min(...upper.map((b) => b.from_16[1])), band?.to_16[1] ?? top);
      }
    }
  }
};

const assertCorners = (room: InteriorRoomInput, boxes: readonly SubVoxelBoxIR[]): void => {
  const { baseboard } = room.architecture;
  const [height, cornerHeight] = expectedHeights[baseboard];
  const fy = (room.bounds_from[1] + 1) * U;
  for (const key of ['nw', 'ne', 'sw', 'se']) {
    const blocked = room.openings[0]!.wall === 'north' && key === 'nw';
    const post = boxes.find((b) => b.id === `cp_${key}`);
    const corner = boxes.find((b) => b.id === `bb_cnr_${key}`);
    if (blocked) {
      assert.equal(post, undefined);
      assert.equal(corner, undefined);
      continue;
    }
    assert.ok(post);
    assert.equal(post.from_16[1], fy + height);
    if (baseboard === 'none') {
      assert.equal(corner, undefined);
    } else {
      assert.ok(corner);
      assert.equal(corner.from_16[1], fy);
      assert.equal(corner.to_16[1], fy + cornerHeight);
      assert.equal(corner.tile_id, post.tile_id);
    }
  }
};

// All styles and upper finishes, including the zero datum and fractional LED height,
// on both an ordinary floor and a raised floor with a door cutting through a corner.
for (const baseboard of BASEBOARD_STYLES) {
  for (const wainscot of WAINSCOT_STYLES) {
    for (const raised of [false, true]) {
      const room = makeRoom(baseboard, wainscot, raised);
      const { boxes } = shellOf(room);
      assertBandAndWainscot(room, boxes);
      assertCorners(room, boxes);
    }
  }
}

// A tuned datum must not be replaced by a style-derived literal inside the band emitter.
const testTunedDatum = (): void => {
  const room = makeRoom('trim', 'paneled', false);
  const tiles = resolveShellTiles(testStructureCatalog, room.style_dna.arch);
  const emissiveTile =
    testStructureCatalog.trim.profiles[
      testStructureCatalog.style(room.style_dna.arch).trim_profile
    ]!.slots.opening.paneTile;
  const profile = resolveBaseboardProfile(room.architecture, tiles, emissiveTile);
  assert.ok(profile.style === 'trim');
  const tuned = { ...profile, height: 6.25 };
  const boxes = emitBaseAndMold(
    roomWallCoords(room.bounds_from, room.bounds_to),
    room.openings,
    room.bounds_from,
    room.bounds_to,
    tuned,
    room.architecture,
    tiles,
    emissiveTile,
  );
  const band = boxes.find((b) => b.id === 'bb_north_1');
  const corner = boxes.find((b) => b.id === 'bb_cnr_nw');
  assert.ok(band && corner);
  assert.equal(band.to_16[1], U + tuned.height);
  assert.equal(corner.to_16[1], U + (tuned.height + tuned.cornerRise));
};

testTunedDatum();
