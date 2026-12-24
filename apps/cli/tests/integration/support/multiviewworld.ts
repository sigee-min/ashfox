export const KIT = `ashfox 1 module kit { import "std/world/surface/terrain" as ground;
  export terrain land { base = 7m; relief = 2m; sea = 0m; top = ground.GrassTopSurface; } }`;

export const WORLD = `ashfox 1
world multiview_probe {
  import "./kit.ashfox" as k;
  seed = 11;
  block = 1m;
  eye_above = 32m; travel = (128m, 128m); projection_scale = 76;
  terrain ground { preset = k.land; size = (64m, 64m); }
  preview east_wet { camera = perspective; at = (40m, 32m, 64m); target = (0m, 4m, 0m); size = (96, 64); weather = rain; wetness = 1; }
  preview east { camera = perspective; at = (40m, 32m, 64m); target = (0m, 4m, 0m); size = (96, 64); }
  preview west { camera = perspective; at = (-40m, 32m, 64m); target = (0m, 4m, 0m); size = (96, 64); camera { fov = 54; } }
  preview east_edge { camera = perspective; at = (36m, 12m, 0m); target = (44m, 12m, 0m); size = (96, 64); }
  preview west_edge { camera = perspective; at = (-36m, 12m, 0m); target = (-44m, 12m, 0m); size = (96, 64); }
  preview east_edge_again { camera = perspective; at = (37m, 12m, 0m); target = (45m, 12m, 0m); size = (96, 64); }
  preview top_map { camera = top; size = (96, 64); }
  preview invalid_weather { camera = top; wetness = 0; }
}
`;
