import assert from 'node:assert/strict';
import type {
  StructureOpeningMeta,
  StructureRoomMeta,
} from '../../src/compiler/structure/contract';
import { resolveOpeningConnections } from '../../src/compiler/structure/solver';

const tower: StructureRoomMeta = {
  name: 'tower',
  kind: 'hall',
  acousticSpace: 'stone_hall',
  from: [4, 1, 4],
  to: [11, 5, 11],
  enclosed: true,
  shape: 'octagon',
};

const door = (
  x: number,
  z: number,
  wall: StructureOpeningMeta['wall'],
  y = 3,
): StructureOpeningMeta => ({
  kind: 'door',
  room: 'hall',
  wall,
  from: [x, y, z],
  to: [x, y + 1, z],
});

const links = (opening: StructureOpeningMeta, rooms: readonly StructureRoomMeta[] = [tower]) =>
  resolveOpeningConnections([opening], rooms)[0]!.connectsRooms;

// The first two cells along the west edge are cut away. The third is a shared wall.
const corner = door(3, 4, 'east');
assert.equal(links(corner), undefined);
assert.equal(links(door(3, 5, 'east')), undefined);
assert.deepEqual(links(door(3, 6, 'east')), ['hall', 'tower']);
assert.deepEqual(links(door(4, 7, 'east')), ['hall', 'tower']);
assert.equal(links(door(3, 6, 'east', 6)), undefined);
assert.equal(links(door(11, 12, 'north')), undefined);
assert.deepEqual(links(door(9, 12, 'north')), ['hall', 'tower']);

// A void in the first candidate must not hide a later room occupying the probe.
const annex: StructureRoomMeta = {
  ...tower,
  name: 'annex',
  shape: 'rect',
  to: [5, 5, 5],
};
assert.deepEqual(links(corner, [tower, annex]), ['hall', 'annex']);
