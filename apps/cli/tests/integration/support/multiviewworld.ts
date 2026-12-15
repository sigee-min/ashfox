export const WORLD = `ashfox 1
world multiview_probe {
  terrain {
    size = 64u;
    chunk_size = 32u;
    chunk_quads = 4;
    seed = 11;
    edge = landlocked;
    sea_level = -40;
    hydrology { rivers = 0; lakes = false; }
  }
  preview east_wet {
    camera = perspective;
    at = (40, 32, 64);
    target = (0, 4, 0);
    size = (96, 64);
    weather = rain;
    wetness = 1;
    background = transparent;
  }
  preview east {
    camera = perspective;
    at = (40, 32, 64);
    target = (0, 4, 0);
    size = (96, 64);
  }
  preview west {
    camera = perspective;
    at = (-40, 32, 64);
    target = (0, 4, 0);
    camera { fov = 54; }
    size = (96, 64);
  }
  preview east_edge {
    camera = perspective;
    at = (36, 8, 0);
    target = (44, 8, 0);
    size = (96, 64);
  }
  preview west_edge {
    camera = perspective;
    at = (-36, 8, 0);
    target = (-44, 8, 0);
    size = (96, 64);
  }
  preview east_edge_again {
    camera = perspective;
    at = (37, 8, 0);
    target = (45, 8, 0);
    size = (96, 64);
  }
  preview top_map {
    camera = top;
    size = (96, 64);
  }
  preview invalid_weather {
    camera = top;
    wetness = 0;
  }
  region valley {
    landform = continent;
    at = (0, 0);
    radius = 30;
    elevation = 4;
    climate = temperate;
  }
}
`;
