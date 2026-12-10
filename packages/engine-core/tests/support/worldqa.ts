import crypto from 'node:crypto';
import type { WorldProduct } from '../../src/compiler/world/contract';
import { parseWorldSource } from '../../src/project/world';
import { compileTestWorld } from './world';

export const sha256 = (data: Uint8Array): string =>
  crypto.createHash('sha256').update(data).digest('hex');

export const FROSTSPIRE_WORLD = `ashfox 1
world frostspire_basin {
  import "../structures/trees/english_oak.ashfox" as english_oak;
  import "./tavern.ashfox" as tavern;
  import "./watchtower.ashfox" as watchtower;
  terrain { size = 256u; chunk_size = 64u; streaming = true; sea_level = 0; ocean_floor = -20; seed = 77; erosion { hydraulic = 0.7; thermal = 0.45; } hydrology { rivers = 4; lakes = true; } }
  atmosphere { preset = golden_hour; sun_elevation = 12deg; sun_azimuth = 235deg; clouds { altitude = 92; coverage = 0.42; } valley_mist { altitude = 18; density = 0.35; } }
  region valley_basin { landform = basin; at = (0, 0); radius = 124; elevation = 64; climate = temperate; blend = 24; }
  region frost_spire { landform = ridged_spire; at = (8, -14); radius = 60; elevation = 116; climate = tundra; blend = 18; }
  settlement greenvale {
    at = (-56, 46); radius = 22; safe_zone = 26; flatten { blend = 14; }
    plan = main_street; center = none; dressing = low; infill = false;
    buildings { tavern as north_tavern { offset = (-4, 0, -4); facing = south; } }
  }
  settlement spire_outpost {
    at = (64, -44); radius = 16; safe_zone = 20; flatten { blend = 10; }
    plan = main_street; center = none; dressing = low; infill = false;
    buildings { watchtower as gate_tower { offset = (0, 0, 0); facing = south; } }
  }
  road king_road { from = greenvale; through = [(-16, 30), (26, 8)]; to = spire_outpost; width = 5; max_slope = 0.24; surface = cobble; }
  bridge west_arch { on = king_road; at = (-38, 38); span = 12; style = arch; }
  cave frost_grotto { entrance = (-18, 18); path = [(-6, 8), (4, 0)]; radius = 4; profile = karst_cavern; lighting = crystal; }
  poi waystone_west { asset = rune_pillar; at = (-36, 38); facing = east; scale = 1.2; }
  scatter oak_grove { asset = english_oak; biome = [temperate_forest, temperate_grass]; density = 0.16; min_spacing = 7; avoid = [settlements, roads, water, cliffs]; cluster { radius = 14; count = 4; spacing = 5; } }
}`;

export const ARCHIPELAGO_WORLD = `ashfox 1
world shattered_realms {
  terrain { size = 512u; chunk_size = 128u; streaming = true; sea_level = 0; ocean_floor = -28; seed = 314; erosion { hydraulic = 0.55; thermal = 0.35; } hydrology { rivers = 5; lakes = true; } }
  atmosphere { preset = clear_day; }
  region sun_continent { landform = continent; at = (-125, -105); radius = 125; elevation = 88; climate = temperate; blend = 36; }
  region palm_atoll { landform = archipelago; at = (115, -90); radius = 110; elevation = 52; climate = tropical; blend = 30; }
  region ember_caldera { landform = caldera; at = (110, 118); radius = 95; elevation = 108; climate = volcanic; blend = 28; }
  region red_canyon { landform = canyon; at = (-115, 115); radius = 110; elevation = 78; climate = arid; blend = 32; }
}`;

export const quickWorld = (id: string, body: string): WorldProduct =>
  compileTestWorld(parseWorldSource(`ashfox 1\nworld ${id} { ${body} }`, `${id}.ashfox`));

export const sampleWorldHeightAt = (prod: WorldProduct, wx: number, wz: number): number => {
  const hf = prod.heightfield;
  const half = hf.size * 0.5;
  const gx = Math.max(0, Math.min(hf.gridSize - 1, Math.round((wx + half) / hf.cellSize)));
  const gz = Math.max(0, Math.min(hf.gridSize - 1, Math.round((wz + half) / hf.cellSize)));
  return hf.heights[gz * hf.gridSize + gx]!;
};

export const sampleWorldSurfaceAt = (prod: WorldProduct, wx: number, wz: number): number => {
  const hf = prod.heightfield;
  const half = hf.size * 0.5;
  const gx = Math.max(0, Math.min(hf.gridSize - 1, Math.round((wx + half) / hf.cellSize)));
  const gz = Math.max(0, Math.min(hf.gridSize - 1, Math.round((wz + half) / hf.cellSize)));
  return Math.max(hf.heights[gz * hf.gridSize + gx]!, hf.waterLevel[gz * hf.gridSize + gx]!);
};
