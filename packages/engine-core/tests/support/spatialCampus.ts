import { shelter } from './world';

/** Independent non-medieval mountain research campus `.ashfox` structures and world generator. */
export const CAMPUS_FILES: Readonly<Record<string, string>> = {
  'structures/observatory_lab.ashfox': shelter('observatory_lab', 12, 10, 10, 'civic'),
  'structures/sensor_annex.ashfox': shelter('sensor_annex', 8, 6, 8, 'dwelling'),
  'structures/dorm_block.ashfox': shelter('dorm_block', 10, 8, 8, 'dwelling'),
};

export interface CampusOptions {
  readonly flatten?: string;
  readonly roadExtra?: string;
  readonly poiExtra?: string;
  readonly buildingExtra?: string;
}

/**
 * Emits a sloped modern mountain research campus (`concrete_glass`, `hillside` plan) with no
 * medieval theme dependencies. Default emits no `flatten` block so base and head compare cleanly.
 */
export const mountainCampusSource = (opts: CampusOptions = {}): string => `ashfox 1
world mountain_campus {
  import "std/asset/street/urban_street_tree" as urban_street_tree;
  import "std/asset/tree/scots_pine" as scots_pine;
  import "std/asset/tree/norway_spruce" as norway_spruce;
  import "std/asset/prop/village_lantern" as guide;
  import "std/asset/nature/natural_boulder" as natural_boulder;
  import "../structures/observatory_lab.ashfox" as observatory_lab;
  import "../structures/sensor_annex.ashfox" as sensor_annex;
  import "../structures/dorm_block.ashfox" as dorm_block;

  terrain {
    size = 192u;
    chunk_size = 64u;
    streaming = true;
    sea_level = 0;
    ocean_floor = -16;
    seed = 307;
    erosion { hydraulic = 0.25; thermal = 0.2; }
    hydrology { rivers = 0; lakes = false; }
  }
  look {
    preset = sunlit_voxel;
    sun_elevation = 24deg;
    sun_azimuth = 52deg;
  }
  preview campus_overview {
    camera = perspective;
    at = (68, 52, 74);
    target = (-6, 26, -6);
    camera { fov = 54; }
    stage = golden_hour;
    weather = clear;
    size = (1280, 720);
  }
  preview campus_close {
    camera = perspective;
    at = (18, 34, 24);
    target = (-6, 26, -4);
    camera { fov = 56; }
    stage = golden_hour;
    weather = clear;
    size = (1280, 720);
  }
  preview campus_oblique {
    camera = perspective;
    at = (-54, 42, 56);
    target = (2, 24, -10);
    camera { fov = 54; }
    stage = golden_hour;
    weather = clear;
    size = (1280, 720);
  }

  region ridge {
    landform = continent;
    at = (-30, -34);
    radius = 128;
    elevation = 46;
    climate = temperate;
    blend = 28;
    ruggedness = 0.32;
  }
  region valley {
    landform = continent;
    at = (46, 48);
    radius = 96;
    elevation = 16;
    climate = temperate;
    blend = 24;
    ruggedness = 0.25;
  }

  settlement alpine_station {
    at = (-4, -2);
    radius = 36;
    safe_zone = 42;
    tier = village;
    plan = hillside;
    center = none;
    dressing = low;
    infill = false;
    palette = concrete_glass;
    ${opts.flatten ?? ''}
    buildings {
      use main_lab : observatory_lab { at = (-8, -8); facing = south; ${opts.buildingExtra ?? ''} }
      use east_annex : sensor_annex { at = (12, -2); facing = west; }
      use south_dorm : dorm_block { at = (-2, 14); facing = north; }
    }
  }

  road campus_drive {
    from = alpine_station;
    to = (44, 38);
    width = 5;
    max_slope = 0.32;
    surface = asphalt;
    ${opts.roadExtra ?? ''}
  }

  poi relay_lamp {
    asset = village_lantern;
    at = (2.5, 4.5);
    ${opts.poiExtra ?? ''}
  }

  scatter alpine_pines {
    asset = scots_pine;
    biome = any;
    density = 0.14;
    min_spacing = 8;
    avoid = [settlements, roads, water, cliffs];
  }
}`;
