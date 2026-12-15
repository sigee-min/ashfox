import type { InteriorRoomInput } from '../../src/compiler/structure/interior/contract';
export const makeRoom = (
  props: InteriorRoomInput['props'],
  volumes: InteriorRoomInput['volumes'] = [],
): InteriorRoomInput => ({
  room_id: 'r1',
  kind: 'living',
  style_dna: { arch: 'rustic', furn: 'rustic', mood: 'warm_hearth', organic: 0 },
  architecture: {
    floor_pattern: 'plank',
    baseboard: 'trim',
    wainscot: 'paneled',
    ceiling: 'beamed',
  },
  bounds_from: [0, 0, 0],
  bounds_to: [10, 5, 10],
  openings: [{ id: 'door_s', kind: 'door', wall: 'south', from: [5, 1, 10], to: [5, 2, 10] }],
  volumes,
  props,
  stories: [],
  draperies: [],
  seed: 42,
});

export const suiteHall = `ashfox 1
structure suite_hall {
  import "std/structure/arrangement/groups" as groups;
  import "std/asset/furniture/fireplace" as f_fireplace;
  import "std/asset/furniture/parlor_sofa" as f_parlor_sofa;
  import "std/asset/furniture/oak_chair" as f_oak_chair;
  import "std/asset/furniture/counter" as f_counter;
  import "std/asset/furniture/tap_stool" as f_tap_stool;
  import "std/asset/furniture/writing_desk" as f_writing_desk;
  import "std/asset/furniture/desk_lamp" as f_desk_lamp;
  import "std/asset/furniture/wardrobe" as f_wardrobe;
  import "std/asset/furniture/single_bed" as f_single_bed;
  import "std/asset/furniture/nightstand" as f_nightstand;
  import "std/asset/furniture/chandelier" as f_chandelier;
  density = 2;
  seed = 101;
  size = (18b, 10b, 18b);
  palette {
    stone = "minecraft:stone_bricks";
    oak = "minecraft:oak_planks";
    plaster = "minecraft:white_terracotta";
    log = "minecraft:dark_oak_log[axis=y]";
    beam = "minecraft:dark_oak_log[axis=x]";
    stair = "minecraft:dark_oak_stairs";
    ridge = "minecraft:dark_oak_slab[type=bottom]";
    glass = "minecraft:glass_pane";
    sill = "minecraft:spruce_slab[type=top]";
    shutter = "minecraft:spruce_trapdoor[facing=south,half=bottom,open=true]";
    door = "minecraft:oak_door[facing=north,half=lower,hinge=left,open=false]";
  }
  floor ground {
    y = 0b;
    height = 6b;
    room great_room {
      from = (1b, 1b); size = (15b, 14b); kind = tavern; plinth = stone; floor = oak; wall = plaster; frame = log; ceiling = oak;
      interior {
        dna { arch = rustic; mood = warm_hearth; }
        architecture { floor_pattern = herringbone; baseboard = trim; wainscot = paneled; ceiling = beamed; }
        alcove hearth_niche { kind = display; wall = north; width = 2; height = 2; }
        place lounge_nw { asset = f_fireplace; group = groups.HearthLounge; at = (4, 1, 3); facing = south; }
        place sofa { asset = f_parlor_sofa; at = (4,1,6); facing = north; }
        platform bar_dais {
          on = east; size = (4, 5); height = 0.25b; step_facing = west;
          place main_bar { asset = f_counter; group = groups.BarSeating; facing = west; }
        }
        place desk_sw { asset = f_writing_desk; group = groups.StudyNook; at = (4, 1, 11); facing = north; }
        place guest_bed { asset = f_single_bed; group = groups.BedroomSuite; at = (11, 1, 3); facing = south; }
        place wardrobe { asset = f_wardrobe; at = (13,1,3); facing = south; }
        scatter bedside { query = { all = [desk_lamp]; }; on = "guest_bed:0:0"; count = 1; }
        place room_lamp { asset = f_chandelier; }
        sun_shaft { enabled = true; sun_dir = (0.35, -0.72, 0.58); intensity = 0.45; shaft_length = 4.5; }
      }
    }
    facade great_room.south {
      door { at = center; width = 1b; height = 2b; block = door; frame = log; lintel = beam; }
      window { symmetric = 2b; width = 2b; height = 2b; y_offset = 1b; glass = glass; sill = sill; shutter = shutter; lintel = beam; }
    }
    facade great_room.north {
      window { symmetric = 2b; width = 2b; height = 2b; y_offset = 1b; glass = glass; sill = sill; shutter = shutter; lintel = beam; }
    }
    facade great_room_sides {
      on = [great_room.east, great_room.west];
      window { at = center; width = 2b; height = 2b; y_offset = 1b; glass = glass; sill = sill; shutter = shutter; lintel = beam; }
    }
  }
  roof { on = great_room; style = gable; axis = x; overhang = 1b; pitch = standard; stair = stair; ridge = ridge; gable = plaster; under_eave = true; }
}`;
