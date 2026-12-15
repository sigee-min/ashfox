import { loadStdLibsCached } from '../support/stdlibs';
const PLACE_AT: Readonly<Record<number, string>> = {
  0: '(1b, 0b, 1b)',
  90: '(17b, 0b, 1b)',
  180: '(17b, 0b, 17b)',
  270: '(1b, 0b, 17b)',
};
/** Two floors, two partitions, two doors, a window, and a staircase, placed at any rotation. */
const wing = `ashfox 1 module rooms { import "std/asset/furniture/tables" as tables; import "std/asset/furniture/seating" as seats; import "std/asset/furniture/lighting" as lights;
  import "std/asset/furniture/nightstand" as side; import "std/asset/furniture/storage" as cupboards; import "std/asset/furniture/beds" as beds; import "std/asset/furniture/rug" as carpet;
  palette {
    oak = oak_planks; stair = oak_stairs; glass = glass_pane;
    door = oak_door(facing = north, half = lower, hinge = left, open = false);
  }
  export prefab wing {
    floor g { y = 0b; height = 5b;
      room hall { from = (1b, 1b); size = (14b, 14b); kind = tavern; floor = oak; wall = oak; ceiling = oak;
        interior {
          dna { arch = rustic; organic = 0; }
          partition a { style = screen; axis = x; at = 6; from = 2; to = 13; doorway_at = 4; doorway_width = 2; }
          partition b { style = fusuma; axis = x; at = 10; from = 2; to = 13; doorway_at = 10; doorway_width = 2; }
          place feast {asset=tables.SpruceDiningTable;at=(5,1,8);facing=north;}
 place a {asset=seats.OakChair;at=(5,1,7);facing=south;}
 place b {asset=seats.OakChair;at=(6,1,7);facing=south;}
 place c {asset=seats.OakChair;at=(5,1,9);facing=north;}
 place d {asset=seats.OakChair;at=(6,1,9);facing=north;}
          place lamp { asset = lights.Pendant; } story scifi_diagnostics { on = feast; }
        }
      }
      facade hall.south { door { at = center; width = 1b; height = 2b; block = door; } }
      facade hall.west { door { at = 2b; width = 1b; height = 2b; block = door; } }
      facade hall.east { window { at = center; width = 2b; height = 1b; y_offset = 1b; glass = glass; } }
    }
    floor u { y = 5b; height = 5b;
      room loft { from = (1b, 1b); size = (14b, 14b); kind = bedroom; floor = oak; wall = oak; ceiling = oak;
        interior { dna { arch = nordic; organic = 0; } partition c { style = screen; axis = z; at = 4; from = 2; to = 13; } place bed { asset = beds.SingleBed; facing = north; against = wall; } place lamp_table { asset = side; against = wall; facing = west; } place wardrobe { asset = cupboards.Wardrobe; facing = south; against = wall; } place rug { asset = carpet; } place lamp { asset = lights.Chandelier; rotation_deg = 90; } }
      }
    }
    staircase { in_room = hall; style = u_turn; at = (9b, 3b); y_from = 0b; y_to = 5b; facing = east; width = 1b; stair = stair; landing = oak; headroom = 3b; }
  }
}`;
const rotatedHouse = (rotate: number) => `ashfox 1 structure house {
  import "./rooms.ashfox" as rooms; seed = 9; size = (19b,14b,19b);
  place rooms.wing { at = ${PLACE_AT[rotate]}; rotate = ${rotate}; }
}`;
export const rotations = Object.keys(PLACE_AT).map(Number);
const files = new Map<string, { path: string; source: string }>();
for (const [id, source] of loadStdLibsCached()) {
  const path = 'library/' + id + '.ashfox';
  files.set(path, { path, source });
}
files.set('rooms.ashfox', { path: 'rooms.ashfox', source: wing });
for (const rotate of rotations) {
  const path = 'house_' + rotate + '.ashfox';
  files.set(path, { path, source: rotatedHouse(rotate) });
}
export const houseFiles: ReadonlyMap<string, { path: string; source: string }> = files;
