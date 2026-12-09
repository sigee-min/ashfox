import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import ts from 'typescript';

export const REPO_ROOT = path.resolve(__dirname, '../../../..');

export const THROUGH_WORLD = `ashfox 1
world sub_corridor {
  import "../structures/trees/english_oak.ashfox" as english_oak;
  terrain {
    size = 128u; chunk_size = 64u; streaming = true;
    sea_level = 0; ocean_floor = -14; seed = 19;
    hydrology { rivers = 0; lakes = false; }
  }
  region central_ridge {
    landform = ridged_spire; at = (0, 0); radius = 58; elevation = 44; climate = temperate; blend = 14;
  }
  settlement west_town {
    at = (-42, 0); radius = 14; safe_zone = 18;
    flatten { blend = 10; elevation = 12; }
  }
  settlement east_town {
    at = (42, 0); radius = 14; safe_zone = 18;
    flatten { blend = 10; elevation = 12; }
  }
  cave ridge_tunnel {
    profile = masonry_vault;
    entrance = (-22, 12, 0);
    exit = (22, 12, 0);
    path = [(-10, 12, 0), (0, 12, 0), (10, 12, 0)];
    radius = 4;
    height = 5;
    connect_roads = true;
    lighting = lantern;
    chamber mid_vault {
      at = (0, 12, 0);
      size = (8, 7, 8);
      skylight = 3;
      pillars = masonry;
    }
    branch north_spur {
      from = (0, 12, 0);
      path = [(0, 12, -14)];
      radius = 3.2;
    }
  }
  road high_pass {
    from = west_town;
    to = east_town;
    width = 4.5;
    max_slope = 0.25;
    surface = cobble;
  }
  scatter portal_trees {
    asset = english_oak;
    biome = [temperate_forest, temperate_grass, alpine_rock];
    density = 0.35;
    min_spacing = 4;
    avoid = [settlements, water];
  }
}`;

export const CENOTE_AND_PROFILES_WORLD = `ashfox 1
world sub_profiles {
  terrain {
    size = 128u; chunk_size = 64u; streaming = true;
    sea_level = 0; ocean_floor = -12; seed = 7;
    hydrology { rivers = 1; lakes = true; }
  }
  region plateau { landform = continent; at = (0, 0); radius = 60; elevation = 34; climate = temperate; blend = 10; }
  cave cavern_delve {
    profile = karst_cavern;
    entrance = (-40, 26, -32);
    exit = (40, 26, -32);
    path = [(-18, 26, -32), (0, 26, -32), (18, 26, -32)];
    radius = 4.2;
    lighting = crystal;
    water_level = 10;
    chamber cenote_hall { at = (0, 11, -32); size = (8, 12, 8); skylight = 3.5; pillars = natural; }
  }
  cave old_mine {
    profile = timbered_mine;
    entrance = (-36, 16, 12);
    path = [(-22, 16, 12), (-10, 16, 12)];
    radius = 3.4;
    lighting = torch;
  }
  cave metro_bore {
    profile = bored_tunnel;
    entrance = (14, 16, 22);
    exit = (44, 16, 22);
    path = [(29, 16, 22)];
    radius = 4.0;
    lighting = strip;
  }
}`;

export const BASEMENT_SRC = `ashfox 1
structure keep_cellar {
  size = (12b, 10b, 12b);
  data_version = 3955;
  palette {
    stone_brick = "minecraft:stone_bricks";
    stone_cobble = "minecraft:cobblestone";
    plank = "minecraft:oak_planks";
    stair = "minecraft:stone_brick_stairs";
    ridge = "minecraft:stone_brick_slab[type=bottom]";
    torch = "minecraft:torch";
    door_lo = "minecraft:oak_door[facing=east,half=lower,hinge=left,open=false]";
    door_hi = "minecraft:oak_door[facing=east,half=upper,hinge=left,open=false]";
  }
  floor cellar {
    y = -4b;
    height = 4b;
    room cellar_vault {
      from = (1b, 1b); size = (10b, 10b); kind = vault;
      floor = stone_cobble; wall = stone_brick; ceiling = stone_brick;
    }
  }
  floor ground {
    y = 0b;
    height = 5b;
    room hall {
      from = (1b, 1b); size = (10b, 10b); kind = foyer;
      floor = plank; wall = stone_brick; ceiling = stone_brick;
    }
  }
  staircase { in_room = hall; style = straight; at = (4b, 4b); y_from = -4b; y_to = 0b; facing = east; width = 1b; stair = stair; landing = stone_cobble; headroom = 3b; }
  roof { on = hall; style = gable; axis = x; overhang = 1b; pitch = steep; stair = stair; trim = stair; ridge = ridge; gable = stone_brick; }
  set { at = (10b, -3b, 6b); block = door_lo; }
  set { at = (10b, -2b, 6b); block = door_hi; }
  set { at = (3b, -2b, 3b); block = torch; }
  set { at = (3b, 2b, 3b); block = torch; }
  anchor cellar_entry : std.entry { at = (10b, -3b, 6b); facing = east; pool = "ashfox:dungeon"; target = "corridor_join"; }
}`;

export const BASEMENT_WORLD = `ashfox 1
world cellar_keep {
  import "./keep_cellar.ashfox" as keep_cellar;
  terrain { size = 64u; chunk_size = 64u; seed = 5; hydrology { rivers = 0; lakes = false; } }
  region plateau { landform = continent; at = (0, 0); radius = 48; elevation = 18; climate = temperate; blend = 0; }
  settlement courtyard {
    at = (0, 0); radius = 16; safe_zone = 20;
    flatten { blend = 4; elevation = 12; }
    plan = main_street; center = none; dressing = low; infill = false;
    buildings { keep_cellar as keep { offset = (0, 0, 0); facing = east; } }
  }
  cave escape_tunnel {
    profile = masonry_vault;
    entrance = (6, 8, 0);
    exit = (24, 8, 0);
    path = [(15, 8, 0)];
    radius = 3.0;
    lighting = torch;
  }
}`;

export const compileStrictThree = (code: string, tempDir: string): string => {
  const tsPath = path.join(tempDir, 'ashfox-three.ts');
  fs.writeFileSync(tsPath, code, 'utf8');
  const opts: ts.CompilerOptions = {
    target: ts.ScriptTarget.ES2022,
    module: ts.ModuleKind.CommonJS,
    moduleResolution: ts.ModuleResolutionKind.Node10,
    strict: true,
    noImplicitAny: true,
    strictNullChecks: true,
    noUnusedLocals: true,
    noUnusedParameters: true,
    noEmit: true,
    skipLibCheck: true,
    esModuleInterop: true,
    lib: ['lib.es2022.d.ts', 'lib.dom.d.ts'],
    baseUrl: REPO_ROOT,
    paths: {
      three: ['node_modules/@types/three/index.d.ts'],
      'three/examples/jsm/loaders/GLTFLoader.js': [
        'node_modules/@types/three/examples/jsm/loaders/GLTFLoader.d.ts',
      ],
      'three/examples/jsm/libs/meshopt_decoder.module.js': [
        'node_modules/@types/three/examples/jsm/libs/meshopt_decoder.module.d.ts',
      ],
      'three/examples/jsm/csm/CSM.js': ['node_modules/@types/three/examples/jsm/csm/CSM.d.ts'],
      'three/examples/jsm/postprocessing/*': [
        'node_modules/@types/three/examples/jsm/postprocessing/*',
      ],
    },
  };
  const prog = ts.createProgram([tsPath], opts);
  const diags = ts.getPreEmitDiagnostics(prog);
  assert.equal(
    diags.length,
    0,
    diags.map((d) => ts.flattenDiagnosticMessageText(d.messageText, '\n')).join('\n'),
  );
  return ts.transpileModule(code, {
    compilerOptions: {
      target: ts.ScriptTarget.ES2022,
      module: ts.ModuleKind.CommonJS,
      esModuleInterop: true,
    },
  }).outputText;
};
